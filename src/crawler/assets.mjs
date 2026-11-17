// 图片资产处理（方法论 1.5 / 3.4）：二进制落盘非 base64，URL-hash 全局去重，支持 --no-images 文本优先
// F-07 收口（§13.1 通道不得绕过裸 fetch）：
//   ① 引擎路径经 convertPage 的 fetchImpl 注入位取图（ctx.http.image——限流/超时/重试统一收口）；
//   ② 缺省内建 fetch 自带 AbortController 超时 + assertPublicUrl 安全闸（F-02）+ content-type 守卫（HTML 错误页拒存）。
// P08（borrow:ownwords getImagesToUpload，T13）：src/srcset/data-orig-file 变体按 base key 归组，
//   组内按像素评分取最优只下载一张（无尺寸信息视为原图 MAX_SAFE_INTEGER 优先）——修复按 URL-hash
//   去重把 -150x150.jpg 与原图当两张图的问题；data: URI 内联图本地化（base64 解码 ≤2MB 落盘）。
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { settings } from '../config/config.mjs';
import { log } from '../core/log.mjs';
import { assertPublicUrl, timedFetch, readCapped, MAX_BINARY_BYTES } from './httpInfra.mjs';

const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico)/i;
// T13⑤：data: URI 内联图解码上限（防超大内联体把章节 .md / WP 发布 / MinIO 归档同步撑爆）
export const MAX_DATA_URI_BYTES = 2 * 1024 * 1024;

// 全局去重映射 Map<absUrl, relPath>（同一张图被多页引用可省 30%~60%，方法论 3.4.②）
export function newDedupeMap() {
  return new Map();
}

// ===== P08/T13③：变体归组（纯函数，导出仅供单测与 converter 复用）=====

// base key：剥 -WxH.ext 与 -scaled 后缀、去 query（pathname 基准；hostname 参与防跨源路径碰撞）。
// photo-150x150.jpg / photo-scaled.jpg / photo.jpg → 同组；URL 非法时原样返回（退化为按 URL 去重）。
export function imageBaseKey(url) {
  try {
    const u = new URL(String(url ?? ''));
    return `${u.hostname}${u.pathname.replace(/-(?:\d+x\d+|scaled)(\.\w+)$/i, '$1')}`;
  } catch { return String(url ?? ''); }
}

// 像素评分：URL 携带 -WxH 尺寸 → W×H；无尺寸信息视为原图给 MAX_SAFE_INTEGER（原图优先）。
export function imagePixelScore(url) {
  try {
    const m = new URL(String(url ?? '')).pathname.match(/-(\d+)x(\d+)\.\w+$/i);
    if (m) return Number(m[1]) * Number(m[2]);
  } catch { /* 非法 URL：按原图优先 */ }
  return Number.MAX_SAFE_INTEGER;
}

// P08/P09：srcset 解析（"url 300w" / "url 2x" 逗号分隔）→ [{url, w}]。w 口径：w 描述符取像素宽，
// x 密度描述符按 1000×密度折算（同图内相对比较，混排时密度图视作高分候选）；无描述符默认 1；
// 畸形条目跳过不抛错。导出仅供单测。
export function parseSrcset(srcset) {
  const out = [];
  for (const part of String(srcset ?? '').split(',')) {
    const seg = part.trim();
    if (!seg) continue;
    const m = /^(\S+)(?:\s+(\d+(?:\.\d+)?)([wx]))?$/i.exec(seg);
    if (!m) continue;
    let w = 1;
    if (m[2]) w = m[3].toLowerCase() === 'x' ? Math.round(Number(m[2]) * 1000) : Number(m[2]);
    out.push({ url: m[1], w: Number.isFinite(w) ? w : 1 });
  }
  return out;
}

// 组状态（跨页复用）：dedupeMap -> Map<baseKey, {rel, score}>。同一 dedupeMap（run/栏目级）内，
// 后续页面命中同组且评分不劣于已下载产物时直接复用 rel，不再发起下载。
const variantGroups = new WeakMap();
function variantGroupsOf(dedupeMap) {
  if (!dedupeMap || typeof dedupeMap.set !== 'function') return null;
  let g = variantGroups.get(dedupeMap);
  if (!g) { g = new Map(); variantGroups.set(dedupeMap, g); }
  return g;
}

