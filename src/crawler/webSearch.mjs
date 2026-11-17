// 联网搜索可用的关联知识库 / 文档站点（用户核心需求）
// 多源串行：百度（国内优先）→ Bing → DuckDuckGo Lite → DuckDuckGo HTML。任一可用即返回，全失败才空。
// UA/超时每次请求现读 settings（F-35：管理台改 UA/超时 reload 后搜索链路立即生效）。
// A-25（读取上限统一）：四个搜索源的 `await r.text()` 无上限读取统一改走 readCapped（各源 2MB——
// 搜索结果页远小于此，故障/恶意大响应不再全量读入内存）；截断按降级处理（用已读部分继续解析）并 log.dim 留痕。
// A-26②：整体 deadline 定时器改 try/finally 清理——成功 return 不再残留 30s 定时器。
import * as cheerio from 'cheerio';
import { settings } from '../config/config.mjs';
import { log } from '../core/log.mjs';
import { timedFetch as httpTimedFetch, readCapped } from './httpInfra.mjs';

// 搜索结果页响应体上限：结果集中在响应头部，2MB 覆盖任何正常结果页（初值自选；截断降级用已读部分解析）
const SEARCH_MAX_BYTES = 2 * 1024 * 1024;

// 限量读响应体并按 UTF-8 解码（与原 r.text() 解码口径一致）；导出仅供单测（A-25 验收）。
// 截断不抛错：返回 { html, truncated }，调用方按降级处理（用已读部分解析）并留痕。
export async function readSearchHtml(res, { limit = SEARCH_MAX_BYTES } = {}) {
  const { buffer, truncated } = await readCapped(res, limit);
  if (truncated) log.dim(`搜索响应体超过 ${limit} 字节上限，已截断（按已读部分解析）`);
  return { html: buffer.toString('utf8'), truncated };
}

// 整体 deadline 信号（P2 修复）：四源串行且每源各自带 requestTimeout 超时，全网不可达时最坏要等
// 4×requestTimeout（默认 20s → 80s，cli/自愈链路表现为「搜索阶段卡死」）。duckDuckGo 设一个总时限，
// 经 AbortController 取消在途请求；到达前已完成的源结果仍可正常返回（正常站点单源亚秒级完成，不受影响）。
async function timedFetch(url, { headers, signal } = {}) {
  return httpTimedFetch(url, { method: 'GET', headers, ua: settings.userAgent, timeout: settings.requestTimeout, signal });
}

