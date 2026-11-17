// /api/wp/* 路由：WordPress 发布助手能力的管理员 API 面（单篇发布 + 图床 + 探测/对账）
// 全部挂在管理员鉴权下（add 默认 auth:'admin'）；错误一律经 AppError 家族或本地 catch 回 {ok:false,error}，
// 不回显密钥、不回显堆栈。读取 body 走 httpKit.readBody（本路由统一 24MB 上限，容纳 base64 后约 20MB 的文件）。
// 客户端构建与 publish.routes 同口径：密钥经 getConfigRaw 现值读取，改配置即生效（单管理员模型）。
import { getConfigRaw } from '../../config/configStore.mjs';
import { settings } from '../../config/config.mjs';
import { log } from '../../core/log.mjs';
import { readBody, send, decodePath } from '../httpKit.mjs';
import { AppError, ValidationError, PayloadTooLargeError } from '../errors.mjs';
import { createMinioClient } from '../../publisher/minioStore.mjs';
import { createWpClient, WpError } from '../../publisher/wpClient.mjs';
import { createImageGenerator } from '../../publisher/imageGen.mjs';
import { publishMarkdown, toChineseError, effectiveStatus, resolveImageBaseDir } from '../../publisher/wpPublishFlow.mjs';
import { nextScheduleSlot, rollbackScheduleDate, scheduleStrategyOf, assistantScopeFor } from '../../publisher/schedule.mjs'; // 递增发布时间（单篇发布助手 scope=assistant）

// 统一 JSON body 上限（基 64 编码的 20MB 文件约 27MB，24MB 已留足余量；single endpoint 不再各自放宽上限）
const BODY_LIMIT = 24 * 1024 * 1024;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 与 wpClient.MAX_UPLOAD_BYTES / minioStore.MAX_IMAGE_BYTES 同口径

function wpConfigured(c) { return Boolean(c.wpSiteUrl && c.wpUsername && c.wpAppPassword); }
function minioConfigured(c) { return Boolean(c.minioEndpoint && c.minioBucket && c.minioAccessKey && c.minioSecretKey); }

// 真实客户端装配（探测/列表/发布走 WP；minio 上传与预签名走图床客户端）
function buildWp() {
  const c = getConfigRaw();
  if (!wpConfigured(c)) throw new ValidationError('WordPress 未配置：请在「配置中枢 · 发布通道（WordPress）」填写站点地址/用户名/应用密码');
  return createWpClient({ siteUrl: c.wpSiteUrl, username: c.wpUsername, appPassword: c.wpAppPassword, timeoutMs: Number(c.wpTimeoutMs) || 60000 });
}
function buildMinio() {
  const c = getConfigRaw();
  if (!minioConfigured(c)) throw new ValidationError('MinIO 图床未配置：请填写端点/桶/AccessKey/SecretKey');
  return createMinioClient({
    endpoint: c.minioEndpoint, bucket: c.minioBucket, accessKey: c.minioAccessKey, secretKey: c.minioSecretKey,
    prefix: c.minioPrefix, conflictPolicy: c.minioConflictPolicy, keyTemplate: c.minioKeyTemplate,
    urlMode: c.minioUrlMode, presignTtlSec: Number(c.minioPresignTtlSec) || 3600,
  });
}

// 统一的失败回执（{ok:false,error}）。extra 用于 probe 的 stage 等附加字段；不回显凭据/堆栈。
function fail(ctx, status, error, extra = {}) {
  send(ctx.res, status, { ok: false, error: String(error || '操作失败'), ...extra });
}

// 把任意异常安全收口为中文文案：AppError 已带业务文案直取；WpError/expose 也直取；其余转 explainWpError 三段并发送服务端日志。
function safeError(e) {
  if (e instanceof AppError) return e.message;
  if (e && e.expose === true && typeof e.message === 'string') return e.message;
  try { return toChineseError(e); } catch { /* 兜底 */ }
  return '内部错误';
}

