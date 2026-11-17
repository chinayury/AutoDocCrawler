// 单篇发布编排（管理后台 /api/wp/publish 的落地层）：Markdown → Gutenberg 块 → 去重 → 建文/更新
// 与 publish.mjs（任务产物批量发布）不同：本流程只吃「一段 markdown 字符串」，不碰任务产物目录/台账，
// 供后台「直接发一篇文章」这类即时操作复用。依赖 wp/minio 经 deps 注入（路由层用真实客户端，测试可 mock）。
// 设计约束：
//   - 内联图转存只认 data:image 形态；远程 http(s) 图一律不抓取（防 SSRF：目标来自不可信正文）。
//   - F-54：本地相对路径图片（options.imageBaseDir 提供时）经 minio.uploadImage 上传换链，
//     双重沙箱 containment（路由校验 + 流内单图判定）；target=media/none 时本地图记 skipped。
//   - 单图失败只记 warning，绝不中断整篇发布——正文里暂时少一张图比整篇发不出去轻得多。
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { parseFrontMatter, mdToBlockHtml } from './markdownToWp.mjs';
import { explainWpError } from './wpDiagnose.mjs';
import { ensureFeaturedImage } from './wpFeaturedImage.mjs';
import { slugTail } from '../core/naming.mjs'; // Q1 收敛：slug 尾段单一出处（原本文件内本地副本已删除）
import { settings } from '../config/config.mjs'; // P13：media sidecar 缺省落产物根目录（可用 options.imageSidecarDir 覆盖，测试注入用）

// MIME → 扩展名（内联图转存时拼文件名）。同时充当子类型白名单：不在表内的 MIME 直接拒绝转存，
// 防止把任意 application/xxx 伪装成图片塞进图床（安全审计 L5）。
const EXT_BY_MIME = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-icon': 'ico', 'image/avif': 'avif', 'image/tiff': 'tiff',
};

// 单篇内联图转存上限（安全审计 M1）：批量链路有 MAX_IMAGES_PER_RUN=500，单篇即时发布同样需要上限，
// 否则 24MB body 内可塞入数千张极小 data 图，放大成数千次对图床/WP 的外发请求。
// 50 张对单篇文章已是极宽裕的余量；单图解码后上限与图床 20MB 口径一致。
const MAX_INLINE_IMAGES = 50;
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;

// ===== P13（borrow:P13 发布图片 sidecar）：WP 媒体库防跨发布重复上传 =====
// WP 端媒体上传按【文件名】去重而非内容 hash（R3-9 佐证）——target='media' 每次全量 uploadMedia 会让
// 同一张图跨两次发布在媒体库堆重复附件。产物目录落 `.images.json` sidecar（sha256(字节) →
// { mediaId, sourceUrl, uploadedAt }）：发布前查表，hash 未变复用 sourceUrl 跳过上传；未命中/hash
// 变化才 uploadMedia 并回写。MinIO 目标内容寻址天然幂等（minioStore.putObject exists 探测），不走此表。
// sidecar 目录：options.imageSidecarDir（显式注入）|| 产物根 settings.outputDir（助手链路无任务上下文，
// 取产物根为唯一稳定落点；键为内容 hash，跨任务复用与「WP 媒体库全局共享」语义一致）。
const MEDIA_SIDECAR_FILENAME = '.images.json';
function loadMediaSidecar(dir) {
  try {
    const obj = JSON.parse(readFileSync(join(dir, MEDIA_SIDECAR_FILENAME), 'utf8'));
    return (obj && typeof obj === 'object' && obj.images && typeof obj.images === 'object')
      ? new Map(Object.entries(obj.images)) : new Map();
  } catch { return new Map(); } // 缺失/坏数据视同空表（退化为全量上传，行为同改造前）
}
function saveMediaSidecar(dir, map) {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, MEDIA_SIDECAR_FILENAME), JSON.stringify({ version: 1, images: Object.fromEntries(map) }, null, 2), 'utf8');
  } catch { /* sidecar 写失败不阻断发布（下次全量重传，行为同改造前） */ }
}