// 清洗 LLM 给的 URL：去反引号、去首尾空白、去前后多余字符
function cleanUrl(u) {
  if (!u) return '';
  let s = String(u).trim();
  s = s.replace(/^["'`]+|["'`]+$/g, '');        // 去首尾引号/反引号
  s = s.replace(/^[`>\s]+/, '');                 // 去前导 markdown 反引号/引用符
  s = s.trim();
  return s;
}

// ① DuckDuckGo Lite HTML（原主源）
async function ddgLite(query, limit, signal) {
  const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;
  const r = await timedFetch(url, { headers: {}, signal });
  if (!r.ok) throw new Error(`DDG lite HTTP ${r.status}`);
  const { html } = await readSearchHtml(r); // A-25：带上限读取
  return parseDdgLite(html, limit);
}
// 解码 uddg 参数（T16③：单条畸形百分号编码不再掀翻整个搜索源的解析——decodeURIComponent 包
// try/catch，失败保留原 href，交由后续 duckduckgo 域过滤自然跳过该条，不影响整页结果）
function decodeUddg(href) {
  try {
    return decodeURIComponent((href.match(/uddg=([^&]+)/) || [, ''])[1]);
  } catch {
    return href;
  }
}

// 导出仅供单测（T16③ 验收：畸形 uddg 保留原 href 跳过、正常条目不受影响）
export function parseDdgLite(html, limit) {
  const $ = cheerio.load(html);
  const out = [];
  $('a').each((_, a) => {
    const href = $(a).attr('href') || '';
    const text = $(a).text().trim();
    let abs = href;
    if (href.startsWith('//')) abs = 'https:' + href;
    if (href.startsWith('https://duckduckgo.com/l/?uddg=')) {
      abs = decodeUddg(href);
    }
    if (/^https?:\/\//i.test(abs) && !/duckduckgo\.com/i.test(abs) && text) {
      out.push({ title: text, url: abs });
    }
  });
  return dedupe(out, limit);
}

// ② DuckDuckGo HTML（备用端点，lite 不可达时）
async function ddgHtml(query, limit, signal) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const r = await timedFetch(url, { headers: {}, signal });
  if (!r.ok) throw new Error(`DDG html HTTP ${r.status}`);
  const { html } = await readSearchHtml(r); // A-25
  const $ = cheerio.load(html);
  const out = [];
  $('.result__a, a.result-link').each((_, a) => {
    const href = $(a).attr('href') || '';
    const text = $(a).text().trim();
    let abs = href;
    if (href.startsWith('//')) abs = 'https:' + href;
    if (/uddg=/.test(href)) abs = decodeUddg(href); // T16③：同款容错（畸形编码保留原 href 跳过）
    if (/^https?:\/\//i.test(abs) && !/duckduckgo\.com/i.test(abs) && text) {
      out.push({ title: text, url: abs });
    }
  });
  return dedupe(out, limit);
}

// ③ Bing HTML（最后兜底，国内通常可达）
async function bingHtml(query, limit, signal) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN`;
  const r = await timedFetch(url, { headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' }, signal });
  if (!r.ok) throw new Error(`Bing HTTP ${r.status}`);
  const { html } = await readSearchHtml(r); // A-25
  const $ = cheerio.load(html);
  const out = [];
  $('li.b_algo h2 a').each((_, a) => {
    const href = $(a).attr('href') || '';
    // Bing 把域名和标题拼一起（如 "runoob.comhttps://..."），按 https 切分取后半
    let text = $(a).text().trim();
    text = text.replace(/^([a-z0-9.\-]+\.(?:com|cn|org|net|io|dev|ai))(https?:\/\/.*)$/i, '$2');
    text = text.split(/\s+https?:\/\//)[0].trim();
    if (/^https?:\/\//i.test(href) && !/bing\.com|microsoft\.com/i.test(href) && text) {
      out.push({ title: text, url: href });
    }
  });
  return dedupe(out, limit);
}

// ④ 百度 HTML（国内最权威，国内场景下优先于 Bing）
async function baiduHtml(query, limit, signal) {
  const url = `https://www.baidu.com/s?wd=${encodeURIComponent(query)}&ie=utf-8`;
  const r = await timedFetch(url, { headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' }, signal });
  if (!r.ok) throw new Error(`Baidu HTTP ${r.status}`);
  const { html } = await readSearchHtml(r); // A-25
  const $ = cheerio.load(html);
  const out = [];
  // 百度结果链接是 baidu.com/link?url=xxx 跳转中转，保留原样让后续 head_probe 跟随重定向到真实地址
  $('.result h3 a, .c-container h3 a, .result-op h3 a').each((_, a) => {
    const href = $(a).attr('href') || '';
    const text = $(a).text().trim();
    if (!text) return;
    if (/^https?:\/\//i.test(href) && /baidu\.com\/link/i.test(href)) {
      out.push({ title: text, url: href, redirected: true });
    } else if (/^https?:\/\//i.test(href) && !/baidu\.com/i.test(href)) {
      out.push({ title: text, url: href });
    }
  });
  return dedupe(out, limit);
}

function dedupe(arr, limit) {
  const seen = new Set(); const out = [];
  for (const it of arr) { if (!seen.has(it.url)) { seen.add(it.url); out.push(it); } if (out.length >= limit) break; }
  return out;
}

// 主搜索：百度（国内权威）→ Bing → DDG Lite → DDG HTML，串行尝试，首个有结果即返回
export async function duckDuckGo(query, { limit = 8 } = {}) {
  const sources = [
    { name: '百度',            fn: (sig) => baiduHtml(query, limit, sig) },
    { name: 'Bing',            fn: (sig) => bingHtml(query, limit, sig) },
    { name: 'DuckDuckGo Lite', fn: (sig) => ddgLite(query, limit, sig) },
    { name: 'DuckDuckGo HTML', fn: (sig) => ddgHtml(query, limit, sig) },
  ];
  const errors = [];
  const budgetMs = Math.max(1000, Math.min(2 * (Number(settings.requestTimeout) || 20000), 30000));
  const deadline = Date.now() + budgetMs;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`搜索整体超时（>${budgetMs}ms）`)), budgetMs);
  if (typeof timer.unref === 'function') timer.unref();
  // A-26②：成功 return / 异常路径统一经 finally clearTimeout——原实现 clearTimeout 在循环之后，
  // 任一源成功 return 即跳过，30s 定时器残留（unref 不阻塞退出，但长驻进程内为无谓句柄）。
  try {
    for (const s of sources) {
      if (Date.now() >= deadline) { errors.push(`${s.name}: 整体超时未尝试`); continue; }
      try {
        const r = await s.fn(ctrl.signal);
        if (r.length) { log.dim(`  搜索源 ${s.name} 返回 ${r.length} 条`); return r; }
        errors.push(`${s.name}: 空结果`);
      } catch (e) {
        errors.push(`${s.name}: ${e.message}`);
      }
    }
    log.warn(`所有搜索源失败：${errors.join(' | ')}`);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

// 导出 cleanUrl 供 llmAgent 在 head_probe 前清洗参数
export { cleanUrl };
