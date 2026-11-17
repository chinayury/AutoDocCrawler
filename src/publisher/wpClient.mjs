// WordPress REST API 客户端（发布链路；零依赖）
// - 认证：应用密码（Application Password）Basic Auth——WP 5.6+ 原生支持；
//   纯 HTTP 站点需 WP_ENVIRONMENT_TYPE=local（wp_is_application_passwords_available 放行），HTTPS 站点无此限制
// - 4xx 不重试（鉴权/权限/参数错误重试无意义）；5xx/网络错误重试 1 次
// - 错误信息只含 status/code/message（WP REST 错误体），不带响应头/URL 凭据，避免泄漏进任务事件
// - 借鉴 docspress（Automattic）：列表接口读 x-wp-totalpages 分页拉全量；update 语义支持"更新取代重复创建"
import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { log } from '../core/log.mjs';

// 列表翻页上限：WP 单页最多 100 篇，50 页即 5000 篇——再往上拉会拖垮发布前的对账耗时，
// 超出的部分用 truncated 显式告知调用方，而不是静默截断
const MAX_LIST_PAGES = 50;
const MAX_PER_PAGE = 100;
// WordPress 默认 upload_max_filesize/媒体接口的现实上限，提前拦截可给出比 413 更清楚的中文提示
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
// 列表接口只取这些字段：正文（content）在列表里是最重的一块，查标题/去重完全用不上
const POST_LIST_FIELDS = ['id', 'title', 'slug', 'status', 'date', 'modified', 'link'];

export class WpError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'WpError';
    if (status !== undefined) this.status = status;
    if (code !== undefined) this.code = code;
    this.expose = true; // 发布报告/任务事件可见（业务文案，无内部细节）
  }
}

// 文章/页面可编辑状态全集（docspress EDITABLE_PAGE_STATUSES 同口径）：列表检索需逐一枚举，
// 部分托管站点对 status=any 在能力检查期直接拒绝
export const EDITABLE_STATUSES = ['publish', 'future', 'draft', 'pending', 'private'];