// ===== F-54：本地图片目录解析（发布助手「直接发一篇文章」链路）=====
// 语义与安全口径同 publish.mjs localizeImages 的沙箱纪律，但沙箱从「任务产物目录」换成
// 「产物根目录 settings.outputDir」：助手链路不碰任务台账，由用户在面板填一个目录
// （通常是章节 .md 所在目录），正文里的本地相对图片引用相对它解析后上传图床换链。
// 双重防线：路由层先校验（非法 400），发布流内每张图再判一次 containment（不信任单点校验）。
// 错误文案只给类型原因、不回显绝对路径（finding #3 纪律）。
export async function resolveImageBaseDir({ raw, outputDir } = {}) {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: true, abs: null }; // 缺省 = 不启用本地图转存（行为与改造前逐字节一致）
  const root = resolve(String(outputDir ?? ''));
  let abs;
  try { abs = resolve(root, s); } catch { return { ok: false, error: '本地图片目录配置非法' }; }
  // containment：等于根或以根+分隔符开头（win32 大小写不敏感，同 F-60 isInsideWorkspace 口径）
  const norm = p => (process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p).replace(/\/+$/, '');
  const nAbs = norm(abs), nRoot = norm(root);
  if (nAbs !== nRoot && !nAbs.startsWith(nRoot + '/')) {
    return { ok: false, error: '本地图片目录不在产物根目录（output/）内，已拒绝' };
  }
  try {
    const st = await stat(abs);
    if (!st.isDirectory()) return { ok: false, error: '本地图片目录不是一个目录' };
  } catch {
    return { ok: false, error: '本地图片目录不存在' };
  }
  return { ok: true, abs };
}

// 本地图片引用识别（HTML 层，mdToBlockHtml 之后）：<img ... src="相对路径">。
// 「本地」= 无 scheme、非协议相对（//）、非锚点（#）、非根相对（/）——后者无法映射到
// 本地文件（根相对会指向 WP 站点根，保持原样由 WP 解释）。i 标志兼容 <IMG SRC=> 原文透传。
const RE_LOCAL_IMG_SRC = /(<img\b[^>]*?src=")([^"]*)(")/gi;
const isLocalImgSrc = u => !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(String(u || ''));

// status 白名单与 publish.mjs 的 WP_STATUSES 同口径（安全审计 M2）：
// 非法 status 直发 WP 会被 400 拒绝，但在本地先拦能给用户明确的中文提示。
export const WP_STATUS_WHITELIST = ['draft', 'publish', 'private', 'pending'];

// 「文章最终状态」的唯一真源（复核 MUST-FIX：排程判定与实际发布此前是两套编码，会漂移）。
// 优先级：显式入参（请求体 options.status）→ front-matter status → 配置默认 wpDefaultStatus → 'draft'。
// 三处调用方（publishMarkdown 本体、wp.routes 的排程判定、publish.routes 的状态决策）
// 必须全部走这里，否则「是否 publish」会出现两个答案（典型后果：markdown front-matter 写
// status: publish 而请求体不传 status 时，发布按 publish 立即上线、却绕过了递增排程）。
// 保持与历史实现逐字一致的 `||` 链语义（空串视为未填）。
export function effectiveStatus({ status, fmStatus, defaultStatus } = {}) {
  return String(status || fmStatus || defaultStatus || 'draft');
}
// WP REST 的 date 是本地时间 YYYY-MM-DDTHH:MM:SS（不带时区后缀）；畸形值可能被 WP 按 ISO8601
// 宽松解析成非预期定时发布，入口必须钳制格式（安全审计 M2）。
const RE_WP_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;

// slugTail 已收敛至 core/naming.mjs（Q1）；本文件顶部导入，行为逐字节一致

// 确定性 slug：dc-<标题的 12 位摘要><标题 tail>。稳定在标题上而非正文上——同一标题重发
// 时 slug 不变，dedupe(both) 的 findBySlug 才能复联上一版走 update（正文改了也不会变孤儿）。
function deterministicSlug(title) {
  const key = createHash('sha256').update(String(title ?? '')).digest('hex').slice(0, 12);
  return `dc-${key}${slugTail(title)}`;
}

// async 字符串替换（exec 循环收集后拼接）。avoid 用正则 replace 的回调返回 Promise：
// String.replace 只认同步返回值，回调返回 Promise 会被强转成 "NaN"/"[object Promise]" 混进正文。
async function replaceAsync(s, re, fn) {
  const pieces = [];
  let last = 0;
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(s))) {
    pieces.push(s.slice(last, m.index));
    pieces.push(await fn(...m));
    last = m.index + m[0].length;
  }
  pieces.push(s.slice(last));
  return pieces.join('');
}