// ===== 字段归一 =====
// WP 标题/正文等是 {raw, rendered} 或字符串两种形态；只读上下文只有 rendered。统一取字符串（raw ?? rendered）。
const asText = (v) => (typeof v === 'string' ? v : String(v?.raw ?? v?.rendered ?? ''));
// 列表项投影（不含正文）：GET /api/wp/posts 契约字段
function listItem(p) {
  const fm = Number(p?.featuredMedia ?? p?.featured_media);
  return {
    id: p?.id,
    title: asText(p?.title),
    slug: p?.slug ?? '',
    status: p?.status ?? '',
    date: p?.date ?? '',
    link: p?.link ?? '',
    excerpt: asText(p?.excerpt),
    categories: Array.isArray(p?.categories) ? p?.categories : [],
    tags: Array.isArray(p?.tags) ? p?.tags : [],
    featuredMedia: Number.isFinite(fm) ? fm : 0,
  };
}
// 单篇详情：getPostById 已尽量归一，这里兜底 raw 对象形态（并行竞态下方法缺席/返回 raw 时仍是稳定结构）
function postDetail(p) {
  const fm = Number(p?.featuredMedia ?? p?.featured_media);
  return {
    id: p?.id,
    title: asText(p?.title),
    slug: p?.slug ?? '',
    status: p?.status ?? '',
    date: p?.date ?? '',
    link: p?.link ?? '',
    content: asText(p?.content),
    excerpt: asText(p?.excerpt),
    categories: Array.isArray(p?.categories) ? p?.categories : [],
    tags: Array.isArray(p?.tags) ? p?.tags : [],
    featuredMedia: Number.isFinite(fm) ? fm : 0,
    modified: p?.modified ?? '',
  };
}

// base64 严格校验：只允许标准字母表与合法填充，长度须为 4 的倍数——Buffer.from 对非法字符静默忽略，
// 不校验会吞掉截断/损坏的数据，decode 失败必须显式 400。
function decodeBase64(v, label) {
  const s = String(v ?? '').trim();
  if (!s || !/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) {
    throw new ValidationError(`${label} 的 base64 数据无效`);
  }
  try {
    const buf = Buffer.from(s, 'base64');
    if (!buf.length) throw new Error('空');
    return buf;
  } catch { throw new ValidationError(`${label} 的 base64 数据无效`); }
}

// status/date 入口校验（安全审计 M2）：单篇 create/update 与批量链路（publish.mjs WP_STATUSES）同口径，
// 非法值在路由层即 400，不透传给 WP。date 为 WP REST 本地时间格式（不带时区后缀）。
const WP_STATUS_WHITELIST = ['draft', 'publish', 'private', 'pending'];
const RE_WP_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
function assertStatusDate(body) {
  if (body.status !== undefined && !WP_STATUS_WHITELIST.includes(String(body.status))) {
    throw new ValidationError(`文章状态「${body.status}」不合法：仅支持 ${WP_STATUS_WHITELIST.join(' / ')}`);
  }
  if (body.date !== undefined && String(body.date) && !RE_WP_DATE.test(String(body.date))) {
    throw new ValidationError(`定时日期「${body.date}」格式不合法：需要 YYYY-MM-DDTHH:MM:SS`);
  }
}

// front-matter 的 status / date（排程判定要用；解析口径必须与 markdownToWp.parseFrontMatter 一致）。
// 只取 front-matter 头部的字段，不解析正文——publishMarkdown 内部会再解析一次全文并做
// 真正生效的那次判定（两处读的是同一个 front-matter 形态，不会分叉）。
// 解析规则与 markdownToWp.parseFrontMatter 逐字一致：`key: "value"` / `key: value` 都收，
// 值两端的引号被剥掉（`\"` 还原为 `"`）。
function frontMatterField(markdown, key) {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(String(markdown ?? ''));
  if (!m) return '';
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_]+):\s*"?(.*?)"?\s*$/.exec(line.trim());
    if (kv && kv[1] === key) return kv[2].replace(/\\"/g, '"');
  }
  return '';
}
const frontMatterStatusOf = (markdown) => frontMatterField(markdown, 'status');
const frontMatterDateOf = (markdown) => frontMatterField(markdown, 'date');