export function createWpClient({ siteUrl, username, appPassword, timeoutMs = 30000 }) {
  if (!/^https?:\/\//i.test(String(siteUrl || ''))) throw new WpError('WordPress 站点地址必须以 http(s):// 开头');
  // T21③：前缀正则只拦协议形态，`https://` 这类缺主机名输入会让 new URL 抛裸 TypeError，
  // 路由层 httpStatusOf 归 500「内部错误」无修复指引——转 WpError 中文提示（minioStore 同款处理）。
  let u;
  try { u = new URL(siteUrl); } catch { throw new WpError('站点地址不是合法 URL（缺主机名）'); }
  const isHttps = u.protocol === 'https:';
  const agent = isHttps ? new https.Agent({ keepAlive: true }) : new http.Agent({ keepAlive: true });
  const auth = 'Basic ' + Buffer.from(`${username}:${appPassword}`, 'utf8').toString('base64');
  const base = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;

  // B-06⑤（audit 域4#11）：attempts 语义修正为「总尝试次数」（原实现把它当「剩余重试额度」：
  // attempt(1) 首发响应 left=1>0 仍会再试一次，attempts:1 实际发 2 次请求，创建类请求取消重试的
  // 口径因此落空）。判定统一改为 left > 1（当前这次之外还有额度才重试）——默认 attempts:2 的
  // 「1 次原始 + 1 次重试」行为不变；attempts:1 严格单发（创建类防台账外孤儿文章）。
  // fields：可选 _fields 白名单（数组或逗号串）。列表接口的响应用它裁掉正文等大字段，
  // 但重试口径与 JSON body 路径完全不动——它只改写请求路径，不参与任何结算判断。
  // rawBody/headers：媒体上传需要 multipart 二进制体（body 是 JSON.stringify 的专用通道，
  // 不能混用）；两者仅在显式传入时生效，普通 JSON 调用的请求头与行为保持原样。
  function raw(method, path, { body, attempts = 2, fields, rawBody, headers: extraHeaders } = {}) {
    // 部分调用方（listAll）已把查询串拼进 path，这里只补分隔符，避免出现 `??_fields=`
    const withFields = (p) => {
      if (!fields) return p;
      const v = Array.isArray(fields) ? fields.join(',') : String(fields);
      if (!v) return p;
      return p + (p.includes('?') ? '&' : '?') + '_fields=' + encodeURIComponent(v);
    };
    return new Promise((resolve, reject) => {
      const attempt = (left) => {
        let settled = false; // 单次尝试只结算一次（res 'error'/'aborted' 与 req 'error' 可能接连触发）
        const retryOrFail = (message) => {
          if (settled) return;
          settled = true;
          if (left > 1) { log.dim(`  WP ${method} 网络错误重试（${message}）`); const t = setTimeout(() => attempt(left - 1), 800); t.unref?.(); } // E5：unref 防重试窗口拖住进程退出
          else reject(new WpError(`WordPress 请求失败：${message}`));
        };
        const payload = body === undefined ? undefined : JSON.stringify(body);
        // Buffer/Uint8Array 统一转 Buffer：Content-Length 必须按字节数算，按字符数算会在中文/图片上错位
        const bin = rawBody === undefined ? undefined
          : Buffer.isBuffer(rawBody) ? rawBody
            : rawBody instanceof Uint8Array ? Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength)
              : Buffer.from(String(rawBody), 'utf8');
        const headers = {
          'Authorization': auth,
          'Accept': 'application/json',
          'User-Agent': 'doc-crawler-publisher/0.1',
          ...(payload !== undefined ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(bin !== undefined ? { 'Content-Length': bin.length } : {}),
          ...(extraHeaders || {}),
        };
        const req = (isHttps ? https : http).request(
          { hostname: u.hostname, port: u.port || (isHttps ? 443 : 80), method, path: (base.replace(u.origin, '') || '') + withFields(path), headers, agent, timeout: timeoutMs },
          (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            // 响应头已送达但响应体中途断链（RST/断网）时，'end' 与 req 'error' 都不触发，
            // res 的 'aborted'/'error' 是唯一信号——不在其上收尾则 Promise 永不结算（调用方永久挂起）
            res.on('aborted', () => retryOrFail('响应中断（响应体未完整接收）'));
            res.on('error', (e) => retryOrFail(e?.message || '响应流错误'));
            res.on('end', () => {
              if (settled) return;
              settled = true;
              const text = Buffer.concat(chunks).toString('utf8');
              let json = null;
              try { json = JSON.parse(text); } catch { /* 非 JSON（HTML 错误页等） */ }
              if (res.statusCode >= 200 && res.statusCode < 300) return resolve({ data: json, headers: res.headers, status: res.statusCode });
              const retryable = res.statusCode >= 500 && left > 1; // B-06⑤：attempts=总尝试次数（见 raw() 头注释）
              if (retryable) { log.dim(`  WP ${method} HTTP ${res.statusCode}，重试`); const t = setTimeout(() => attempt(left - 1), 800); t.unref?.(); return; } // E5：unref 防重试窗口拖住进程退出
              // rest_forbidden / invalid_json 等错误体：取 code+message；无 JSON 时给状态码级文案
              const code = json?.code || `http_${res.statusCode}`;
              const msg = json?.message || (res.statusCode === 401 ? '认证失败（检查站点地址/用户名/应用密码）'
                : res.statusCode === 403 ? '权限不足（应用密码所属用户需有发文权限）' : `HTTP ${res.statusCode}`);
              const err = new WpError(`WordPress ${method} ${path} 失败：${msg}`, { status: res.statusCode, code });
              if (Number.isFinite(json?.data?.term_id)) err.termId = json.data.term_id; // term_exists 竞态时复用已有分类
              reject(err);
            });
          });
        req.on('timeout', () => { if (!settled) req.destroy(new Error(`请求超时（>${timeoutMs}ms）`)); });
        req.on('error', (e) => retryOrFail(e.message));
        if (payload !== undefined) req.write(payload);
        else if (bin !== undefined) req.write(bin);
        req.end();
      };
      attempt(attempts);
    });
  }

  const q = (obj) => {
    const parts = Object.entries(obj).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`);
    return parts.length ? '?' + parts.join('&') : '';
  };

  // 分页拉全量（借鉴 docspress：x-wp-totalpages 驱动；响应头缺席/异常值按单页处理）。
  // T21④：加 MAX_LIST_PAGES 同款上限（分类/标签数千个的超大站点，ensureCategory/ensureTag/findBySlug
  // 每次发布都全量翻页会无限拖垮发布链路），返回 { items, truncated }——truncated=true 表示站点
  // 还有更多未拉取，消费方按需告警/降级（如 ensureCategory 命中失败时不要盲建重复项之外的语义）。
  async function listAll(path, params) {
    const out = [];
    let page = 1, totalPages = 1;
    do {
      const r = await raw('GET', path + q({ ...params, per_page: 100, page: String(page) }));
      if (Array.isArray(r.data)) out.push(...r.data);
      const tp = Number(r.headers?.['x-wp-totalpages']);
      totalPages = Number.isFinite(tp) && tp >= 1 ? tp : 1;
      page += 1;
    } while (page <= totalPages && page <= MAX_LIST_PAGES);
    return { items: out, truncated: totalPages > MAX_LIST_PAGES };
  }

  // title/content/excerpt 在 WP 里是 {raw, rendered} 或字符串两种形态：context=edit 才带 raw，
  // 只读上下文（插件/部分站点）只有 rendered。统一取字符串，调用方不必再判形态。
  // 用 ?? 而非 ||：空 raw（作者刻意清空正文）是合法值，不能用 rendered 盖掉。
  const asText = (v) => (typeof v === 'string' ? v : String(v?.raw ?? v?.rendered ?? ''));

  // 常用命名实体表：WP 标题里的 &amp; &#039; 等来自 the_title 的转义，不还原会把
  // 「A &amp; B」和「A & B」判成两个标题，去重因此漏判
  const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”',
    laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', times: '×', divide: '÷', middot: '·',
  };

  // 只还原常见实体与数字引用：完整 HTML 实体表体积大且去重场景用不到，未识别的保持原样
  function decodeEntities(text) {
    return String(text ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body) => {
      if (body[0] === '#') {
        const hex = body[1] === 'x' || body[1] === 'X';
        const n = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return m;
        try { return String.fromCodePoint(n); } catch { return m; }
      }
      const v = NAMED_ENTITIES[body.toLowerCase()];
      return v === undefined ? m : v;
    });
  }

  // 标题规范化与 Python 版 normalize_title 同口径（实体反转义 → 空白压缩 → trim → 小写）：
  // 「Test  Article」与「test article」必须判为同一标题，否则重发会重复建文
  function normalizeTitle(title) {
    return decodeEntities(title).replace(/\s+/g, ' ').trim().toLowerCase();
  }

  const clampPerPage = (n) => {
    const v = Math.floor(Number(n));
    if (!Number.isFinite(v) || v < 1) return 1;
    return Math.min(v, MAX_PER_PAGE);
  };

  // 拉取单个状态的文章（从 startPage 起，最多 MAX_LIST_PAGES 页）。
  // page 超界时 WP 返回 400 rest_post_invalid_page_number——这是「翻到底了」，不是错误。
  async function collectPostPages({ search, status, perPage, startPage }) {
    const items = [];
    const from = Math.max(1, Math.floor(Number(startPage) || 1));
    let total = 0, totalPages = 1;
    for (let page = from; page <= MAX_LIST_PAGES; page++) {
      const params = { per_page: String(perPage), page: String(page), status, ...(search ? { search } : {}) };
      let r;
      try {
        r = await raw('GET', '/wp-json/wp/v2/posts' + q(params), { fields: POST_LIST_FIELDS });
      } catch (e) {
        if (/invalid_page_number/i.test(String(e?.code))) break;
        throw e;
      }
      if (Array.isArray(r.data)) items.push(...r.data);
      const tp = Number(r.headers?.['x-wp-totalpages']);
      const tt = Number(r.headers?.['x-wp-total']);
      totalPages = Number.isFinite(tp) && tp >= 1 ? tp : 1;
      if (Number.isFinite(tt) && tt >= 0) total = tt;
      if (page >= totalPages) break;
    }
    return { items, total, totalPages, truncated: totalPages > MAX_LIST_PAGES };
  }

  // status=any 被拒（400）时的回退：按可编辑状态逐个枚举再按 id 合并去重。
  // 401 立刻上抛（凭据问题不该被吞成空列表）；其余单个状态的失败跳过，避免某个
  // 站点禁用 private/future 就让整个对账失效。
  async function collectPostsByStatuses({ search, perPage, startPage }) {
    const seen = new Set();
    const items = [];
    let total = 0, maxPages = 1, truncated = false, firstError = null, anyOk = false;
    for (const st of EDITABLE_STATUSES) {
      let res;
      try {
        res = await collectPostPages({ search, status: st, perPage, startPage });
        anyOk = true;
      } catch (e) {
        if (Number(e?.status) === 401) throw e;
        firstError = firstError || e;
        log.dim(`  WP 状态 ${st} 列举失败，已跳过：${e.message}`);
        continue;
      }
      for (const p of res.items) {
        if (p?.id !== undefined) {
          if (seen.has(p.id)) continue;
          seen.add(p.id);
        }
        items.push(p);
      }
      total += res.total; // 一篇文章只有一个状态，各状态 total 相加不会重复计数
      maxPages = Math.max(maxPages, res.totalPages);
      truncated = truncated || res.truncated;
    }
    // 只有「全部状态的请求都失败」才上抛；允许某个状态失败而其他成功（如禁用 private），
    // 也允许合法空列表（站内无文章）返回 0 条而不算失败。
    if (!anyOk && firstError) throw firstError;
    return { items, total, totalPages: maxPages, truncated };
  }

  // ===== 媒体上传：零依赖手工拼 multipart =====
  // 不用全局 FormData：undici 的 FormData 走流式 body，手算的 Content-Length 与实际字节数
  // 常常对不上，WP 侧会截断文件或直接 400；拼成整块 Buffer 才能给出确定长度。
  // 净化引号/控制字符，避免它们闭合或截断 Content-Disposition 头；
  // 正斜杠一并剔除（安全审计 L1）：filename 参数里的 / 会被部分服务端当路径处理
  function sanitizeFilename(name) {
    const s = String(name || '').replace(/[\x00-\x1f"\\/]/g, '_').trim();
    return s || 'file';
  }

  // RFC 5987 的 attr-char 之外全部百分号编码（' ( ) * 在 encodeURIComponent 里不转义，需补上）
  const encodeRfc5987 = (s) => encodeURIComponent(s).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());

  // 文件名参数：纯 ASCII 走 filename="..."；含非 ASCII 时必须同时给 filename*=UTF-8''<pct>，
  // 因为 HTTP 头按 latin-1 解码，中文直接写进去会被服务端解码成乱码或抛异常。
  // ASCII 回退名保留扩展名形态，便于老客户端/日志辨认。
  function filenameParams(filename) {
    const safe = sanitizeFilename(filename);
    if (/^[\x20-\x7e]*$/.test(safe)) return `; filename="${safe}"`;
    const fallback = safe.replace(/[^\x20-\x7e]/g, '_');
    return `; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
  }

  // probe() 的分步错误：stage 让 UI/诊断模块能区分「REST 不可达」与「认证不对」，
  // 原始错误挂 cause 保留 status/code，不丢失可诊断信息
  function withStage(err, stage, hint) {
    const e = new WpError(`${hint}（原始错误：${err?.message || '未知'}）`, { status: err?.status, code: err?.code });
    e.stage = stage;
    e.cause = err;
    return e;
  }

  // 单篇读取的规范化：发布对账（publish.mjs）只关心正文/标题/状态，原始响应里的
  // _links、guid、class_list 等既占内存又随 WP 版本漂移，统一成稳定字段便于跨版本比对
  async function readPost(id) {
    const r = await raw('GET', `/wp-json/wp/v2/posts/${encodeURIComponent(String(id))}` + q({ context: 'edit' }));
    const d = r.data || {};
    const fm = Number(d.featured_media);
    return {
      id: d.id ?? Number(id),
      title: asText(d.title),
      slug: d.slug ?? '',
      status: d.status ?? '',
      date: d.date ?? '',
      link: d.link ?? '',
      content: asText(d.content),
      excerpt: asText(d.excerpt),
      categories: Array.isArray(d.categories) ? d.categories : [],
      tags: Array.isArray(d.tags) ? d.tags : [],
      featuredMedia: Number.isFinite(fm) ? fm : 0,
      modified: d.modified ?? '',
    };
  }

  async function listPostsImpl({ search = '', page = 1, perPage = MAX_PER_PAGE, status = 'any' } = {}) {
    const pp = clampPerPage(perPage);
    const st = String(status || 'any');
    try {
      return await collectPostPages({ search, status: st, perPage: pp, startPage: page });
    } catch (e) {
      // 部分托管站在能力检查期就拒绝 status=any（400）；回退逐个可编辑状态枚举，
      // 比让调用方拿一个空列表要好。其它错误（401/网络）按原样上抛。
      if (st !== 'any' || Number(e?.status) !== 400) throw e;
      log.dim('  WP 站点拒绝 status=any，回退为逐个可编辑状态枚举');
      return await collectPostsByStatuses({ search, perPage: pp, startPage: page });
    }
  }

  // 分页拉全量后匹配（不做服务端 search：WP 的 search 是模糊匹配且含正文，
  // 「标题相同」必须由本地规范化比较判定）。返回命中数组而非单篇——历史重复文章要能全部暴露。
  async function findByTitleImpl(title) {
    const want = normalizeTitle(title);
    if (!want) return [];
    const { items } = await listPostsImpl({ status: 'any', perPage: MAX_PER_PAGE });
    return items.filter(p => normalizeTitle(asText(p?.title)) === want);
  }

  return {
    // 凭据/连通性探测：GET /wp-json/wp/v2/users/me
    async me() {
      const r = await raw('GET', '/wp-json/wp/v2/users/me' + q({ context: 'edit' }));
      return { id: r.data?.id, name: r.data?.name, roles: r.data?.roles || [] };
    },
    // 分类精确匹配（分页全量检索，A4）：命中复用，缺失创建；无权限时返回 null（发布降级为无分类，不阻断）。
    // T21④：listAll 返回 { items, truncated }；截断时 log.dim 提示（超大站点分类列举不完整，精确匹配可能落空）
    async ensureCategory(name) {
      const { items: all, truncated } = await listAll('/wp-json/wp/v2/categories', { hide_empty: 'false' }).catch(() => ({ items: [], truncated: false }));
      if (truncated) log.dim(`  WP 分类超过 ${MAX_LIST_PAGES} 页，仅比对前 ${all.length} 个（截断）`);
      const hit = all.find(c => c.name === name);
      if (hit) return hit.id;
      try {
        const created = await raw('POST', '/wp-json/wp/v2/categories', { body: { name } });
        return created.data?.id ?? null;
      } catch (e) {
        if (e?.status === 400 && /term_exists/i.test(String(e?.code)) && Number.isFinite(e?.termId)) {
          return e.termId; // 重名竞态：直接复用已存在分类
        }
        log.warn(`  WP 分类「${name}」创建失败，本批文章将不带分类：${e.message}`);
        return null;
      }
    },
    // 标签精确匹配（B2）：不存在则创建；无权限时静默丢弃（发布不因标签失败阻断）
    async ensureTag(name) {
      const { items: all } = await listAll('/wp-json/wp/v2/tags', { hide_empty: 'false' }).catch(() => ({ items: [] }));
      const hit = all.find(t => t.name === name);
      if (hit) return hit.id;
      try {
        const created = await raw('POST', '/wp-json/wp/v2/tags', { body: { name } });
        return created.data?.id ?? null;
      } catch (e) {
        log.warn(`  WP 标签「${name}」创建失败，已跳过：${e.message}`);
        return null;
      }
    },
    // 创建文章：content 为 Gutenberg 块标记；status 白名单外抛 400（调用方钳制后不应到达）
    // B-06⑤（audit 域4#11）：创建类请求取消 5xx 网络级透明重试（attempts:1）——原 raw() 默认对 5xx
    // 静默重发，但「服务端已建文、响应丢失」场景下重试会在台账之外造出第二篇文章（孤儿文章）。
    // 创建不是幂等操作：失败如实上抛，交由发布循环计失败、重试发布走台账/slug 对账。
    async createPost({ title, content, status = 'draft', categories = [], tags = [], excerpt = '', slug = '', date = '', featuredMedia = 0 }) {
      // featuredMedia 只在正整数时下发：0 是 WP 的「无特色图片」，强塞 0 会覆盖站点端已有设置
      const fm = Number(featuredMedia);
      const body = {
        title: String(title ?? '').slice(0, 200),
        content: String(content ?? ''),
        status,
        ...(slug ? { slug: String(slug).slice(0, 190) } : {}),
        ...(categories.length ? { categories } : {}),
        ...(tags.length ? { tags } : {}),
        ...(excerpt ? { excerpt: String(excerpt).slice(0, 300) } : {}),
        // 定时发布：格式由调用方按 YYYY-MM-DDTHH:MM:SS 传入，服务端负责校验/时区换算
        ...(date ? { date: String(date) } : {}),
        ...(Number.isFinite(fm) && fm > 0 ? { featured_media: fm } : {}),
      };
      const r = await raw('POST', '/wp-json/wp/v2/posts', { body, attempts: 1 });
      return { id: r.data?.id, link: r.data?.link || '', status: r.data?.status };
    },
    // B-06③（borrow:C1）：按 slug 精确反查文章（复用 listAll 分页模式）。status 需逐一枚举可编辑态
    //（EDITABLE_STATUSES；部分托管站对 status=any 在能力检查期直接拒绝）。命中返回 {id, link, status}，未命中 null。
    async findBySlug(slug) {
      const s = String(slug || '').trim();
      if (!s) return null;
      for (const st of EDITABLE_STATUSES) {
        const { items: all } = await listAll('/wp-json/wp/v2/posts', { slug: s, status: st }).catch(() => ({ items: [] }));
        const hit = all.find(p => p.slug === s);
        if (hit) return { id: hit.id, link: hit.link || '', status: hit.status };
      }
      return null;
    },
    // 更新文章（A1/B1：重发布走更新而非重复创建）；文章已被远端删除（400 rest_post_invalid_id 等）→ 返回 null 由调用方回落 create
    async updatePost(id, { title, content, status, categories = [], tags = [], excerpt = '', slug, date, featuredMedia }) {
      const fm = Number(featuredMedia);
      const body = {
        ...(title !== undefined ? { title: String(title).slice(0, 200) } : {}),
        ...(content !== undefined ? { content: String(content) } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(categories.length ? { categories } : {}),
        ...(tags.length ? { tags } : {}),
        ...(excerpt ? { excerpt: String(excerpt).slice(0, 300) } : {}),
        // 与 createPost 不同，更新用显式 undefined 判定：空串/0 是「清空 slug/取消特色图片」
        // 的有效意图，用真值判断会静默忽略，调用方以为改掉了其实没改
        ...(slug !== undefined ? { slug: String(slug).slice(0, 190) } : {}),
        ...(date !== undefined ? { date: String(date) } : {}),
        ...(featuredMedia !== undefined && Number.isFinite(fm) && fm >= 0 ? { featured_media: fm } : {}),
      };
      try {
        const r = await raw('POST', `/wp-json/wp/v2/posts/${encodeURIComponent(String(id))}`, { body });
        return { id: r.data?.id, link: r.data?.link || '', status: r.data?.status };
      } catch (e) {
        if (e?.status === 400 || e?.status === 404 || e?.status === 410) return null; // 远端已删：调用方回落新建
        throw e;
      }
    },
    // 读取单篇文章并规范化（A2 跨进程对账的辅助）；原始响应字段不再直接外泄，
    // title/content/excerpt 统一为字符串（raw 优先、rendered 兜底）
    async getPost(id) { return readPost(id); },
    // 显式别名：语义上「按 id 取」的名字比 getPost 更清楚，保留 getPost 兼容既有调用
    async getPostById(id) { return readPost(id); },
    // 列表检索：page 为起始页，返回从该页起累加的结果（最多 50 页）；truncated 表示站点还有更多
    async listPosts(opts) { return listPostsImpl(opts); },
    async findByTitle(title) { return findByTitleImpl(title); },
    // 分类/标签全量（id/name/count）：发布侧要按名称或计数做映射，没必要暴露完整分类对象。
    // T21④：truncated（additive）=任一侧翻页达 MAX_LIST_PAGES 上限仍未拉全，前端可提示站点分类/标签过多
    async listTaxonomies() {
      const [catsR, tagsR] = await Promise.all([
        listAll('/wp-json/wp/v2/categories', { hide_empty: 'false' }),
        listAll('/wp-json/wp/v2/tags', { hide_empty: 'false' }),
      ]);
      const pick = (x) => ({ id: x?.id, name: x?.name ?? '', count: Number(x?.count) || 0 });
      return {
        categories: catsR.items.filter(c => c?.id !== undefined).map(pick),
        tags: tagsR.items.filter(t => t?.id !== undefined).map(pick),
        truncated: catsR.truncated || tagsR.truncated,
      };
    },
    // 媒体上传（POST /wp-json/wp/v2/media）：data 接受 Buffer/Uint8Array/字符串
    async uploadMedia({ filename, contentType = 'application/octet-stream', data }) {
      const buf = Buffer.isBuffer(data) ? data
        : data instanceof Uint8Array ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
          : Buffer.from(String(data ?? ''), 'utf8');
      if (!buf.length) throw new WpError('上传文件为空：未提供任何字节内容');
      if (buf.length > MAX_UPLOAD_BYTES) {
        throw new WpError(`上传文件过大（${(buf.length / 1048576).toFixed(1)}MB）：WordPress 单次上传上限 20MB，请压缩后重试`);
      }
      const boundary = '----docCrawler' + randomBytes(12).toString('hex');
      // 头部与尾部单独拼 Buffer 再 concat：字符串拼接会把二进制 data 当 UTF-8 处理而损坏图片
      const head = Buffer.from(
        `--${boundary}\r\n`
        + `Content-Disposition: form-data; name="file"${filenameParams(filename)}\r\n`
        + `Content-Type: ${contentType}\r\n\r\n`,
        'utf8',
      );
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      const bodyBuf = Buffer.concat([head, buf, tail]);
      // 创建类请求（attempts:1）：网络超时后重发会在媒体库里留下重复附件
      const r = await raw('POST', '/wp-json/wp/v2/media', {
        rawBody: bodyBuf,
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': bodyBuf.length },
        attempts: 1,
      });
      return { id: r.data?.id, sourceUrl: r.data?.source_url || '', title: asText(r.data?.title) };
    },
    // 设置特色图片：单独接口而非塞进 updatePost，便于上传成功后即时回填且失败可单独重试
    async assignFeaturedMedia(postId, mediaId) {
      const mid = Number(mediaId);
      if (!Number.isFinite(mid) || mid < 0) throw new WpError('特色图片 ID 必须是非负整数');
      const r = await raw('POST', `/wp-json/wp/v2/posts/${encodeURIComponent(String(postId))}`, { body: { featured_media: mid } });
      const fm = Number(r.data?.featured_media);
      return { id: r.data?.id ?? Number(postId), featuredMedia: Number.isFinite(fm) ? fm : mid };
    },
    // 两步探测：先 /wp-json/（站点是否开放 REST），再 users/me（凭据是否有效）。
    // 拆两步是因为「404 接口不存在」和「401 密码错」的修复动作完全不同，
    // 合成一步只能给出含糊的失败。错误对象带 stage:'rest'|'auth'。
    async probe() {
      let root;
      try {
        root = await raw('GET', '/wp-json/');
      } catch (e) {
        throw withStage(e, 'rest', 'REST API 不可访问：站点可能用插件/防火墙禁用了 REST API（如 Disable REST API），或站点地址填错（应形如 https://example.com）');
      }
      let who;
      try {
        who = await raw('GET', '/wp-json/wp/v2/users/me' + q({ context: 'edit' }));
      } catch (e) {
        throw withStage(e, 'auth', '认证失败：请确认用户名（不是邮箱）与应用密码正确，且该账号具备发布权限');
      }
      // 版本号只能尽力而为：/wp-json/ 索引本身不保证返回 version，部分站点只在 X-Powered-By 里给
      const version = root.data?.version
        || /WordPress[\/ ]([\d.]+)/i.exec(String(root.headers?.['x-powered-by'] || ''))?.[1]
        || null;
      return {
        restRoot: `${base}/wp-json/`,
        user: { id: who.data?.id, name: who.data?.name, roles: who.data?.roles || [] },
        version,
      };
    },
    close() { agent.destroy?.(); },
  };
}