// front-matter 的 categories/tags 是逗号串（naming.fm 形态），也可能落到数组。统一拍平成字符串列表。
function toStrList(v) {
  if (v == null) return [];
  const arr = Array.isArray(v) ? v : String(v).split(',');
  return arr.map(x => String(x).trim()).filter(Boolean);
}

// 分类/标签 ID 与名称混排解析：纯数字按 ID；其余走 ensureCategory/ensureTag 求 ID。
// ensure 返回 null（无权限/失败）时丢弃该项并记 warning，不阻断整篇。
async function resolveTerms(list, kind, deps, warnings) {
  const ensure = kind === 'category' ? deps.wp?.ensureCategory : deps.wp?.ensureTag;
  const ids = [];
  const label = kind === 'category' ? '分类' : '标签';
  for (const raw of toStrList(list)) {
    if (/^\d+$/.test(raw)) { ids.push(Number(raw)); continue; }
    if (typeof ensure !== 'function') { warnings.push(`${label}「${raw}」需按名称创建，但 WP 客户端缺少 ensure${kind === 'category' ? 'Category' : 'Tag'} 能力，已跳过`); continue; }
    try {
      const id = await ensure.call(deps.wp, raw);
      if (Number.isFinite(id)) ids.push(id);
      else warnings.push(`${label}「${raw}」解析失败（无权限或站点拒建），已跳过`);
    } catch (e) {
      warnings.push(`${label}「${raw}」解析出错，已跳过：${e?.message || e}`);
    }
  }
  return [...new Set(ids)];
}

// front-matter 缺 title 时取正文首个一级标题，再退化到「未命名文章」
function resolveTitle(fmData, body) {
  const t = String(fmData?.title ?? '').trim();
  if (t) return t;
  const h1 = /^#\s+(.+)$/m.exec(String(body ?? ''));
  if (h1) return h1[1].trim();
  return '未命名文章';
}

/**
 * 发布一段 markdown 为一篇 WordPress 文章。
 * @param {object} args
 * @param {string} args.markdown 含 front-matter 的 markdown 正文
 * @param {object} [args.options] 覆盖项：{ status, date, categories, tags, featuredMedia, excerpt, slug, uploadImages(bool), dedupe(bool), imageBaseDir(string), imageSidecarDir(string) }
 *   imageBaseDir：本地图片目录（F-54，发布助手可选）。提供且 uploadImages=true 且 wpImageTarget=minio 时，
 *   正文内 <img src="相对路径"> 的图片上传 MinIO 换公网直链；目录须在产物根 output/ 内（路由层已校验）。
 *   imageSidecarDir：P13 media sidecar 落点（.images.json 所在目录）；缺省=产物根 settings.outputDir。
 * @param {object} args.deps 注入客户端 { wp, minio, imageGen }
 * @param {object} [args.cfgRaw] 运行时配置快照（wpDedupeMode/wpImageTarget/wpDefaultStatus/minioConflictPolicy/wpAutoFeaturedImage/llmImageModel）
 * @returns {Promise<{post:object, action:'created'|'updated', images:{uploaded:number,reused:number,failed:number,skipped:number}, warnings:string[]}>}
 */