// ===== T13④：magic-bytes 嗅探（导出仅供单测）=====
// content-type 守卫的兜底：引擎注入取图器（ctx.http.image）当前不透出响应头，200+application/json
// 的 API 错误体/防盗链提示文本必须靠字节签名拦在写盘之外（PNG/JPEG/GIF/WebP/AVIF/BMP/ICO/SVG）。
export function sniffImageKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp' && /^avi[fs]/i.test(buf.subarray(8, 12).toString('latin1'))) return 'avif';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) return 'ico';
  const head = buf.subarray(0, 256).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg';
  return null;
}

// ===== T13⑤：data: URI 内联图本地化 =====
const DATA_URI_RE = /^data:image\/[\w.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i;
async function downloadDataImage(src, { assetsAbsDir, assetsRel, dedupeMap }) {
  const m = DATA_URI_RE.exec(String(src ?? ''));
  if (!m) { log.dim('  data: URI 非图片或非 base64 编码，跳过本地化'); return null; }
  const key = `data:sha1:${createHash('sha1').update(String(src)).digest('hex').slice(0, 16)}`;
  if (dedupeMap.has(key)) return dedupeMap.get(key);
  let buf;
  try { buf = Buffer.from(m[1], 'base64'); } catch (e) { log.dim(`  data: URI base64 解码失败：${e.message}`); return null; }
  if (!buf.length) return null;
  if (buf.length > MAX_DATA_URI_BYTES) { log.dim(`  data: URI 解码后 ${buf.length} 字节超过 ${MAX_DATA_URI_BYTES} 上限，跳过本地化`); return null; }
  const kind = sniffImageKind(buf);
  if (!kind) { log.dim('  data: URI 内容未命中图片 magic-bytes，跳过本地化'); return null; }
  const hash = createHash('sha1').update(buf).digest('hex').slice(0, 16); // 内容寻址命名：同内容同文件名
  const rel = `./${assetsRel}/${hash}.${kind}`;
  try {
    await mkdir(assetsAbsDir, { recursive: true });
    await writeFile(join(assetsAbsDir, `${hash}.${kind}`), buf);
  } catch (e) { log.dim(`  data: URI 落盘失败：${e.message}`); return null; }
  dedupeMap.set(key, rel);
  return rel;
}

// content-type 守卫（F-07 落实拒存）：有 ct 且非图片族（image/*、svg/xml、二进制兜底）→ 拒绝落盘
function isNonImageContentType(ct) {
  if (!ct) return false; // 无 ct 不凭头判定，交给内容嗅探
  return !/image\//i.test(ct) && !/svg|xml|octet-stream|binary/i.test(ct);
}

// 内容嗅探兜底：HTML 文档（错误页/登录页）无论头部声明一律拒绝存成图片文件
function looksLikeHtmlDocument(buf) {
  const head = buf.subarray(0, 256).toString('latin1').trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

// ua 不再作为入参：timedFetch 内部现读 settings.userAgent（F-35：管理台改 UA 后立即生效），
// 传进来反而会固化成调用时快照，与「改配置即生效」的契约相反
export async function downloadImage(src, { assetsAbsDir, assetsRel = 'assets', dedupeMap = newDedupeMap(), baseUrl, noImages = false, cookieHeader = '', referer = '', timeout = settings.requestTimeout, fetchImpl } = {}) {
  if (noImages) return null;
  // T13⑤：data: URI 内联图（校验 data:image/* 前缀 + 2MB 上限，base64 解码按内容 hash 命名落 assets）
  if (/^data:/i.test(src)) return downloadDataImage(src, { assetsAbsDir, assetsRel, dedupeMap });
  let abs = src;
  try { abs = new URL(src, baseUrl).href; } catch { /* 非法 src 直接跳过 */ return null; }
  if (!/^https?:/i.test(abs)) return null;
  if (dedupeMap.has(abs)) return dedupeMap.get(abs);
  // P08/T13③：base key 归组复用——组内已有评分不劣于本候选的产物时直接返回其 rel（只下载一张；
  // -150x150.jpg 与原图不再各落一份）。当前候选更优（如先遇缩略图后遇原图）则照常下载并回写组状态。
  const baseKey = imageBaseKey(abs);
  const pxScore = imagePixelScore(abs);
  const groups = variantGroupsOf(dedupeMap);
  const groupHit = groups?.get(baseKey);
  if (groupHit && pxScore <= groupHit.score) return groupHit.rel;

  // F-02：SSRF 安全闸——命中内网/元数据段的图片地址不取也不写入产物（返回 null 丢弃该图引用，
  // 避免把策略拒绝的地址转成文档里的远程引用）；安全闸语义等同转换失败，不计入图片改写
  try {
    await assertPublicUrl(abs);
  } catch (e) {
    log.warn(`  图片地址被安全策略拒绝 ${abs}：${e.message}`);
    return null;
  }

  const ext = (abs.match(IMG_EXT_RE) || [, 'png'])[1].toLowerCase().replace('jpeg', 'jpg');
  const hash = createHash('sha1').update(abs).digest('hex').slice(0, 16);
  const name = `${hash}.${ext}`;
  const rel = `./${assetsRel}/${name}`;

  try {
    let buf;
    let ct = '';
    if (typeof fetchImpl === 'function') {
      // 注入的取图器（pipeline ctx.http.image：限流/超时/重试收口）——兼容 {buffer,status} 与 Response 两种返回形态
      const r = await fetchImpl(abs, { cookieHeader, referer });
      buf = Buffer.from(r?.buffer ?? (r?.arrayBuffer ? await r.arrayBuffer() : ''));
      ct = r?.headers?.get ? (r.headers.get('content-type') || '') : (r?.contentType || '');
    } else {
      // P1 修复（2026-10-15 收口三轮）：原实现用原生 fetch(redirect:'follow')，重定向目标不过
      // SSRF 闸——攻击者可控的图片/归档链接 302 到 169.254.169.254/10.x/::1 即可让响应体落盘进
      // assets 并随产物 tar 包经 24h 直链外带云元数据凭据。改走 timedFetch：manual 逐跳跟随 +
      // 每跳 assertPublicUrl 复检 + 跨 origin 剥离凭据 + 统一 deadline。
      let r;
      try {
        r = await timedFetch(abs, {
          method: 'GET', redirect: 'follow', timeout, accept: 'image/*,*/*',
          headers: { ...(cookieHeader ? { Cookie: cookieHeader } : {}), ...(referer ? { Referer: referer } : {}) },
        });
      } catch (e) {
        if (e?.timeout) throw new Error(`图片下载超时（>${timeout}ms）`);
        throw e;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      ct = r.headers.get('content-type') || '';
      // 响应体上限：图片炸弹/故障大响应不打满内存（注入路径的上限在 pipeline fetchWithDeadline 同一常量）
      const { buffer: imgBuf, truncated } = await readCapped(r, MAX_BINARY_BYTES);
      if (truncated) throw new Error(`响应体超过 ${MAX_BINARY_BYTES} 字节上限`);
      buf = imgBuf;
    }
    if (buf.length === 0) throw new Error('empty body');
    if (isNonImageContentType(ct)) throw new Error(`非图片响应（content-type=${ct}）`); // F-07：守卫落实（原空实现）
    if (looksLikeHtmlDocument(buf)) throw new Error('响应体为 HTML 文档（错误页/登录页），拒绝存为图片');
    // T13④：magic-bytes 嗅探兜底——JSON/文本错误体（引擎路径无响应头可判）不得写盘为 .png/.jpg
    if (!sniffImageKind(buf)) throw new Error('响应体未命中图片 magic-bytes（JSON/文本错误体或未知二进制），拒绝存为图片');
    await mkdir(assetsAbsDir, { recursive: true });
    await writeFile(join(assetsAbsDir, name), buf);
    dedupeMap.set(abs, rel);
    if (groups) groups.set(baseKey, { rel, score: pxScore }); // 回写组状态：后续页面/变体免重下
    return rel;
  } catch (e) {
    log.dim(`  图片跳过 ${abs} (${e.message})`);
    // 失败一律返回 null：原来把远程 URL 写回 dedupeMap 并返回，看似「保留远程引用」，
    // 但该 URL 恰恰是刚下载失败的地址（404/非图片/被安全策略拒），下游 markdown 会引用一个不可达链接，
    // 且 dedupeMap 的「值=本地相对路径」语义被污染成「值=远程 URL」两种含义并存。返回 null 让调用方
    // 跳过改写（该 img 保持 HTML 原样输出），同时不在去重表里留下永不成功的负缓存（下次重跑可重试）。
    return null;
  }
}
