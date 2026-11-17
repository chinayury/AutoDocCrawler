// 列表翻页模式识别（纯函数层，零网络零 DB）：URL ↔ 分页模板的双向换算。
// 职责边界：只回答「该 URL 是否翻页、第几页、第 N 页的 URL 是什么」，不做抓取与
// 列表发现决策（那留在 recon/extractor 层）。本文件是分页模板规范的唯一出处：
// matchPageUrl 的产出即 pageUrl 的合法输入，二者必须同步演化。
// 识别两类模式（N 为 ≥1 整数）：
//   查询串型  ?page=N / ?p=N / ?pg=N（多键并存按 page > p > pg 取首个可解析者）
//   路径型    路径以 /page/N/ 或 /page/N 结尾
// 模板约定（template，pageUrl 以此校验「是否本模块产出」）：
//   · 完整 http(s) URL；页码数字整体替换为 {n}，全串恰好一个占位；
//   · 查询串按参数名稳定排序（同口径 naming.normalizeDedupKey），同名页码键多次
//     出现（如 ?page=2&page=5）仅首个替换；hash 剥离；host/默认端口经 URL origin 规范化；
//   · userinfo 剥离复用 httpInfra.stripUrlCredentials（签名 (string)→string 相符，不重复实现）；
//   · 除页码数字外原文保留（/Page/2 → /Page/{n}/，不改写关键词大小写与尾斜杠）。
import { stripUrlCredentials } from './httpInfra.mjs';

const PAGE_KEYS = ['page', 'p', 'pg'];            // 页码参数键与优先级
const PAGE_VALUE_RE = /^\d+$/;                    // 页码值必须纯数字（'2x'/'2.5'/'-1' 不算）
const PATH_PAGE_TAIL_RE = /\/page\/(\d+)(\/?)$/i; // 路径型：以 /page/N[/] 结尾（大小写不敏感）
const TPL_SCHEME_RE = /^https?:\/\//i;            // 模板头：本模块只产 http(s) 模板
const TPL_PATH_TAIL_RE = /\/page\/\{n\}\/?$/i;    // 模板尾：路径型占位
const PATH_PAGE_WORD = '/page/';
const PLACEHOLDER = '{n}';

// 页码串 → 正整数；非纯数字/0/超出安全整数（20 位巨数等）一律视为非分页，返回 0
function parsePageNum(raw) {
  if (!PAGE_VALUE_RE.test(raw)) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : 0;
}

// 查询串规范化重排：按参数名稳定排序（Array#sort 稳定，同名键保持原相对序），
// 与 normalizeDedupKey 同口径。pageKey 非空时该键首次出现的值代换为 {n} 占位
//（searchParams.get() 取到的即首个，稳定排序后位置一致）。键值统一 encodeURIComponent 重编码。
function canonicalQuery(u, pageKey = null) {
  let used = false;
  const parts = [...u.searchParams.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => {
      const isPage = pageKey !== null && !used && k === pageKey;
      if (isPage) used = true;
      return `${encodeURIComponent(k)}=${isPage ? PLACEHOLDER : encodeURIComponent(v)}`;
    });
  return parts.length ? `?${parts.join('&')}` : '';
}

// matchPageUrl(url) → { kind: 'query'|'path', page, template } | null
// 识别失败/非法 URL/非 http(s)/非分页 → null。查询串型优先（页码键信号最明确），
// 未命中或页码值非法（如 ?page=0）再试路径型。
export function matchPageUrl(url) {
  const s = stripUrlCredentials(String(url ?? '')); // 页面提取的链接可远控：先剥 userinfo 再解析
  let u;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

  for (const key of PAGE_KEYS) {
    const v = u.searchParams.get(key);
    if (v === null) continue;
    const page = parsePageNum(v);
    if (page) return { kind: 'query', page, template: `${u.origin}${u.pathname}${canonicalQuery(u, key)}` };
  }
  const m = u.pathname.match(PATH_PAGE_TAIL_RE);
  if (m) {
    const page = parsePageNum(m[1]);
    if (page) {
      // 仅把数字换成 {n}：'/page/' 原文（含大小写）与尾斜杠保留；查询串仍做规范化重排
      const pageWord = u.pathname.slice(m.index, m.index + PATH_PAGE_WORD.length);
      const template = `${u.origin}${u.pathname.slice(0, m.index)}${pageWord}${PLACEHOLDER}${m[2] || ''}${canonicalQuery(u)}`;
      return { kind: 'path', page, template };
    }
  }
  return null;
}