// 递增排程决策（发布助手单篇，POST /api/wp/publish）：抽出为纯函数便于离线单测（路由本体要真实 WP 客户端）。
// status 口径【与 wpPublishFlow.publishMarkdown 严格同源】（复核 MUST-FIX：此前两处各写一套，
// 会出现「markdown front-matter 写 status: publish、请求体不传 status」时——发布按 publish 立即上线，
// 排程却判成 draft 不分配日期，publish 文章绕过递增排程）。现在两处都走 effectiveStatus：
//   options.status（请求体）→ front-matter status → cfg.wpDefaultStatus → 'draft'
// date 口径同样同源（复核发现同一类漂移）：请求体 date → front-matter date → 排程槽位。
//   此前 publishMarkdown 的 date 取 `options.date || fm.date || ''`，而路由层只看 body.date——
//   markdown front-matter 写了 date 时，路由层会另外分配一个排程槽位并把 options.date 下发，
//   两者相冲（front-matter 的 date 被排程槽位盖掉），等于「用户指定的日期不生效」。
//   现在前端显式 date 与 front-matter date 都优先于排程槽位（且不占槽位）。
//
// 返回值 { date, allocated } 的 allocated 是**失败归还的判据**（复核 MUST-FIX 回归）：
//   - allocated=true  ⇔ date 来自 nextScheduleDate 分配的新槽位（游标已被 +1 天推进）→ 发布失败时应归还；
//   - allocated=false ⇔ date 是用户显式指定值（body.date / fm.date，从未调用 nextScheduleDate）
//     ——对这种值归还会把游标错误回退（当显式日期恰好等于最近一次自动槽位时，rollbackScheduleDate
//     的守卫会误判通过），导致下一篇自动发布复用已用日期、两篇文章撞同一发布日期，
//     破坏需求 B「依次递增 / 不重复」的核心不变量。
// 因此路由层只在 allocated=true 时调用 rollbackScheduleDate。
//
// 否则 status=publish 时按 wpScheduleStart 分配递增槽位（scope 固定 assistant：跨请求、跨重启续增，
// 与任务链路 scope task:<taskId> 隔离；口径说明见 schedule.mjs 文件头）。
// 定时发布策略（参数中心「WordPress 发布」）全局共用：cfg.wpScheduleMode 为 fixed/random 时按策略
// 生成当日槽位（off=每日一篇现状路径）；startTime（起始时刻）仅 off 模式的首篇初始化消费。
// @returns {{date:string, allocated:boolean, warnings:string[]}} date=本篇实际发布时间（''=不排程）；
//   allocated=是否本轮新占槽；warnings=排程告警（当前只有随机时段容量不足的截断，additive 字段）
export function resolveAssistantDate(body = {}, cfg = {}, frontMatter = {}) {
  const fmStatus = typeof frontMatter === 'string' ? frontMatter : String(frontMatter?.status ?? '');
  const fmDate = typeof frontMatter === 'string' ? '' : String(frontMatter?.date ?? '');
  const explicit = String(body.date ?? '').trim() || fmDate.trim();
  if (explicit) return { date: explicit, allocated: false, warnings: [] }; // 显式日期：未占槽，失败也不归还
  const status = effectiveStatus({ status: body.status, fmStatus, defaultStatus: cfg.wpDefaultStatus });
  if (status !== 'publish') return { date: '', allocated: false, warnings: [] };
  const slot = nextScheduleSlot({
    scope: assistantScopeFor(cfg), start: cfg.wpScheduleStart,
    startTime: cfg.wpScheduleStartTime ?? '',
    strategy: scheduleStrategyOf(cfg),
  });
  return { date: slot.date, allocated: true, warnings: slot.warnings || [] };
}

