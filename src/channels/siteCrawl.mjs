// 通道④ 站点抓取（方法论 B 通道：在线 HTML 文档站 → 渲染 → 抽取 → 转换 → 图片本地化）
// StageAdapter 阶段化（§4.5/§4.6，抓取粒度到页）：
//   plan（目录抽取+栏目首章补齐+seenUrls 过滤+empty_toc/no_chapters 信号，允许网络 I/O 且必须经 ctx.http）
//   → storeToc（00_栏目目录.md 唯一写入方）→ prepare（exists/URL 账本/forceUrls 三层幂等）
//   → download（逐页 ctx.http，needsBrowser 走渲染路径→浏览器池）→ convert（解析+strip+转换+图片本地化）
//   → store（写 .md，自计 files/bytes）→ record（URL 账本 append-only 追加）→ finalize（阈值异常+台账）。
// 计数契约：跳过/失败计数由驱动唯一负责（pipeline bumpStats，阶段实现失败必须 throw）；chapters=chapTotal 冻结。
import { join } from 'node:path';
import { stat, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import { log } from '../core/log.mjs';
import { newManifest, bump, addFailure } from '../core/manifest.mjs';
import { newDedupeMap } from '../crawler/assets.mjs';
import { convertPage } from '../crawler/converter.mjs';
import { extractToc } from '../crawler/tocExtractor.mjs';
import { extractPageMeta } from '../crawler/metadata.mjs';
import { settings } from '../config/config.mjs';

// P50：原生 MD 内容协商（opt-in，默认关）。章节请求 Accept 头带 text/markdown——站点（WP.org /
// 自建 WP 装协商插件 / Cloudflare、Framer 等边缘实现）命中原生 MD 则跳过 HTML→MD 转换直采；
// 未命中回退现有 HTML 管线（默认路径零漂移）。单请求协商无额外探测；渲染分支 Accept 不可控，不协商。
const NM_ACCEPT = 'text/markdown, text/html;q=0.9, */*;q=0.8';
function nativeMdEnabled(ctx) {
  const p = ctx?.params?.nativeMarkdown;
  if (p === true) return true;
  if (p === false) return false;
  return settings.nativeMarkdown === true;
}
// MD 结构特征：标题/列表/表格/围栏/元数据头任一命中，或体量 ≥64 字符（防「声称 MD 实为空壳」的坏实现）
function looksNativeMd(body) {
  if (typeof body !== 'string' || body.trim().length < 64) return false;
  return /^\s*(#{1,6}\s|\*\s|-\s|\d+\.\s|\||```|Title:\s)/m.test(body);
}
import { parseSitemapXml } from '../crawler/sitemap.mjs';
import { matchPageUrl, pageUrl, findRelNext, sameTemplate } from '../crawler/pagination.mjs';
import { stripUrlCredentials } from '../crawler/httpInfra.mjs';
import { getRobotsInfo } from '../crawler/robotsGate.mjs';
import {
  writeTocDoc, writeChapter, exists, saveDownloadedUrl, saveDownloadedMeta, loadDownloadedMeta, chapterFileName,
  runStageAdapter, stOf, statsAccessor, ledgerOf, forcePass, siteNameFromSd, cliEmit,
} from './base.mjs';

// ===== [plan·additive] sitemap 发现导入（sitemap.mjs parseSitemapXml 契约消费）=====
// 触发：① 目录抽取为空（empty_toc 场景）→ 自动尝试 robots.txt 的 Sitemap: 行与常见 /sitemap.xml、
// /sitemap_index.xml（getRobotsInfo 复用本次 run 的 robots 缓存；robotsMode=off 时 robots.txt 完全不请求，
// 仅回退常见路径）；② 任务参数 sitemapUrl 显式给出 → 直接导入（与自动发现叠加，seenUrls 去重）。
// 预算：各链 ≤3 次 sitemap 抓取（自动候选与显式链各计 3，children 下钻同预算）；≤500 URL；
// sitemapindex 的 children 最多下钻一层（children 的 children 不跟进）。同 host URL 才导入，
// unit.params 标记 fromSitemap=true——只导入不跟随（通道本就不从章节页跟随链接，导入即待爬目标）。
const SITEMAP_MAX_URLS = 500;
const SITEMAP_FETCH_BUDGET = 3;

function sameHostUrl(u, host) {
  try { return new URL(u).hostname.toLowerCase() === host; } catch { return false; }
}

// sitemap URL → 章节名：取路径末段去扩展名（解码失败原样回退 URL，绝不抛错）
function sitemapChapterName(u) {
  try {
    const seg = new URL(u).pathname.split('/').filter(Boolean).pop() || '';
    const name = decodeURIComponent(seg).replace(/\.[a-z0-9]+$/i, '').trim();
    return name || u;
  } catch { return String(u); }
}

// ===== [prepare·R2-6] sitemap lastmod 增量失效判定（borrow:R2-6，crawl4ai AsyncUrlSeeder 思路移植；纯函数）=====
// 输入 sitemap <lastmod> 与本地侧车账本 fetchedAt（ISO 字符串，均可带时区或仅日期）。返回：
//   true  —— lastmod 晚于本地抓取时间 → 源端自述已变更，应重抓；
//   false —— lastmod 不晚于本地抓取时间 → 源端自述未变更，可跳过；
//   null  —— 任一侧无法解析为时间（缺失/非法）→ 不可判定，调用方回落既有行为。
// 定位：sitemap lastmod 是站点自述（可能缺报），只在「侧车无 etag/lastModified 条件头」时兜底；
// 有条件头时仍以源端 304 条件 GET 为准（A-17④ 语义不变，304 优先于 lastmod）。
export function sitemapLastmodChanged(lastmod, fetchedAt) {
  const lm = Date.parse(String(lastmod ?? ''));
  const fa = Date.parse(String(fetchedAt ?? ''));
  if (!Number.isFinite(lm) || !Number.isFinite(fa)) return null;
  return lm > fa;
}

// ===== P18（borrow:siteone-crawler sitemap_exporter，T14②）：lastmod 合理性三段校验（纯函数）=====
// lastmod 是站点自述，bogus 值会经 sitemapLastmodChanged 直接造成错误跳过/重抓——在消费入口过滤：
//   ① 早于 1995-01-01（epoch/占位戳）→ null；
//   ② 与抓取时间差 <60s（动态页 now 戳——只说明「响应生成了」，不说明「内容变更了」）→ null；
//   ③ 超未来 86400s 容差（时钟漂移容忍）→ null。
// null → 调用方回落既有行为（不按 lastmod 判跳过/重抓）。导出仅供单测。
export const LASTMOD_MIN_MS = Date.parse('1995-01-01T00:00:00Z'); // epoch 等占位值下界
export const LASTMOD_NOW_TOLERANCE_MS = 60 * 1000;
export const LASTMOD_FUTURE_TOLERANCE_MS = 86400 * 1000;
export function plausibleLastmod(lastmod, { now = Date.now() } = {}) {
  const lm = Date.parse(String(lastmod ?? ''));
  if (!Number.isFinite(lm)) return null;
  if (lm < LASTMOD_MIN_MS) return null;                       // ① epoch/占位戳
  if (Math.abs(now - lm) < LASTMOD_NOW_TOLERANCE_MS) return null; // ② 抓取同分钟的 now 戳
  if (lm - now > LASTMOD_FUTURE_TOLERANCE_MS) return null;    // ③ 超未来容差
  return String(lastmod);
}

// 抓一个 sitemap 文本（经 ctx.http：限流/超时/robots 门统一收口；>=400 抛 HttpError 由调用方跳过）
async function fetchSitemapText(http, target) {
  const page = await http.get(target);
  return page.html || '';
}

// 导出仅供单测（R2-6 验收：lastmod 透传/去重/预算断言；生产路径经 plan 调用）
export async function importFromSitemap({ http, params, baseUrl, seenUrls, extractionEmpty }) {
  // R2-6：lastmods 记录每条 URL 的 sitemap lastmod（缺失不记录）——plan 映射进 chapter/unit.lastmod，
  // 供 prepare 在 revalidate=true 且侧车无 etag/lastModified 条件头时做增量失效判定
  const out = { urls: [], lastmods: new Map(), source: '' };
  const explicit = String(params?.sitemapUrl || '').trim();
  if (!extractionEmpty && !explicit) return out; // 默认路径零开销：无触发条件直接返回
  let host = '', origin = '';
  try {
    const u = new URL(baseUrl);
    host = u.hostname.toLowerCase();
    origin = u.origin;
  } catch { return out; }
  if (!host) return out;

  const visited = new Set();   // 已抓取/已入队的 sitemap 文件 URL
  const collected = new Set(); // 已导入的页面 URL
  const collect = (entries) => {
    for (const { loc, lastmod } of entries) {
      if (out.urls.length >= SITEMAP_MAX_URLS) return;
      if (!loc || collected.has(loc) || seenUrls.has(loc) || !sameHostUrl(loc, host)) continue;
      collected.add(loc);
      seenUrls.add(loc);
      out.urls.push(loc);
      if (lastmod) out.lastmods.set(loc, String(lastmod)); // R2-6：仅记录真实出现的 lastmod
    }
  };

  // 抓取一条 sitemap 链：root → （isIndex 时）children 一层下钻；预算 box.left 共享计数
  const harvest = async (rootUrl, box) => {
    if (box.left <= 0) return;
    box.left--;
    let text = '';
    try { text = await fetchSitemapText(http, rootUrl); } catch { return; } // 403/404/robots 拦截/网络错误：该链放弃
    let parsed;
    try { parsed = parseSitemapXml(text, { maxUrls: SITEMAP_MAX_URLS, base: rootUrl }); } catch { return; }
    collect(parsed.urls.map(u => ({ loc: u.loc, lastmod: u.lastmod })));
    if (!out.source && collected.size) out.source = rootUrl;
    if (out.urls.length >= SITEMAP_MAX_URLS) return;
    if (!parsed.isIndex || !Array.isArray(parsed.children) || !parsed.children.length) return;
    let rootHost = host;
    try { rootHost = new URL(rootUrl).hostname.toLowerCase() || host; } catch { /* 回退目标 host */ }
    for (const child of parsed.children) { // children 最多下钻一层：本层抓完即止，孙层不跟进
      if (out.urls.length >= SITEMAP_MAX_URLS || box.left <= 0) return;
      let ch = '';
      try { ch = new URL(child, rootUrl).href; } catch { continue; }
      if (!ch || visited.has(ch) || !sameHostUrl(ch, rootHost)) continue; // 子 sitemap 限同 host（防跨站抓取放大）
      visited.add(ch);
      box.left--;
      let ctext = '';
      try { ctext = await fetchSitemapText(http, ch); } catch { continue; }
      let cparsed;
      try { cparsed = parseSitemapXml(ctext, { maxUrls: SITEMAP_MAX_URLS - out.urls.length, base: ch }); } catch { continue; }
      collect(cparsed.urls.map(u => ({ loc: u.loc, lastmod: u.lastmod })));
      if (!out.source && collected.size) out.source = ch;
    }
  };

  if (explicit) {
    visited.add(explicit);
    await harvest(explicit, { left: SITEMAP_FETCH_BUDGET }); // 显式链独立预算（root + 下钻 ≤3 次抓取）
  }
  if (extractionEmpty) {
    const candidates = [];
    try {
      const robotsInfo = await getRobotsInfo(origin); // off（无作用域）→ skipped：robots.txt 不请求
      for (const s of (robotsInfo.sitemaps || [])) candidates.push(s);
    } catch { /* robots 不可得：回退常见路径 */ }
    candidates.push(`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`);
    const box = { left: SITEMAP_FETCH_BUDGET }; // 自动候选共享 ≤3 次抓取预算
    for (const c of candidates) {
      if (out.urls.length >= SITEMAP_MAX_URLS || box.left <= 0) break;
      let cu = '';
      try { cu = new URL(c, origin).href; } catch { continue; }
      if (!cu || visited.has(cu) || !sameHostUrl(cu, host)) continue;
      visited.add(cu);
      await harvest(cu, box);
    }
  }
  return out;
}

// ===== [plan·additive] 列表页分页模板展开（pagination.mjs 契约消费）=====
// 识别：抽取链接（栏目地址+章节地址）经 matchPageUrl 得翻页模板（?page/?p/?pg 查询串型与 /page/N 路径型），
// sameTemplate 判同模板。展开：对识别出的每个模板自动抓取未抓取的下一页——rel=next 优先（findRelNext
// 精确分词，含 <a rel> 与 <link rel>），否则 pageUrl(template, 已见最大页+1)；展开页仅作发现源收割新章节
// 链接（分页页自身不作为章节导入），新章节追加到模板归属栏目并与 integrity [4] 分页检查同语义
// （章节进 00_栏目目录.md 声明 + 逐页落账本，声明数=账本数自洽）。
// 预算：budget=任务参数 paginationBudget（默认 100，0=关闭），跨模板共享一个全局计数器防无限展开；
// 抓取经 ctx.http（限流/超时/robots 门统一收口）；单页失败/已见/无新链接即止损。
// rel 串提取（findRelNext 入参形状 {href, rel}）：取 <a[rel]> 与 <link[rel]>，相对地址按当前页解析为绝对。
function findRelNextInHtml(html, baseUrl) {
  if (!html || typeof html !== 'string') return null;
  try {
    const $ = cheerio.load(html);
    const items = [];
    $('a[rel], link[rel]').each((_, el) => {
      items.push({ href: $(el).attr('href') || '', rel: $(el).attr('rel') || '' });
    });
    const href = findRelNext(items);
    if (!href) return null;
    const abs = new URL(href, baseUrl).href;
    return /^https?:/i.test(abs) ? stripUrlCredentials(abs) : null;
  } catch { return null; }
}

async function expandPagination({ toc, indexHtml, baseUrl, http, budget, seenUrls }) {
  const out = { pages: 0, added: 0 };
  if (!(budget > 0)) return out;
  // 1) 模板识别：template -> { sample, sectionIdx }（sample=产出该模板的原始 URL，供 sameTemplate 判同；
  //    归属首个出现该模板的栏目）
  const templates = new Map();
  toc.sections.forEach((s, si) => {
    const urls = [s.url, ...(Array.isArray(s.chapters) ? s.chapters : []).map(c => c.url)].filter(Boolean);
    for (const u of urls) {
      const m = matchPageUrl(u);
      if (!m) continue;
      if (!templates.has(m.template)) templates.set(m.template, { sample: u, sectionIdx: si });
    }
  });
  if (!templates.size) return out;

  const relFromIndex = findRelNextInHtml(indexHtml, baseUrl); // 首页 rel=next（各模板共用，解析一次）
  const fetchedPages = new Set(); // 展开已抓取的分页页（防重复抓取/循环）。注意不用 seenUrls 判重：
  // 已作为链接规划的分页页（如 ?page=2 同时是栏目地址/章节）虽在 seenUrls，其内容链接尚未收割，仍须展开
  const fetchPage = async (u) => {
    try { const page = await http.get(u); return page.html || ''; } catch { return ''; } // 失败=止损信号
  };

  for (const [template, info] of templates) {
    if (out.pages >= budget) break;
    // 种子：首页 rel=next 优先（同模板且未抓过）；否则模板第 2 页——首页即列表第 1 页，
    // 其链接已在 TOC 中，而「已作为链接出现」的分页页（如 ?page=2）自身的内容链接尚未收割，须从第 2 页起推进
    let next = null;
    if (relFromIndex && relFromIndex !== baseUrl && !fetchedPages.has(relFromIndex) && sameTemplate(relFromIndex, info.sample)) next = relFromIndex;
    if (!next) { try { next = pageUrl(template, 2); } catch { next = null; } }
    while (next && out.pages < budget) {
      if (fetchedPages.has(next)) break; // 展开期已抓过（rel 回指/模板回环）：止损
      fetchedPages.add(next);
      const html = await fetchPage(next);
      out.pages++;                    // 全局计数（跨模板共享）：预算唯一消耗点
      if (!html) break;               // 抓取失败（403/404/robots 拦截/网络）：该模板止损
      let addedHere = 0;
      try {
        const sub = extractToc({ html, url: next, rules: {} });
        const sec = toc.sections[info.sectionIdx];
        for (const ss of sub.sections) {
          // 扁平列表页（numDepth/combDepth 归零）链接会落在栏目级 ss.url 而非 chapters——两处都要收割，
          // 否则最典型的分页列表（如 MySQL 式扁平表）会静默零产出
          const candidates = [{ name: ss.name, url: ss.url }, ...(Array.isArray(ss.chapters) ? ss.chapters : [])];
          for (const c of candidates) {
            if (!c.url || seenUrls.has(c.url) || matchPageUrl(c.url)) continue; // 分页链接不作为章节导入；已规划 URL 不重复导入
            if (!sec) break;
            seenUrls.add(c.url);
            sec.chapters.push({ name: c.name, url: c.url, depth: c.depth || 1 });
            out.added++; addedHere++;
          }
        }
      } catch { /* 子页解析失败：本页收割作废，推进判定照常 */ }
      // 下一页候选：本页 rel=next 优先（同模板、未抓过；即便本页无新链接也跟进——rel 是站点自证的链路）；
      // 无 rel 时按模板 page+1 递增，但本页无新链接即止损（防纯递增空转烧尽预算）
      const rel = findRelNextInHtml(html, next);
      if (rel && !fetchedPages.has(rel) && sameTemplate(rel, info.sample)) { next = rel; continue; }
      if (addedHere === 0) break;
      const m = matchPageUrl(next);
      try { next = m ? pageUrl(template, m.page + 1) : null; } catch { next = null; }
    }
  }
  return out;
}

// ===== [plan·additive] feed 发现导入（borrow:A5，A-19）：与 importFromSitemap 同层，seenUrls 去重共用 =====
// 候选发现：解析 plan 已持有的 indexPage.html——link[rel=alternate][type∈FEED_TYPES] 与 a[href] 命中
// URL 形态（/feed$、?feed=rss2、feeds/posts/default）；候选 ≤2 条，BLACKLIST 排除 comments/wp-json。
// 二跳：按独立 ≤2 抓取预算经 ctx.http 拉 feed 文本，单趟 indexOf 扫描提 <item><link>/<entry><link href>
//（sitemap.mjs 扫描风格），并入「Feed 导入」栏目（fromFeed 标记，与 fromSitemap 同款：只导入不跟随）。
const FEED_TYPES_RE = /(atom|rss|feed)\+xml|^xml$/i;
const FEED_URL_RE = /\/feed$|\?feed=rss2|feeds\/posts\/default/i;
const FEED_BLACKLIST_RE = /comments|\/wp-json\//i;
const FEED_MAX_CANDIDATES = 2;
const FEED_FETCH_BUDGET = 2;

// feed 文本 → <item><link> / <entry><link href> 清单（单趟 indexOf 定界，坏文返回空数组不抛错；导出仅供单测）
export function extractFeedLinks(text) {
  const out = [];
  try {
    if (!text || typeof text !== 'string') return out;
    let i = 0;
    for (;;) {
      const itemOpen = text.indexOf('<item', i);
      const entryOpen = text.indexOf('<entry', i);
      let open = -1, tag = '';
      if (itemOpen >= 0 && (entryOpen < 0 || itemOpen < entryOpen)) { open = itemOpen; tag = 'item'; }
      else if (entryOpen >= 0) { open = entryOpen; tag = 'entry'; }
      else break;
      const close = text.indexOf(`</${tag}>`, open);
      if (close < 0) break;
      const block = text.slice(open, close);
      i = close + tag.length + 3;
      const linkM = tag === 'entry'
        ? /<link[^>]*href\s*=\s*["']([^"']+)["'][^>]*\/?>/i.exec(block)
        : /<link[^>]*>\s*(?:<!\[CDATA\[)?([^\]<]+?)(?:\]\])?\s*<\/link>/i.exec(block);
      if (linkM && linkM[1]) {
        const u = linkM[1].trim();
        if (/^https?:\/\//i.test(u)) out.push(u);
      }
      if (out.length >= SITEMAP_MAX_URLS) break;
    }
  } catch { /* 坏 feed：返回已收集部分 */ }
  return out;
}

// 导出仅供单测（A-19 验收：feed 候选识别/去重/黑名单断言）
export async function importFromFeeds({ http, indexHtml, baseUrl, seenUrls }) {
  const out = { urls: [], source: '' };
  if (!indexHtml || typeof indexHtml !== 'string') return out;
  let host = '', origin = '';
  try { const u = new URL(baseUrl); host = u.hostname.toLowerCase(); origin = u.origin; } catch { return out; }
  if (!host) return out;
  const candidates = [];
  const seen = new Set();
  const push = (href, base) => {
    if (!href || candidates.length >= FEED_MAX_CANDIDATES) return;
    let abs = '';
    try { abs = new URL(href, base).href; } catch { return; }
    if (!abs || seen.has(abs) || !sameHostUrl(abs, host)) return;
    if (FEED_BLACKLIST_RE.test(abs)) return; // comments/wp-json 不做 feed 源
    seen.add(abs);
    candidates.push(abs);
  };
  try {
    const $ = cheerio.load(indexHtml);
    $('link[rel="alternate"]').each((_, el) => {
      const type = String($(el).attr('type') || '');
      if (FEED_TYPES_RE.test(type)) push($(el).attr('href') || '', baseUrl);
    });
    $('a[href]').each((_, el) => {
      const href = String($(el).attr('href') || '');
      if (FEED_URL_RE.test(href)) push(href, baseUrl);
    });
  } catch { /* 解析失败：零候选 */ }
  let budget = FEED_FETCH_BUDGET;
  const collectedFeedSet = new Set(); // 候选间去重（同 URL 出现在多个 feed）
  for (const feedUrl of candidates) {
    if (budget <= 0 || out.urls.length >= SITEMAP_MAX_URLS) break;
    let text = '';
    try { text = await (await http.get(feedUrl)).html || ''; budget--; } catch { budget--; continue; } // 403/404/robots 拦截：该候选放弃
    const links = extractFeedLinks(text);
    if (!links.length) continue;
    if (!out.source) out.source = feedUrl;
    for (const loc of links) {
      if (out.urls.length >= SITEMAP_MAX_URLS) break;
      if (collectedFeedSet.has(loc) || seenUrls.has(loc) || !sameHostUrl(loc, host)) continue;
      collectedFeedSet.add(loc);
      seenUrls.add(loc);
      out.urls.push(loc);
    }
  }
  return out;
}

// ===== [plan·R3-1] 抓取范围路径过滤（borrow:R3-1，doc_crawler allow_paths/deny_patterns 窄口径移植；纯函数）=====
// 语义（目录边界前缀匹配）：
//   includePaths 非空 → pathname 必须命中任一前缀才放行；excludePaths 命中任一前缀 → 直接剔除
//   （exclude 优先于 include）。前缀按目录边界匹配：'/docs' 命中 '/docs' 与 '/docs/x'，不命中 '/docsx'；
//   尾随 '/' 自动归一。仅匹配 URL pathname（decodeURIComponent 失败回退原样），query/hash 不参与。
// 入参：非法条目忽略、至多 50 条、单条 ≤200 字符；两名单都空（或全为非法条目）→ 全放行（默认行为不变）。
// 非法 URL 一律剔除（与通道 sameHostUrl 的严进口径一致）。
export function pathAllowed(rawUrl, { include, exclude } = {}) {
  let pathname = '';
  try { pathname = decodeURIComponent(new URL(String(rawUrl ?? '')).pathname); } catch { return false; }
  const norm = (list) => (Array.isArray(list) ? list : [])
    .map(v => String(v ?? '').trim())
    .filter(Boolean)
    .slice(0, 50)
    .map(v => {
      let p = v.startsWith('/') ? v : `/${v}`;
      while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
      return p;
    })
    .filter(p => p.length >= 1 && p.length <= 200);
  const hit = (list) => list.some(p => pathname === p || pathname.startsWith(`${p}/`));
  const inc = norm(include);
  const exc = norm(exclude);
  if (exc.length && hit(exc)) return false;
  if (inc.length && !hit(inc)) return false;
  return true;
}

// ===== [plan] 目录抽取（可网络 I/O，禁止写业务产物）=====
export async function plan(ctx) {
  const st = stOf(ctx);
  const url = ctx.url || ctx.decision?.url || ctx.decision?.source || '';
  const rules = ctx.decision?.rules || {};
  log.step(`站点抓取通道：${url}（策略：${ctx.needsBrowser ? '浏览器渲染' : '静态 fetch'}）`);
  // ① 目录抽取（indexHtml 由编排器侦察阶段带入，避免重复抓取）
  const indexPage = ctx.indexHtml ? { html: ctx.indexHtml } : await ctx.http.get(url);
  if (!indexPage.html) throw new Error('无法获取目录页 HTML');
  const toc = extractToc({ html: indexPage.html, url, rules });
  // 栏目自身若有内容页，作为该栏目首章抓取（满足"各栏目、各章节详细内容"要求）
  // T14①（bug/medium 修复，有意行为变更——栏目落地页复活为章节）：原实现先注入（栏目首页）章、
  // 后跑同循环 seenUrls 过滤，注入项 url===s.url 恒命中已登记集合被无条件移除——栏目落地页永远
  // 不作为章节被抓取（与注释意图相反的死功能）。改为【先】对原始 chapters 去重过滤、【再】前置
  // 注入栏目首页章，注入项不再被过滤波及。fixture-site 三栏目由此各多一章栏目首页章。
  // P05：复用 ctx.seenUrls（pipeline 的 NormalizedUrlSet 归一感知包装）——www/非 www、http/https、
  // index.html、尾斜杠拼写变体在同一 run 内归并为同一去重键，sitemap/feed 不再重复导入变体章节；
  // 本函数内 has/add 原串调用点零改动。合成 ctx（直调 plan 的单测）无 seenUrls 时回落原生 Set（旧行为）。
  const seenUrls = ctx.seenUrls || new Set(); // 进程内 URL 去重（P05：归一感知包装见 engine/queue.mjs）
  for (const s of toc.sections) {
    // 过滤掉本轮已出现过的章节 URL（先于注入：只对原始 chapters 生效）
    s.chapters = s.chapters.filter(c => {
      if (!c.url) return true;
      if (seenUrls.has(c.url)) return false;
      seenUrls.add(c.url);
      return true;
    });
    if (s.url && !seenUrls.has(s.url)) {
      seenUrls.add(s.url);
      s.chapters = [{ name: `${s.name}（栏目首页）`, url: s.url, depth: 0 }, ...s.chapters];
    }
  }
  // —— [additive·sitemap 接线] 目录抽取为空（empty_toc 场景）或任务参数 sitemapUrl 显式给出时，
  // 经 sitemap.mjs 解析导入同 host URL 为待爬目标（unit.params 标记 fromSitemap=true，只导入不跟随）；
  // 导入成功 = 抽取失败已被兜底，empty_toc/no_chapters 异常按导入后状态判定（不再诱发无谓自愈重试）
  const extractionEmpty = toc.sections.length === 0;
  const sitemapImport = await importFromSitemap({ http: ctx.http, params: ctx.params, baseUrl: url, seenUrls, extractionEmpty });
  if (sitemapImport.urls.length) {
    toc.sections.push({
      name: 'Sitemap 导入', url: sitemapImport.source || '',
      // R2-6：lastmod 随章节透传（无 lastmod 的条目形状与旧版一致）
      chapters: sitemapImport.urls.map(u => {
        const c = { name: sitemapChapterName(u), url: u, depth: 1, fromSitemap: true };
        const lm = sitemapImport.lastmods.get(u);
        if (lm) c.lastmod = lm;
        return c;
      }),
    });
    log.ok(`sitemap 导入：${sitemapImport.urls.length} 个同 host URL（来源=${sitemapImport.source || '-'}，只导入不跟随）`);
  } else if (extractionEmpty) {
    log.dim('sitemap 发现：无可用 sitemap URL（empty_toc 自动发现无产出）');
  }
  // —— [additive·feed 接线]（borrow:A5）：从目录页发现 RSS/Atom feed，二跳提取 <item><link> 并入
  // 「Feed 导入」栏目（fromFeed 标记，只导入不跟随；seenUrls 去重与 sitemap/目录共用）。默认路径
  // （无 feed 候选命中）零请求零开销；候选 ≤2、二跳预算 ≤2 次抓取。
  const feedImport = await importFromFeeds({ http: ctx.http, indexHtml: indexPage.html, baseUrl: url, seenUrls });
  if (feedImport.urls.length) {
    toc.sections.push({
      name: 'Feed 导入', url: feedImport.source || '',
      chapters: feedImport.urls.map(u => ({ name: sitemapChapterName(u), url: u, depth: 1, fromFeed: true })),
    });
    log.ok(`feed 导入：${feedImport.urls.length} 个同 host URL（来源=${feedImport.source || '-'}，只导入不跟随）`);
  }
  // —— [additive·翻页接线] 列表页分页模板展开：matchPageUrl/sameTemplate 识别模板，rel=next 优先展开
  // 未抓取的下一页并收割新章节；预算=任务参数 paginationBudget（默认 100，0=关闭），全局计数防无限展开
  const rawBudget = Number(ctx.params?.paginationBudget);
  const paginationBudget = Number.isFinite(rawBudget) && rawBudget >= 0 ? Math.floor(rawBudget) : 100;
  const pagination = paginationBudget > 0
    ? await expandPagination({ toc, indexHtml: indexPage.html, baseUrl: url, http: ctx.http, budget: paginationBudget, seenUrls })
    : { pages: 0, added: 0 };
  if (pagination.pages > 0) log.ok(`分页展开：抓取 ${pagination.pages} 页 / 新增 ${pagination.added} 章节（预算 ${paginationBudget}）`);

  // —— [R3-1 接线] 抓取范围路径过滤（任务参数 includePaths/excludePaths；目录/分页/sitemap/feed 四源统一
  // 收口于此——过滤发生在章节计数与 00_栏目目录.md 写盘之前，目录文档与账本口径保持自洽）。
  // 两名单都空 → 零请求零开销、行为不变；有名单时滤空章节并剔除空栏目，剔除数进 stats.filteredOut。
  const pf = { include: ctx.params?.includePaths, exclude: ctx.params?.excludePaths };
  const pfActive = ['include', 'exclude'].some(k => Array.isArray(pf[k]) && pf[k].some(v => String(v ?? '').trim()));
  let filteredOut = 0;
  if (pfActive) {
    for (const s of toc.sections) {
      const before = Array.isArray(s.chapters) ? s.chapters.length : 0;
      s.chapters = (Array.isArray(s.chapters) ? s.chapters : []).filter(c => !c.url || pathAllowed(c.url, pf));
      filteredOut += before - s.chapters.length;
    }
    const secBefore = toc.sections.length;
    toc.sections = toc.sections.filter(s => (Array.isArray(s.chapters) ? s.chapters.length : 0) > 0);
    const secDropped = secBefore - toc.sections.length;
    log.ok(`范围过滤：剔除 ${filteredOut} 章节 / ${secDropped} 空栏目（includePaths/excludePaths）`);
  }

  const chapTotal0 = toc.sections.reduce((a, s) => a + s.chapters.length, 0);
  log.ok(`目录抽取：${toc.sections.length} 栏目 / ${chapTotal0} 章节（策略=${toc.strategy}）`);
  // 异常信号（供自主 Agent 自愈判断；sitemap/翻页接线后的最终状态口径）
  const anomalies = [];
  if (toc.sections.length === 0) anomalies.push({ type: 'empty_toc', msg: '目录抽取结果为 0 栏目', hint: 'tocContainer 选择器可能错误，或该站用 JS 渲染目录需浏览器' });
  if (chapTotal0 === 0) anomalies.push({ type: 'no_chapters', msg: '未抽取到任何章节链接' });

  // units：顺序=编号顺序（seq 冻结——执行顺序可乱、编号不可乱 §10.3）
  const units = [];
  let seq = 0;
  const sitemapUrls = new Set(sitemapImport.urls);
  const feedUrls = new Set(feedImport.urls);
  toc.sections.forEach((s, si) => {
    s.chapters.forEach((c, ci) => {
      const unit = {
        key: `${si + 1}:${ci + 1}:${c.url || c.name}`,
        seq: seq++,
        sectionIdx: si + 1, chapterIdx: ci + 1,
        sectionName: s.name, name: c.name, url: c.url || '',
        kind: 'page',
      };
      if (c.fromSitemap || sitemapUrls.has(c.url)) unit.params = { fromSitemap: true }; // 任务参数标记：只导入不跟随
      if (c.fromFeed || feedUrls.has(c.url)) unit.params = { ...(unit.params || {}), fromFeed: true }; // A-19：同款只导入不跟随
      if (c.lastmod) unit.lastmod = c.lastmod; // R2-6：sitemap lastmod 透传（prepare 增量失效判定用）
      units.push(unit);
    });
  });
  // 计划期快照进 stats 活对象（finalize 与 plan 无直连通道，stats 即每目标运行态载体）
  st.chapTotal = units.length;
  st.chapN = units.length;      // chapN 口径=全量章节（含后续跳过，与现状逐章自增等价）
  st.sectionCount = toc.sections.length;
  st.strategy = toc.strategy;
  st.source = url;
  st.planAnomalies = anomalies;
  // additive 计数（sitemap/feed/翻页接线审计；finalize 仅在非零时写入 manifest，默认路径 manifest 形状不变）
  st.fromSitemap = sitemapImport.urls.length;
  st.fromFeed = feedImport.urls.length;
  st.paginationPages = pagination.pages;
  st.paginationAdded = pagination.added;
  st.filteredOut = filteredOut; // R3-1：范围过滤剔除数（finalize 仅非零写入）
  return { source: url, strategy: toc.strategy, sections: toc.sections, units, anomalies, seenUrls };
}

// ===== [storeToc] 00_栏目目录.md 唯一写入方 =====
export async function storeToc(plan, ctx) {
  return writeTocDoc(ctx.sd, {
    siteName: ctx.siteName || siteNameFromSd(ctx.sd),
    source: plan.source,
    channel: 'crawl',
    sections: plan.sections,
    fetchedAt: ctx.fetchedAt,
  });
}

// ===== [prepare] 三层幂等：exists（文件名）→ URL 账本 → seenUrls（plan 内已滤）；forceUrls/forceAll 放行（§9.4）=====
// 跳过计数由驱动负责（bumpStats），此处仅打印现状口径的明细行。
// A-17④（源端条件校验，默认关）：任务参数 revalidate=true 且 exists 命中时，静态分支按侧车账本的
// etag/lastModified 发条件 GET——304 保留本地文件记跳过原因 not_modified；200（已变）照走 convert
//（新抓取体缓存到 ctx 供 download 阶段复用，不做双重抓取）；网络失败/渲染路径退回现行为（exists 跳过）。
// 条件头消费（prepare）与侧车写入（record，仅在章节成功落盘后）同源——写失败不留 304 凭证（borrow:D3）。
// T14③（enhancement）：.downloaded-meta.jsonl 侧账本的 run 级缓存——revalidate 路径原实现每个
// exists 命中都全量重读侧车文件（千章增量重跑 = 上千次全量读+解析，O(n²) I/O）。仿 ledgerOf 收口：
// 同一 ctx（run）只读一次盘，缓存于 ctx.__metaLedger；record 写入侧车时同步回写缓存保持一致。
async function metaLedgerOf(ctx) {
  if (!ctx.__metaLedger) ctx.__metaLedger = await loadDownloadedMeta(ctx.sd);
  return ctx.__metaLedger;
}

export async function prepare(unit, ctx) {
  const st = stOf(ctx);
  const sdir = ctx.sdirOf(unit.sectionIdx, unit.sectionName);
  const dest = join(sdir, chapterFileName(unit.sectionIdx, unit.chapterIdx, unit.name));
  if (!forcePass(unit, ctx)) {
    if (await exists(dest)) {
      // A-17④：revalidate 时 exists 命中先问源端（静态分支；渲染路径退回现行为）
      if (ctx?.params?.revalidate === true && !ctx.needsBrowser && unit.url) {
        try {
          const metas = await metaLedgerOf(ctx); // T14③：run 级缓存（不再逐命中全量重读）
          const meta = metas.get(unit.url);
          if (meta && (meta.etag || meta.lastModified)) {
            if (!ctx.__revalidateFresh) ctx.__revalidateFresh = new Map(); // 200 新体缓存（download 复用）
            // P50：协商开启时条件 GET 同带 Accept——etag/lastModified 与 MD 资源一致，304/200 裁决不漂移
            const nmAccept = nativeMdEnabled(ctx) && !ctx.needsBrowser ? NM_ACCEPT : undefined;
            const page = await ctx.http.get(unit.url, { conditional: { etag: meta.etag, lastModified: meta.lastModified }, ...(nmAccept ? { accept: nmAccept } : {}) });
            if (page.status < 400 && typeof page.contentType === 'string' && page.contentType.toLowerCase().includes('text/markdown')) page.nativeMd = true;
            if (page.status === 304) {
              log.progress((unit.seq ?? 0) + 1, st.chapTotal, `跳过(未变更 not_modified) ${unit.name}`);
              return { action: 'skip', reason: 'not_modified' };
            }
            if (page.status < 400 && page.html) {
              ctx.__revalidateFresh.set(unit.url, page); // 200 已变：缓存新体供 download 复用
              log.progress((unit.seq ?? 0) + 1, st.chapTotal, `已变更(200)，重抓 ${unit.name}`);
              return { action: 'run' }; // 照走 convert（新体已缓存，不再二次抓取）
            }
          } else if (meta && unit.lastmod) {
            // R2-6：侧车无 etag/lastModified 条件头时以 sitemap lastmod 兜底判定（站点自述，非权威；
            // 仅本分支生效——有条件头时 304 条件 GET 优先；lastmod 缺失/非法(null) → 回落 exists 跳过）。
            // P18：消费入口先过三段合理性校验（epoch 占位/now 戳/超未来 → null）——bogus lastmod
            // 不再直接造成错误跳过/重抓，null 回落既有行为（exists 跳过 = 全量对比兜底）。
            const lm = plausibleLastmod(unit.lastmod);
            if (!lm) {
              log.dim(`lastmod 不合理（${String(unit.lastmod).slice(0, 40)}），回落 exists 跳过：${unit.url}`);
            } else {
              const verdict = sitemapLastmodChanged(lm, meta.fetchedAt);
              if (verdict === false) {
                log.progress((unit.seq ?? 0) + 1, st.chapTotal, `跳过(源端未更新 lastmod) ${unit.name}`);
                return { action: 'skip', reason: 'not_newer_lastmod' };
              }
              if (verdict === true) {
                log.progress((unit.seq ?? 0) + 1, st.chapTotal, `源端已更新(lastmod)，重抓 ${unit.name}`);
                return { action: 'run' };
              }
            }
          }
        } catch (e) {
          log.dim(`条件校验失败（退回 exists 跳过，不阻断）：${unit.url} — ${e?.message || e}`);
        }
      }
      log.progress((unit.seq ?? 0) + 1, st.chapTotal, `跳过 ${unit.name}`);
      return { action: 'skip', reason: 'exists' };
    }
    if (unit.url && !ctx.ledgerWipe) {
      const ledger = await ledgerOf(ctx);
      if (ledger.has(unit.url)) {
        log.progress((unit.seq ?? 0) + 1, st.chapTotal, `跳过(已下载URL) ${unit.name}`);
        return { action: 'skip', reason: 'downloaded_url' };
      }
    }
  }
  return { action: 'run' };
}

// ===== [download] 逐页抓取（page 粒度；needsBrowser → 渲染路径，playwright 缺失由 ctx.http 回落静态）=====
export async function download(unit, ctx) {
  const st = stOf(ctx);
  // A-17④：prepare 阶段条件 GET 已确认「已变更」时复用其 200 新体（避免同一 URL 双重抓取）
  const fresh = ctx?.__revalidateFresh?.get(unit.url);
  if (fresh) {
    ctx.__revalidateFresh.delete(unit.url);
    // P50：条件 GET 带协商时 200 新体可能是原生 MD——透传标记，convert 阶段旁路转换
    if (fresh.nativeMd) return { kind: 'html', nativeMd: true, html: '', mdBody: fresh.html, status: fresh.status, cookieHeader: fresh.cookieHeader || '', finalUrl: fresh.finalUrl || unit.url, etag: fresh.etag || '', lastModified: fresh.lastModified || '' };
    return { kind: 'html', html: fresh.html, status: fresh.status, cookieHeader: fresh.cookieHeader || '', finalUrl: fresh.finalUrl || unit.url, etag: fresh.etag || '', lastModified: fresh.lastModified || '' };
  }
  const nmAccept = nativeMdEnabled(ctx) && !ctx.needsBrowser ? NM_ACCEPT : undefined;
  let page;
  try {
    page = ctx.needsBrowser
      ? await ctx.http.get(unit.url, { render: true })
      : await ctx.http.get(unit.url, nmAccept ? { accept: nmAccept } : undefined);
  } catch (e) {
    // 驱动的 ctx.http 对 status>=400 抛错；403/404 沿用现口径：计数后按空正文成章（不计失败，§14.3.2 阈值语义冻结）
    if (e?.status === 403 || e?.status === 404) {
      if (e.status === 403) st.http403++; else st.http404++;
      return { kind: 'html', html: '', status: e.status, cookieHeader: '', finalUrl: unit.url };
    }
    // P50：协商请求失败（5xx/超时/限流耗尽）→ 同 URL 回退普通 HTML 请求一次；再失败抛原始错误
    if (!nmAccept) throw e;
    st.nativeMdFallbacks = (st.nativeMdFallbacks || 0) + 1;
    try {
      page = await ctx.http.get(unit.url);
    } catch { throw e; }
  }
  // P50：协商命中——响应即原生 MD，直采（convert 阶段旁路转换，保真门禁因无 HTML 源自动跳过）
  if (nmAccept && typeof page.contentType === 'string' && page.contentType.toLowerCase().includes('text/markdown')) {
    if (looksNativeMd(page.html)) {
      st.nativeMdHits = (st.nativeMdHits || 0) + 1;
      return { kind: 'html', nativeMd: true, html: '', mdBody: page.html, status: page.status, cookieHeader: page.cookieHeader || '', finalUrl: page.finalUrl, etag: page.etag || '', lastModified: page.lastModified || '' };
    }
    // 声称 MD 但无结构特征（坏协商实现/空壳）→ 回退普通 HTML 重取；403/404 沿用空正文口径
    st.nativeMdFallbacks = (st.nativeMdFallbacks || 0) + 1;
    try {
      page = await ctx.http.get(unit.url);
    } catch (e2) {
      if (e2?.status === 403 || e2?.status === 404) {
        if (e2.status === 403) st.http403++; else st.http404++;
        return { kind: 'html', html: '', status: e2.status, cookieHeader: '', finalUrl: unit.url };
      }
      throw e2;
    }
  }
  // A-28②：删除恒不可达的 http403/http404 计数——驱动层对 status>=400 必抛 HttpError
  //（pipeline.buildFetchCtx.get 的 attempt 内 `p.status>=400 → throw`），成功返回体不可能带 403/404，
  // 这两行是死代码；真实 403/404 已在上方 catch 分支计数。
  return { kind: 'html', html: page.html, status: page.status, cookieHeader: page.cookieHeader || '', finalUrl: page.finalUrl, etag: page.etag || '', lastModified: page.lastModified || '' };
}

// 每栏目独立 dedupeMap（decision → Map<sectionIdx, dedupeMap>）：跨栏目共享会把图片相对路径错指别栏目
// assets/（现状 siteCrawl 逐栏目建 map 的行为冻结）；key=decision 对象保证多目标并发互不串用
const sectionDedupe = new WeakMap();

// ===== [convert] 解析+strip+转换+图片本地化（唯一有副作用阶段：assets 落盘）=====
export async function convert(unit, raw, ctx) {
  const st = stOf(ctx);
  // P50：原生 MD 直采——跳过 converter（无 HTML 源，pipeline 保真门禁因 raw.html 为空自动零动作）。
  // WP.org 式元数据头（Title:/Author:/Published:/Last modified:）转写为本仓 front-matter（title 走
  // unit.name 优先惯例不变，author/date 经 doc.meta 既有链落盘）；contentVersion 记 nmd1 指纹
  // （发布侧 dedupe/台账哈希兼容）；rawHtml=mdBody——条件 GET 账本指向 MD 资源本体。
  if (raw?.nativeMd && raw.mdBody) {
    let body = raw.mdBody;
    let title = '';
    const meta = {};
    if (body.startsWith('Title:')) {
      const sep = body.indexOf('\n---');
      if (sep > 0 && /^[^\n]*\n(?:[A-Za-z][A-Za-z ]*:[^\n]*\n)*\s*$/.test(body.slice(0, sep + 1))) {
        for (const line of body.slice(0, sep).split('\n')) {
          const kv = line.match(/^([A-Za-z][A-Za-z ]*):\s*(.+?)\s*$/);
          if (!kv) continue;
          const k = kv[1].trim().toLowerCase();
          const v = kv[2].trim();
          if (k === 'title') title = v;
          else if (k === 'author') meta.author = v;
          else if (k === 'published') meta.date = v.replace(/\s*\(.*\)\s*$/, '');
        }
        body = body.slice(body.indexOf('---', sep) + 3).replace(/^\s*\n/, '');
      }
    }
    return {
      title,
      markdown: body,
      images: [],
      meta: Object.keys(meta).length ? meta : null,
      contentVersion: 'nmd1-' + createHash('sha1').update(raw.mdBody.slice(0, 4096), 'utf8').digest('hex').slice(0, 16),
      raw: '',
      rawHtml: raw.mdBody,
      freshMeta: { etag: raw.etag || '', lastModified: raw.lastModified || '' },
    };
  }
  const sdir = ctx.sdirOf(unit.sectionIdx, unit.sectionName);
  const rules = ctx.decision?.rules || {};
  let perSection = sectionDedupe.get(ctx.decision);
  if (!perSection) { perSection = new Map(); sectionDedupe.set(ctx.decision, perSection); }
  let dedupeMap = perSection.get(unit.sectionIdx);
  if (!dedupeMap) { dedupeMap = newDedupeMap(); perSection.set(unit.sectionIdx, dedupeMap); }
  const conv = await convertPage({
    html: raw.html,
    url: unit.url,
    rules,
    assetsAbsDir: ctx.assetsDirOf(sdir),
    assetsRel: 'assets',
    dedupeMap,
    noImages: ctx.noImages || ctx.params?.noImages,
    cookieHeader: raw.cookieHeader || '',
    referer: unit.url,
    fetchImpl: ctx.http?.image, // §4.8 扩展位：converter 已接通，图片下载自动过限流/超时收口（F-07）
  });
  if (!conv.markdown.trim()) st.emptyContents++;
  if (conv.fallback) st.fallbackContents++; // borrow:A6：body 兜底重转换计数（finalize 阈值异常消费）
  // A-18：页面元数据抽取（additive；全容错，失败为空值不影响主链路）
  let meta = null;
  try { meta = extractPageMeta(cheerio.load(raw.html || ''), unit.url); } catch { meta = null; }
  // A-20（原始 HTML 存证，默认关）：任务参数 rawHtml=true 时把 raw.html 写入
  // `0NN_栏目/assets/_raw/001.001_章节名.html`，front-matter raw 字段指向之。
  // integrity walkDocs 已排除 `_` 前缀与 assets 目录（integrity.mjs:97-101），五类校验计数不受扰。
  // （secrets 预扫描为「可选加固」，本通道不在凭据扫描范围——secrets.mjs 头注如实声明，未接入。）
  let rawPath = '';
  if (ctx?.params?.rawHtml === true && raw.html) {
    try {
      const rawDir = join(ctx.assetsDirOf(sdir), '_raw');
      await mkdir(rawDir, { recursive: true });
      const rawName = chapterFileName(unit.sectionIdx, unit.chapterIdx, unit.name).replace(/\.md$/, '.html');
      await writeFile(join(rawDir, rawName), raw.html, 'utf8');
      rawPath = `./assets/_raw/${rawName}`;
    } catch (e) {
      log.dim(`原始 HTML 存证写入失败（不影响章节产物）：${e?.message || e}`);
      rawPath = '';
    }
  }
  return {
    title: conv.title, markdown: conv.markdown, images: conv.images || [],
    meta, contentVersion: conv.contentVersion || '',
    raw: rawPath, // A-20：front-matter raw 指向（未启用为空串 → writeChapter 不写该键）
    rawHtml: raw.html || '', // A-17③：sha256 侧车账本原料（record 阶段消费，不落章节 front-matter）
    freshMeta: { etag: raw.etag || '', lastModified: raw.lastModified || '' },
  };
}

// ===== [store] 写章节 .md（覆盖写，路径由编号决定）；files/bytes 自计（驱动不重复累加）=====
// A-18/A-20/A-22 additive：front-matter 增 author/date/categories/tags（页面元数据）、raw（原始 HTML
// 存证相对指向，仅任务参数 rawHtml=true）、contentVersion（转换指纹）——未启用时形状与旧版逐字节一致。
export async function store(unit, doc, ctx) {
  const st = stOf(ctx);
  const sdir = ctx.sdirOf(unit.sectionIdx, unit.sectionName);
  const cf = chapterFileName(unit.sectionIdx, unit.chapterIdx, unit.name);
  await writeChapter(sdir, cf, {
    title: unit.name || doc.title,
    markdown: doc.markdown,
    url: unit.url,
    channel: 'crawl',
    fetchedAt: ctx.fetchedAt,
    author: doc.meta?.author,
    date: doc.meta?.date,
    categories: doc.meta?.categories,
    tags: doc.meta?.tags,
    raw: doc.raw,
    contentVersion: doc.contentVersion,
  });
  const p = join(sdir, cf);
  const bytes = (await stat(p)).size;
  st.files++;
  st.bytes += bytes;
  log.progress((unit.seq ?? 0) + 1, st.chapTotal, unit.name); // 现状成功行（chapN=seq+1 口径一致）
  // A-17③：条件校验凭据（供 record 写侧车账本；仅章节成功落盘后消费——borrow:D3 纪律）
  return { path: p, bytes, rawHtml: doc.rawHtml || '', freshMeta: doc.freshMeta || { etag: '', lastModified: '' } };
}

// ===== [record] URL 账本追加（append-only .jsonl；c.url 非空时）=====
// A-17③：任务参数 revalidate=true 时旁挂 .downloaded-meta.jsonl 指纹侧车（{url,fetchedAt,sha256,
// bytes,etag,lastModified}，append-only；borrow:D3——仅本阶段（章节已成功落盘）写入，写失败只 dim
// 不留 304 凭证）。裸 URL 账本与 integrity.readLedgerUrls 零改动。
export async function record(unit, outcome, ctx) {
  if (!unit.url) return;
  const ledger = await ledgerOf(ctx);
  await saveDownloadedUrl(ctx.sd, unit.url, ledger);
  if (ctx?.params?.revalidate === true && outcome?.rawHtml) {
    const row = {
      url: unit.url,
      fetchedAt: ctx.fetchedAt,
      sha256: createHash('sha256').update(outcome.rawHtml, 'utf8').digest('hex'),
      bytes: Buffer.byteLength(String(outcome.rawHtml), 'utf8'),
      etag: outcome.freshMeta?.etag || null,
      lastModified: outcome.freshMeta?.lastModified || null,
    };
    try {
      await saveDownloadedMeta(ctx.sd, row);
      if (ctx.__metaLedger) ctx.__metaLedger.set(unit.url, row); // T14③：回写 run 级缓存保持一致
    } catch (e) {
      log.dim(`侧车账本写入失败（不影响产物）：${unit.url} — ${e?.message || e}`);
    }
  }
}

// ===== [stats] 活对象访问器（驱动 bumpStats 与 finalize 共享同一对象）=====
export function stats() {
  return statsAccessor();
}

// ===== [finalize] 台账：newManifest + 逐条失败明细 + 阈值异常 + additive stats =====
export function finalize(ctx) {
  const st = stOf(ctx);
  const chapTotal = st.chapTotal;
  const m = newManifest({
    site: ctx.siteName || siteNameFromSd(ctx.sd),
    source: st.source || ctx.url || ctx.decision?.url || ctx.decision?.source || '',
    channel: 'crawl',
  });
  // 失败明细：failedUnits → manifest.failedUrls（替代现 addFailure({},…) 一次性对象，补抓计划唯一数据源 §9.4）
  for (const fu of st.failedUnits) addFailure(m, fu.url, fu.reason);
  const anomalies = [...(st.planAnomalies || [])];
  // 汇总异常（阈值公式冻结 §14.3.2：按单目标全量章节统计）
  if (st.emptyContents > 0 && chapTotal > 0 && st.emptyContents / chapTotal > 0.3)
    anomalies.push({ type: 'empty_content', msg: `${st.emptyContents}/${chapTotal} 章节正文为空`, hint: 'content 正文容器选择器可能错误，或 strip 规则过度清理' });
  // borrow:A6（additive 纪律，仅非零计数写入 stats；异常仅超阈值追加）：主抽取为空回退整 body 重转换
  // 的章节占比 >0.3 → content_fallback 异常（正文容器识别大概率失效，喂 autoTune/自愈链路）
  if (Number(st.fallbackContents) > 0 && chapTotal > 0 && st.fallbackContents / chapTotal > 0.3)
    anomalies.push({ type: 'content_fallback', msg: `${st.fallbackContents}/${chapTotal} 章节走了 body 兜底重转换`, hint: 'content 正文容器选择器可能失效（主抽取为空），建议 LLM 自愈生成 rules.content' });
  if (st.http403 > 0)
    anomalies.push({ type: 'http_403', msg: `${st.http403} 个页面返回 403`, hint: '站点反爬识别脚本 UA，可切换 needsBrowser=true 或换 UA' });
  if (st.http404 > 0 && st.http404 / Math.max(1, chapTotal) > 0.3)
    anomalies.push({ type: 'http_404', msg: `${st.http404}/${chapTotal} 个页面返回 404`, hint: '目录链接可能指向旧版本路径，需重新发现正确文档入口' });
  if (st.failures > 0 && chapTotal > 0 && st.failures / chapTotal > 0.3)
    anomalies.push({ type: 'high_failure', msg: `${st.failures}/${chapTotal} 章节抓取失败`, hint: '页面结构可能变化，需调整规则或切换浏览器渲染' });

  const result = bump(m, {
    sections: st.sectionCount ?? 0,
    chapters: chapTotal,      // siteCrawl 口径冻结：chapters=chapTotal（§14.3.1）
    files: st.files,          // files 含 exists/账本跳过项（驱动计数口径照旧）
    bytes: st.bytes,
    failures: st.failures,    // manifest.failures 唯一真源 = StageStats.failures（覆盖 addFailure 副作用，防双计）
    strategy: st.strategy,
  });
  result.anomalies = anomalies; // 供自主 Agent 自愈判断
  // additive stats（§4.5/§9.2：完整性校验 1a/1b 依赖）
  result.stats = { skippedByUrl: st.skippedByUrl, skippedExists: st.skippedExists, chapN: st.chapN || chapTotal, chapTotal };
  // borrow:E3/A-21：计划期期望落盘数（plan.units 全集）——integrity 侧子检查 countMarkdown ≥
  // expectedFiles − failures 的双面校验基准（下载成功但写盘失败类缺口 → missing_output）
  result.stats.expectedFiles = chapTotal;
  // additive 审计（sitemap/feed/翻页接线：仅非零时写入——默认路径 manifest/stats 形状不变）
  if (Number(st.fromSitemap) > 0) result.stats.fromSitemap = Number(st.fromSitemap);
  if (Number(st.fromFeed) > 0) result.stats.fromFeed = Number(st.fromFeed); // A-19
  if (Number(st.paginationPages) > 0) result.stats.paginationExpanded = Number(st.paginationPages);
  if (Number(st.filteredOut) > 0) result.stats.filteredOut = Number(st.filteredOut); // R3-1
  if (Number(st.fallbackContents) > 0) result.stats.fallbackContents = Number(st.fallbackContents); // borrow:A6
  if (Number(st.nativeMdHits) > 0) result.stats.nativeMdHits = Number(st.nativeMdHits); // P50
  if (Number(st.nativeMdFallbacks) > 0) result.stats.nativeMdFallbacks = Number(st.nativeMdFallbacks); // P50
  return result;
}

// ===== 通道导出（§4.6）：stageAdapter 单例 + run 委托引擎驱动 =====
export const stageAdapter = { channel: 'crawl', plan, storeToc, prepare, download, convert, store, record, stats, finalize };

export async function run(opts = {}) {
  // CLI 直跑（无 emit）时以 cliEmit 吞掉驱动的通用进度行，控制台输出与改造前一致；引擎路径透传自有 emit
  return runStageAdapter(stageAdapter, opts.emit ? opts : { ...opts, emit: cliEmit });
}