// pageUrl(template, n) → 第 n 页 URL。n 非 ≥1 安全整数抛 RangeError；
// template 非本模块产出格式（占位数量/位置/参数名不符、含空白或 hash、非 http(s) 头）返回 null。
export function pageUrl(template, n) {
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RangeError(`pageUrl: 页码必须为 ≥1 的安全整数，收到 ${typeof n === 'symbol' ? 'symbol' : String(n)}`);
  }
  const s = String(template ?? '');
  if (!s || /\s/.test(s) || s.includes('#')) return null;  // 生产端不产出含空白/hash 的模板
  if ((s.match(/\{n\}/g) || []).length !== 1) return null; // 占位必须恰好一个
  const qi = s.indexOf('?');
  const head = qi >= 0 ? s.slice(0, qi) : s;
  if (!TPL_SCHEME_RE.test(head)) return null;
  const query = qi >= 0 ? s.slice(qi + 1) : '';
  if (query) {
    let pageKey = null;
    for (const entry of query.split('&')) {
      const eq = entry.indexOf('=');
      if (eq < 0) return null; // 生产端恒为 k=v 形态（空参数名 =v 允许：其键可能本就为空串）
      if (entry.slice(eq + 1) === PLACEHOLDER) {
        if (pageKey !== null) return null; // 双占位参数：防御
        pageKey = entry.slice(0, eq);
      }
    }
    // 占位在查询串上：参数名必须是本模块识别的页码键（原文比对——生产端页码键恒为未编码的 page/p/pg）
    if (pageKey !== null) return PAGE_KEYS.includes(pageKey) ? s.replace(PLACEHOLDER, String(n)) : null;
  }
  // 占位在路径上：/page/{n}[/] 结尾
  if (TPL_PATH_TAIL_RE.test(head)) return s.replace(PLACEHOLDER, String(n));
  return null;
}

// rel 串 → 分词数组（HTML 规范：rel 为空白分隔的 token 列表；大小写不敏感比较前先小写化）。
// 防御部分解析器把 rel 产出为数组：拼接其中字符串项的分词。
function relTokens(rel) {
  if (typeof rel === 'string') return rel.toLowerCase().split(/\s+/).filter(Boolean);
  if (Array.isArray(rel)) {
    return rel.flatMap(x => (typeof x === 'string' ? x.toLowerCase().split(/\s+/) : [])).filter(Boolean);
  }
  return [];
}

// findRelNext(links) → 第一条 rel 精确含 next 分词（大小写不敏感）链接的 href（去空白），无则 null。
// 精确分词：'next'/'Next'/'prev next' 命中；'nexts'/'next-page' 不命中。
// 防御非数组/畸形项（null/原始值/缺 rel/缺 href 一律跳过）；命中 next 但 href 缺失或去空白后为空
// 的项跳过继续向后找——调用方要的是「下一个可访问页」的链接，空 href 无用。
export function findRelNext(links) {
  if (!Array.isArray(links)) return null;
  for (const item of links) {
    if (!item || typeof item !== 'object') continue;
    if (!relTokens(item.rel).includes('next')) continue;
    if (typeof item.href !== 'string') continue;
    const href = item.href.trim();
    if (href) return href;
  }
  return null;
}

// sameTemplate(urlA, urlB) → 两 URL 是否同一翻页模板（matchPageUrl 的 template 相等）。
// 任一侧识别失败（非分页/非法 URL/非法输入）即 false。
export function sameTemplate(urlA, urlB) {
  const a = matchPageUrl(urlA);
  const b = matchPageUrl(urlB);
  return a !== null && b !== null && a.template === b.template;
}