export function register(add) {
  // 探测：两步（REST 可达性 → 凭据/权限）。详情结构与 restRoot 对象/ capabilities 由 wpClient.probe 契约提供；
  // 兜底兼容旧 probe 返回 restRoot 为字符串的形态（name/description 置空，capabilities 置空对象）。
  // E1（质量审计）：客户端关闭一律收进 finally——原来 close 写在 try/catch 之外，send 或后续逻辑
  // 抛错即跳过关闭，keep-alive Agent 逐次泄漏。
  add('GET', '/api/wp/probe', async ctx => {
    const wp = buildWp();
    let probe;
    try {
      probe = await wp.probe();
    } catch (e) {
      const stage = e?.stage === 'auth' ? 'auth' : 'rest';
      return fail(ctx, 502, safeError(e), { stage });
    } finally {
      wp.close?.();
    }
    const rr = probe?.restRoot;
    const restRoot = rr && typeof rr === 'object'
      ? { name: rr.name ?? '', description: rr.description ?? '', url: rr.url ?? '' }
      : { name: null, description: null, url: String(rr ?? '') };
    const u = probe?.user || {};
    const user = { id: u.id, name: u.name, roles: u.roles || [], capabilities: u.capabilities || {} };
    send(ctx.res, 200, { ok: true, restRoot, user, version: probe?.version ?? null });
  });

  // 文章列表（status=any 被托管站拒绝的回退由 wpClient.listPosts 内部处理）
  add('GET', '/api/wp/posts', async ctx => {
    const q = ctx.url.searchParams;
    const wp = buildWp();
    try {
      const r = await wp.listPosts({
        search: q.get('search') ?? '',
        page: Number(q.get('page')) || 1,
        perPage: Number(q.get('perPage')) || 20,
        status: q.get('status') ?? 'any',
      });
      send(ctx.res, 200, {
        items: (r.items || []).map(listItem),
        total: r.total ?? 0,
        totalPages: r.totalPages ?? 0,
        truncated: Boolean(r.truncated),
      });
    } catch (e) { fail(ctx, 502, safeError(e)); }
    finally { wp.close?.(); }
  });

  // 单篇详情
  add('GET', /^\/api\/wp\/posts\/([^/]+)$/, async ctx => {
    const id = decodePath(ctx.params[0]);
    if (!id) throw new AppError('NotFoundError', '文章不存在');
    const wp = buildWp();
    let p;
    try { p = await wp.getPostById(id); } catch (e) { return fail(ctx, 502, safeError(e)); }
    finally { wp.close?.(); }
    if (!p || p.id === undefined) { send(ctx.res, 404, { ok: false, error: '文章不存在或已被删除' }); return; }
    send(ctx.res, 200, { post: postDetail(p) });
  });

  // 更新单篇（远端已删 → 404）
  add('POST', /^\/api\/wp\/posts\/([^/]+)$/, async ctx => {
    const id = decodePath(ctx.params[0]);
    if (!id) throw new AppError('NotFoundError', '文章不存在');
    const body = await readBody(ctx.req, { maxBytes: BODY_LIMIT });
    assertStatusDate(body); // 安全审计 M2：status/date 白名单与格式钳制
    const wp = buildWp();
    let r;
    let detail = null;
    try {
      r = await wp.updatePost(id, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.content !== undefined ? { content: body.content } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.date !== undefined ? { date: body.date } : {}),
        ...(body.categories !== undefined ? { categories: body.categories } : {}),
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
        ...(body.featuredMedia !== undefined ? { featuredMedia: body.featuredMedia } : {}),
        ...(body.excerpt !== undefined ? { excerpt: body.excerpt } : {}),
        ...(body.slug !== undefined ? { slug: body.slug } : {}),
      });
      if (r) detail = await wp.getPostById(r.id).catch(() => null); // 回读失败降级为最小结构，不影响主流程
    } catch (e) { return fail(ctx, 502, safeError(e)); }
    finally { wp.close?.(); }
    if (!r) { send(ctx.res, 404, { ok: false, error: '文章不存在或已被远端删除' }); return; }
    send(ctx.res, 200, { ok: true, post: detail || { id: r.id, link: r.link, status: r.status } });
  });

  // 新建文章（dedupe 命中同标题则转更新）
  add('POST', '/api/wp/posts', async ctx => {
    const body = await readBody(ctx.req, { maxBytes: BODY_LIMIT });
    if (!String(body.title ?? '').trim()) throw new ValidationError('标题不能为空');
    if (body.content === undefined) throw new ValidationError('正文不能为空');
    assertStatusDate(body); // 安全审计 M2：status/date 白名单与格式钳制
    const wp = buildWp();
    const payload = {
      title: String(body.title).slice(0, 200),
      content: String(body.content ?? ''),
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.date !== undefined ? { date: body.date } : {}),
      ...(Array.isArray(body.categories) ? { categories: body.categories } : {}),
      ...(Array.isArray(body.tags) ? { tags: body.tags } : {}),
      ...(body.featuredMedia !== undefined ? { featuredMedia: Number(body.featuredMedia) || 0 } : {}),
      ...(body.excerpt !== undefined ? { excerpt: body.excerpt } : {}),
      ...(body.slug ? { slug: body.slug } : {}),
    };

    let deduped = false;
    let id = null;
    let detail = null;
    try {
      if (body.dedupe === true) {
        const hits = typeof wp.findByTitle === 'function' ? await wp.findByTitle(payload.title).catch(() => []) : [];
        const hit = Array.isArray(hits) ? hits.find(h => h?.id !== undefined) : null;
        if (hit) { const r = await wp.updatePost(hit.id, payload); if (!r) throw new Error('目标文章已被远端删除'); id = r.id; deduped = true; }
      }
      if (id == null) { const r = await wp.createPost(payload); id = r.id; }
      detail = await wp.getPostById(id).catch(() => null);
    } catch (e) { return fail(ctx, 502, safeError(e)); }
    finally { wp.close?.(); }

    const post = detail || { id, title: payload.title, link: '', status: payload.status, slug: payload.slug };
    send(ctx.res, 200, { ok: true, post, deduped });
  });

  // 单篇 Markdown 发布（front-matter + 内联图/本地图转存 + 去重，全部由 wpPublishFlow 编排）
  add('POST', '/api/wp/publish', async ctx => {
    const body = await readBody(ctx.req, { maxBytes: BODY_LIMIT });
    if (!String(body.markdown ?? '').trim()) throw new ValidationError('markdown 不能为空');
    const c = getConfigRaw();
    if (!wpConfigured(c)) throw new ValidationError('WordPress 未配置：请在「配置中枢 · 发布通道（WordPress）」填写站点地址/用户名/应用密码');
    // imageGen：未配生图模型/Key 时 createImageGenerator 返回 null，deps 里就是「没有生图能力」，
    // publishMarkdown 据此跳过特色图生成（测试注入 mock deps 无该键同样自动跳过）
    const deps = { wp: buildWp(), imageGen: createImageGenerator(c) };
    try {
      // 仅在内联图转存目标为 minio 时才要求图床齐备并注入客户端（none/media 不需要图床）。
      // E1（质量审计）：此校验移入 try 内——原来在 try 外 throw 时 deps.wp 永不 close（Agent 泄漏）；
      // ValidationError 仍按原样上抛（finally 只关客户端，不改异常类型，400 映射不变）。
      if (body.uploadImages === true && (c.wpImageTarget || 'minio') === 'minio') {
        if (!minioConfigured(c)) throw new ValidationError('内联图转存目标为 MinIO，但图床未配置：请填写端点/桶/AccessKey/SecretKey');
        deps.minio = buildMinio();
      }
      // F-54：本地图片目录（发布助手可选）——仅「要转存 + minio 目标 + 填了目录」时校验；
      // media/none 目标由发布流记 skipped + 告警，未填目录则不启用（行为同改造前）。
      let imageBaseDir = null;
      if (body.uploadImages === true && (c.wpImageTarget || 'minio') === 'minio' && String(body.imageBaseDir ?? '').trim()) {
        const r = await resolveImageBaseDir({ raw: String(body.imageBaseDir).trim(), outputDir: settings.outputDir });
        if (!r.ok) throw new ValidationError(r.error);
        imageBaseDir = r.abs;
      }
      try {
        // 递增排程：只调用一次——resolveAssistantDate 内部分配槽位即把游标前推并落 kv（off 模式 +1 天，
        // fixed/random 模式消耗当日计划 left），调两次会跳过一个槽位。
        // front-matter 的 status / date 必须一并参与判定（与 publishMarkdown 同一真源 effectiveStatus）：
        // markdown 里写 `status: publish` 而请求体不传 status 时，文章会以 publish 发布——若排程按
        // 「无 status → draft」判定就会漏排程（复核 MUST-FIX）；front-matter 写了 date 时，该日期优先于
        // 排程槽位（同源口径，见 resolveAssistantDate 注释）。这里只解析 front-matter 头部取这两个字段，
        // 正文解析仍由 publishMarkdown 负责（不重复解析全文）。
        const fmStatus = frontMatterStatusOf(body.markdown);
        const fmDate = frontMatterDateOf(body.markdown);
        // allocated=true 表示 date 来自排程游标新分配的槽位（游标已 +1 天推进）；
        // allocated=false 表示 date 是用户显式指定值（body.date / fm.date，从未占槽）。
        // scheduleWarnings：排程告警（随机时段容量不足的截断）。助手链路没有 taskId，
        // task_events 表不收无任务上下文的事件（store.mjs:445），故按最接近方式落地：
        // 服务端 log.warn + HTTP 响应 warnings 透出（文案带「定时发布策略」前缀避免与发布告警混淆）。
        const { date: scheduleDate, allocated, warnings: scheduleWarnings } = resolveAssistantDate(body, c, { status: fmStatus, date: fmDate });
        for (const w of scheduleWarnings) log.warn(`定时发布策略：${w}`);
        let rep;
        try {
          rep = await publishMarkdown({
            markdown: body.markdown,
            options: {
              status: body.status, date: scheduleDate, categories: body.categories, tags: body.tags,
              featuredMedia: body.featuredMedia, excerpt: body.excerpt, slug: body.slug,
              uploadImages: body.uploadImages === true, dedupe: body.dedupe === true,
              ...(imageBaseDir ? { imageBaseDir } : {}), // F-54：本地图片目录（校验过的绝对路径）
            },
            deps,
            cfgRaw: c,
          });
        } catch (e) {
          // 发布失败 → 仅归还「本次从排程游标新分配」的槽位（复核 SHOULD-FIX #3：否则失败重试会跳日）。
          // 显式 date 从未占槽，绝不能归还（复核 MUST-FIX 回归）：用户显式选的日期恰好等于最近一次
          // 自动槽位时，rollbackScheduleDate 的「游标 next === 本篇+1天」守卫会误判通过，把游标错误
          // 回退，下一篇自动发布就会复用已用日期 → 两篇文章撞同一发布日期。
          // 只归还「本次分配且尚未被后续请求推进」的槽位；归还失败不掩盖原异常。
          if (allocated) {
            try { rollbackScheduleDate({ scope: assistantScopeFor(c), date: scheduleDate }); } catch { /* 归还失败不影响报错 */ }
          }
          throw e;
        }
        // date 回显本次实际下发的时间（排程分配值或用户显式指定值），供前端提示「已排程至…」；
        // warnings 合并发布告警与排程告警（additive：无告警时为空数组，与既有形态一致）
        send(ctx.res, 200, {
          ok: true, post: rep.post, action: rep.action, images: rep.images,
          warnings: [...(rep.warnings || []), ...scheduleWarnings.map(w => `定时发布策略：${w}`)],
          ...(scheduleDate ? { date: scheduleDate } : {}),
        });
      } catch (e) { fail(ctx, 502, safeError(e)); }
    } finally {
      deps.wp?.close?.(); deps.minio?.close?.();
    }
  });

  // 上传到 WordPress 媒体库（20MB 上限）
  add('POST', '/api/wp/media', async ctx => {
    const body = await readBody(ctx.req, { maxBytes: BODY_LIMIT });
    const buf = decodeBase64(body.dataBase64, '文件');
    if (buf.length > MAX_MEDIA_BYTES) throw new PayloadTooLargeError('文件超过 20MB 上限，请压缩后重试');
    const wp = buildWp();
    try {
      const m = await wp.uploadMedia({
        filename: body.filename || 'file', contentType: body.contentType || 'application/octet-stream', data: buf,
      });
      send(ctx.res, 200, { ok: true, media: { id: m.id, sourceUrl: m.sourceUrl, title: m.title } });
    } catch (e) { fail(ctx, 502, safeError(e)); }
    finally { wp.close?.(); }
  });

  // 分类/标签全量
  add('GET', '/api/wp/taxonomies', async ctx => {
    const wp = buildWp();
    try {
      const t = await wp.listTaxonomies();
      send(ctx.res, 200, { categories: t.categories || [], tags: t.tags || [] });
    } catch (e) { fail(ctx, 502, safeError(e)); }
    finally { wp.close?.(); }
  });

  // 标题去重检索
  add('GET', '/api/wp/dedupe', async ctx => {
    // searchParams.get 已做 URI 解码，不能再过 decodePath（否则标题含字面 % 会被二次 decode 抛错 → null）
    const title = String(ctx.url.searchParams.get('title') ?? '').trim();
    if (!title) throw new ValidationError('title 参数不能为空');
    const wp = buildWp();
    try {
      const hits = await wp.findByTitle(title);
      const matches = (Array.isArray(hits) ? hits : []).map(p => ({
        id: p?.id, title: asText(p?.title), status: p?.status ?? '', link: p?.link ?? '', modified: p?.modified ?? '',
      }));
      send(ctx.res, 200, { exists: matches.length > 0, matches });
    } catch (e) { fail(ctx, 502, safeError(e)); }
    finally { wp.close?.(); }
  });

  // MinIO 上传（dataBase64；冲突策略可每次覆盖配置默认值）
  add('POST', '/api/wp/minio/upload', async ctx => {
    const body = await readBody(ctx.req, { maxBytes: BODY_LIMIT });
    const buf = decodeBase64(body.dataBase64, '文件');
    if (buf.length > MAX_MEDIA_BYTES) throw new PayloadTooLargeError('文件超过 20MB 上限，请压缩后重试');
    const mc = buildMinio();
    try {
      const r = await mc.putBuffer({
        filename: body.filename || 'file', contentType: body.contentType || 'application/octet-stream',
        body: buf, conflictPolicy: body.conflictPolicy,
      });
      send(ctx.res, 200, { ok: true, url: r.url, key: r.key, bytes: r.bytes, deduped: Boolean(r.deduped) });
    } catch (e) { fail(ctx, 502, safeError(e)); }
    finally { mc.close?.(); }
  });

  // MinIO 预签名
  add('POST', '/api/wp/minio/presign', async ctx => {
    const body = await readBody(ctx.req, { maxBytes: BODY_LIMIT });
    if (!String(body.key ?? '').trim()) throw new ValidationError('key 不能为空');
    const mc = buildMinio();
    try {
      const r = await mc.presignGet(body.key, body.expiresSec);
      send(ctx.res, 200, { ok: true, url: r.url, expiresAt: r.expiresAt });
    } catch (e) { fail(ctx, 502, safeError(e)); }
    finally { mc.close?.(); }
  });
}