export async function publishMarkdown({ markdown, options = {}, deps = {}, cfgRaw = {} }) {
  if (typeof deps.wp !== 'object' || deps.wp === null) throw new Error('WordPress 客户端未注入（deps.wp）');
  const warnings = [];
  const images = { uploaded: 0, reused: 0, failed: 0, skipped: 0 }; // reused：P13 sidecar 命中复用（additive）
  const localImgCache = new Map(); // F-54：篇内本地图片去重（abs 路径 → 外链，同文件多引用只上传一次）

  const { data: fm, body } = parseFrontMatter(String(markdown ?? ''));
  if (!String(body).trim()) throw new Error('正文为空：没有可发布的内容');

  const title = resolveTitle(fm, body);
  const status = effectiveStatus({ status: options.status, fmStatus: fm.status, defaultStatus: cfgRaw.wpDefaultStatus });
  // status/date 入口校验（安全审计 M2）：与批量链路（publish.mjs WP_STATUSES 白名单）对齐，
  // 非法值在本地即拦下，不把畸形数据透传给 WP 端
  if (!WP_STATUS_WHITELIST.includes(status)) {
    throw new Error(`文章状态「${status}」不合法：仅支持 ${WP_STATUS_WHITELIST.join(' / ')}`);
  }
  const excerpt = String(options.excerpt ?? fm.excerpt ?? '');
  const date = String(options.date || fm.date || '');
  if (date && !RE_WP_DATE.test(date)) {
    throw new Error(`定时日期「${date}」格式不合法：需要 YYYY-MM-DDTHH:MM:SS（如 2026-11-06T09:00:00）`);
  }
  const slug = String(options.slug || fm.slug || '');
  // let：特色图兜底可能在下方把它从 0 改成「生图落库的附件 ID」（原 const 语义不变）
  let featuredMedia = Number(options.featuredMedia ?? 0) || 0;

  // 正文 → Gutenberg 块（先转再转存图：内联 data:image 由图床外链替换后仍是合法 src，二次渲染不破坏）
  let content = mdToBlockHtml(body);

  // 图片转存：仅在上传开关开启时处理；wpImageTarget=none 保持内联不转存，远程图一律记 skipped（不抓取）
  if (options.uploadImages === true) {
    const target = String(cfgRaw.wpImageTarget || 'none');
    // P13：media 目标的 sidecar 加载（跨发布复用已上传媒体，防 WP 媒体库按文件名去重失灵）；MinIO/none 不需要
    const sidecarDir = String(options.imageSidecarDir || settings.outputDir || '').trim();
    const mediaSidecar = target === 'media' && sidecarDir ? loadMediaSidecar(resolve(sidecarDir)) : null;
    let sidecarDirty = false;
    const remote = content.match(/src="https?:\/\/[^"]*"/g) || [];
    images.skipped = remote.length;
    if (remote.length) warnings.push(`检测到 ${remote.length} 张远程图片（http/https），已跳过转存（不抓取远程图，防 SSRF）`);
    if (target !== 'none') {
      content = await replaceAsync(content, /(src=")data:image\/([A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)(")/g,
        async (_m, prefix, sub, b64, suffix) => {
          const mime = `image/${sub}`;
          const ext = EXT_BY_MIME[mime];
          // 子类型白名单（安全审计 L5）：不在表内的 MIME 拒绝转存，保留内联形态并告警
          if (!ext) { images.failed++; warnings.push(`内联图 MIME 类型 ${mime} 不在支持列表，已跳过转存`); return _m; }
          // 张数上限（安全审计 M1）：超出后不再转存，避免外发请求放大
          if (images.uploaded + images.failed >= MAX_INLINE_IMAGES) {
            images.skipped++; warnings.push(`内联图超过单篇上限 ${MAX_INLINE_IMAGES} 张，后续图片不再转存`); return _m;
          }
          const filename = `inline-${images.uploaded + images.failed + 1}.${ext}`;
          try {
            let url = null;
            const buf = Buffer.from(b64, 'base64');
            // 单图体积上限（安全审计 M1）：putBuffer 自身不校验体积，入口在此钳制
            if (buf.length > MAX_INLINE_IMAGE_BYTES) throw new Error(`图片超过 ${MAX_INLINE_IMAGE_BYTES / 1048576}MB 上限`);
            if (target === 'minio') {
              if (typeof deps.minio?.putBuffer !== 'function') throw new Error('MinIO 客户端缺少 putBuffer 能力');
              const r = await deps.minio.putBuffer({ filename, contentType: mime, body: buf, conflictPolicy: cfgRaw.minioConflictPolicy });
              url = r?.url;
            } else if (target === 'media') {
              if (typeof deps.wp?.uploadMedia !== 'function') throw new Error('WP 客户端缺少 uploadMedia 能力');
              // P13：内容 hash 命中 sidecar → 复用已传媒体跳过上传（提前 return，不计入 uploaded）；
              // 未命中/hash 变化才 uploadMedia 并回写 sidecar
              const hash = createHash('sha256').update(buf).digest('hex');
              const cached = mediaSidecar?.get(hash);
              if (cached && cached.sourceUrl && cached.mediaId) {
                images.reused++;
                return prefix + String(cached.sourceUrl) + suffix;
              }
              const m = await deps.wp.uploadMedia({ filename, contentType: mime, data: buf });
              url = m?.sourceUrl;
              if (mediaSidecar && m?.id && url) {
                mediaSidecar.set(hash, { mediaId: m.id, sourceUrl: String(url), uploadedAt: new Date().toISOString() });
                sidecarDirty = true;
              }
            }
            if (!url) throw new Error('转存未返回外链');
            images.uploaded++;
            return prefix + url + suffix;
          } catch (e) {
            images.failed++;
            warnings.push(`第 ${images.uploaded + images.failed} 张内联图转存失败（保留内联形态）：${e?.message || e}`);
            return _m; // 原样保留 data: 形态，不丢内容
          }
        });
    }

    // ===== F-54：本地图片转存（发布助手链路可选；imageBaseDir 缺省时整个步骤不执行）=====
    // 与内联图并列、共用 images 计数与单篇 50 张联合上限；批量任务链路不走这里
    // （publish.mjs localizeImages 已具备同能力，沙箱为任务产物目录）。
    // target=minio 才上传；media/none 目标记 skipped + 告警（不再静默保留）。
    const imageBaseDir = options.imageBaseDir ? String(options.imageBaseDir) : '';
    if (imageBaseDir && target === 'minio' && typeof deps.minio?.uploadImage === 'function') {
      content = await replaceAsync(content, RE_LOCAL_IMG_SRC,
        async (m, head, url, tail) => {
          if (!isLocalImgSrc(url)) return m; // 绝对/协议相对/锚点/根相对：非本地文件映射，不动
          // 联合上限（内联 + 本地合计）：与内联图同口径，超出后保留原引用
          if (images.uploaded + images.failed >= MAX_INLINE_IMAGES) {
            images.skipped++;
            warnings.push(`图片超过单篇上限 ${MAX_INLINE_IMAGES} 张，后续本地图片不再转存`);
            return m;
          }
          let abs;
          try {
            abs = resolve(imageBaseDir, decodeURIComponent(url));
          } catch {
            images.failed++;
            warnings.push(`本地图片「${url}」路径含非法百分号编码，已保留原样`);
            return m;
          }
          // 第二道 containment（与 publish.mjs B-06② 逐字同口径：.. 逃逸 / 跨盘 / UNC 全拒）
          const rel = relative(imageBaseDir, abs);
          if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
            images.failed++;
            warnings.push(`本地图片「${url}」路径越出图片目录，已跳过`);
            return m;
          }
          if (localImgCache.has(abs)) return head + localImgCache.get(abs) + tail; // 篇内同文件去重
          try {
            const r = await deps.minio.uploadImage(abs);
            if (!r?.url) throw new Error('上传未返回外链');
            localImgCache.set(abs, r.url);
            images.uploaded++;
            return head + r.url + tail;
          } catch (e) {
            images.failed++;
            warnings.push(`本地图片「${url}」转存失败（保留原引用）：${e?.message || e}`);
            return m; // 原样保留，不丢内容（单图失败不击穿整篇，同内联图降级哲学）
          }
        });
    } else if (imageBaseDir && target !== 'minio') {
      const localCount = [...content.matchAll(RE_LOCAL_IMG_SRC)].filter(x => isLocalImgSrc(x[2])).length;
      if (localCount) {
        images.skipped += localCount;
        warnings.push(`检测到 ${localCount} 张本地图片，当前正文图片转存目标为 ${target}，已跳过（本地图片仅支持 MinIO 图床目标）`);
      }
    }

    // P13：sidecar 回写（仅本次确有新上传条目；写失败不阻断发布）
    if (mediaSidecar && sidecarDirty) saveMediaSidecar(resolve(sidecarDir), mediaSidecar);
  }

  // 分类/标签混排解析（options 与 front-matter 合并去重）
  const categories = await resolveTerms([...(options.categories || []), ...toStrList(fm.categories)], 'category', deps, warnings);
  const tags = await resolveTerms([...(options.tags || []), ...toStrList(fm.tags)], 'tag', deps, warnings);

  // ===== 去重决策 =====
  // dedupe 开关：显式传给 true/false 则覆盖；否则按配置 wpDedupeMode（off 不查重直接建文）。
  const mode = options.dedupe === true || options.dedupe === false
    ? (options.dedupe ? String(cfgRaw.wpDedupeMode || 'both') : 'off')
    : String(cfgRaw.wpDedupeMode || 'both');

  let matchedId = null;
  let matchedLink = '';
  if (mode !== 'off') {
    if (mode === 'slug' || mode === 'both') {
      const want = slug || deterministicSlug(title);
      if (typeof deps.wp.findBySlug === 'function') {
        const s = await deps.wp.findBySlug(want).catch(() => null);
        if (s) { matchedId = s.id; matchedLink = s.link || ''; }
      }
    }
    if (matchedId == null && (mode === 'title' || mode === 'both')) {
      if (typeof deps.wp.findByTitle === 'function') {
        const hits = await deps.wp.findByTitle(title).catch(() => []);
        const first = Array.isArray(hits) ? hits.find(h => h?.id !== undefined) : null;
        if (first) { matchedId = first.id; matchedLink = first.link || ''; }
      }
    }
  }

  const postPayload = {
    title,
    content,
    status,
    categories,
    tags,
    excerpt,
    ...(date ? { date } : {}),
    ...(featuredMedia > 0 ? { featuredMedia } : {}),
  };

  // 特色图兜底：总开关 wpAutoFeaturedImage 默认关（零回归）；只有「本条链路注入了生图器」才可能触发。
  // 更新路径先读远端现值——线上已有特色图就不覆盖（用户手工设的图优先于自动生成）。
  const autoFeatured = cfgRaw.wpAutoFeaturedImage === true && Boolean(deps.imageGen);
  if (autoFeatured && featuredMedia <= 0 && matchedId != null) {
    featuredMedia = await remoteFeaturedMedia(deps.wp, matchedId);
  }

  let post;
  let action;
  if (matchedId != null) {
    const r = await deps.wp.updatePost(matchedId, { ...postPayload, ...(slug ? { slug } : {}) });
    if (!r) throw new Error(`目标文章（id=${matchedId}）已被远端删除，无法更新`);
    post = { id: r.id, title, link: r.link || matchedLink, status: r.status, slug };
    action = 'updated';
  } else {
    const finalSlug = slug || deterministicSlug(title);
    const r = await deps.wp.createPost({ ...postPayload, slug: finalSlug });
    post = { id: r.id, title, link: r.link || '', status: r.status, slug: finalSlug };
    action = 'created';
  }

  // 生图当特色图放在建文/更新落定之后（必须拿到真实 postId 才能回填 featured_media）。
  // 失败只记 warning 不抛：与内联图转存的降级哲学一致——文章已经发出去了，少一张封面图不是失败。
  if (autoFeatured && featuredMedia <= 0) {
    const r = await ensureFeaturedImage({
      wp: deps.wp, imageGen: deps.imageGen, cfgRaw, postId: post.id, title, excerpt, existing: 0,
    });
    if (r.warning) warnings.push(r.warning);
    else featuredMedia = r.featuredMedia;
  }

  return { post, action, images, warnings, ...(featuredMedia > 0 ? { featuredMedia } : {}) };
}

// 读远端文章已有的特色图（featured_media）。读不到（无能力/网络异常/旧客户端）按 0 处理——
// 那意味着「按无特色图生成」，最坏情况是给一篇线上已有封面图的文章换一张生成的封面，
// 比「永远不生图」更符合本功能的预期（且只在用户显式开开关时发生）。
async function remoteFeaturedMedia(wp, postId) {
  if (typeof wp.getPostById !== 'function') return 0;
  try {
    const p = await wp.getPostById(postId);
    return Number(p?.featuredMedia ?? p?.featured_media) || 0;
  } catch { return 0; }
}

// 把发布链路异常统一转成中文（适合路由层 catch 后抛 AppError 供 app.mjs 映射）。
// explainWpError 的输出是 {title, detail, hint} 诊断三段，此处拼成一行安全文案，不含凭据/堆栈。
export function toChineseError(err) {
  const d = explainWpError(err);
  return d.hint ? `${d.title}：${d.hint}` : d.title;
}