// 侦察层（方法论 1.1 / 2.③）：用最低成本批量 HEAD/GET 先证伪
// - 批量 HTTP 存活探测（带 UA 伪装，区分"站点挂了"vs"站点认识 UA"）
// - 仓库/API/知识库存在性 HEAD
// - 离线件/源码仓库存在性探测
// 性能（§13）：probeUrl 结果 TTL 内存缓存（autonomous 多轮 heal / decideChannel head_probe / detectApi 循环探测复用）；
// fetch 统一收口在 httpInfra.timedFetch（SSRF 闸 + DNS 地址钉扎 + 超时 + UA 现读 + 重定向逐跳复检；
// 每一跳使用已校验地址的短生命周期 dispatcher，调用方仍通过原 hostname 维持 Host/TLS 语义）；
// 浏览器池（§10.5）在 httpInfra（acquireBrowser），本模块经其取用，禁止逐页 launch。
// 本模块不 import db（F-16）：账号 cookie 选用收口在 httpInfra（注入回调/动态触库），侦察路径零 DB 依赖。
import * as cheerio from 'cheerio';
import { settings } from '../config/config.mjs';
import { log } from '../core/log.mjs';
import { timedFetch, fetchHtml, acquireBrowser, looksSpa, assertPublicUrl, readCapped } from './httpInfra.mjs';
import { withRobotsScope, robotsEnforceGuard } from './robotsGate.mjs';

// 兼容再导出（C-6：原 recon 导出名不变，实现已位移 httpInfra；engine/pipeline 等既有 import 源不受影响）
export { timedFetch, fetchHtml, fetchHtmlSmart, fetchHtmlRendered, setBrowserPoolSize, looksSpa, assertPublicUrl } from './httpInfra.mjs';
// 响应体上限/编码探测/URL 凭据剥离（同源再导出：pipeline/assets 等消费方统一经 recon 取用，不直连 httpInfra）
export { stripUrlCredentials, readCapped, decodeHtmlResponse, detectCharset, MAX_HTML_BYTES, MAX_BINARY_BYTES } from './httpInfra.mjs';

// 复测专用真实浏览器 UA（F-37）：与 settings.userAgent 解耦的「另一形态」浏览器 UA。
// 首请求被 403/401 拒后用它复测，才能真正判别「UA 识别型反爬」（原实现复测同 UA 属无效重复请求，
// needsBrowser 信号永不产生）。settings.userAgent 若本就是浏览器 UA，该复测同样给出 UA 敏感证据。
const REAL_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0';

// ===== probeUrl 结果 TTL 缓存（§13.2 / §4.8）：key=url，缓存的是最终结果（含 403→换 UA 复测逻辑不被吞） =====
// TTL 在读取时判定（存写入时刻 at）：setProbeCacheTtl 调整后对既有条目同样生效；TTL=0 即关闭缓存。
// 设定时机（F-30 采集侧接线）：每次通道 run 经 base.runStageAdapter 按任务参数 probeCacheTtlMs 设定（进程级）。
// 命中/未命中计数：原来两个模块级变量只写不读（无任何消费方，观测不到的计数器等于不存在）。
// 改为 setProbeCacheTtl 时把累计值打进同一行日志——TTL 设定点天然是「一个 run 开始」的观测时机，
// 命中率一眼可判（0 命中 = 缓存没生效，可回查 TTL/键口径），且不新增任何调用点或导出。
const probeCache = new Map();            // url -> { result, at }
let probeTtlMs = 300000;                 // 默认 300s（无活跃作用域时的全局缺省，兼容 setProbeCacheTtl 写面）
let probeHits = 0, probeMisses = 0;

// ===== probeCacheTtl 作用域（A-27 并发隔离）=====
// 原 base.runStageAdapter 的「改前存/finally 还原」在并发多目标下互踩：A 先结束把全局 TTL 还原成 A 改前值，
// B 的声明被静默撤销。改为栈式作用域（与 beginBrowserScope 同思路）：每个 run 把自己的声明 TTL 挂入集合，
// run 结束只摘除自己的条目；生效值取活跃声明中的最小者——共享缓存对「短 TTL run」的污染方向是过时结论
//（更危险），取 min 保证最短声明生效，长 TTL run 只多付几次探测（无害）。
const probeTtlScopes = new Set();
function currentProbeTtl() {
  return probeTtlScopes.size ? Math.min(...probeTtlScopes) : probeTtlMs;
}

// 挂载一个 run 级探测缓存 TTL 作用域；返回解除函数（finally 配对调用；非法值 no-op）。
export function beginProbeCacheTtlScope(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return () => {};
  probeTtlScopes.add(n);
  let done = false;
  return () => { if (done) return; done = true; probeTtlScopes.delete(n); };
}

export function setProbeCacheTtl(ms) {
  const n = Number(ms);
  if (Number.isFinite(n) && n >= 0) probeTtlMs = n;
  const total = probeHits + probeMisses;
  const eff = currentProbeTtl();
  if (total > 0) {
    log.dim(`探测缓存 TTL=${eff}ms（全局缺省 ${probeTtlMs}ms；累计 ${total} 次探测：命中 ${probeHits} / 未命中 ${probeMisses}）`);
  } else {
    log.dim(`探测缓存 TTL=${eff}ms（全局缺省 ${probeTtlMs}ms）`);
  }
  probeHits = 0;
  probeMisses = 0; // 计数随 TTL 设定点归零：日志反映的是「本次 run 至今」的命中率，而非进程历史累计
}

// 读取当前生效 TTL：有活跃 run 作用域时取活跃声明最小值，否则取全局缺省（兼容导出，观测面）。
export function getProbeCacheTtl() {
  return currentProbeTtl();
}

// 单点 HEAD 探测：先默认 UA，403/401 则换真实浏览器 UA 复测一次（方法论 1.1 / 3.③#4；F-37 修正复测 UA）
// P2 修复（2026-10-15 收口三轮）：probeCache 原来只在「同 URL 再次读取且已过期」时 delete，不同 URL 的
// 条目单调增长——长驻 admin 进程持续探测新 URL 时 Map 无界（F-40 已治理 _syntheticTargets/
// _progressTouchAt/限流桶，漏了这块）。改为写入时顺手清理过期条目，并加容量上限（超限逐最旧）。
const PROBE_CACHE_MAX = 2000;
function pruneProbeCache() {
  const ttl = currentProbeTtl();
  const now = Date.now();
  for (const [k, v] of probeCache) {
    if (ttl <= 0 || now - v.at >= ttl) probeCache.delete(k);
  }
  if (probeCache.size > PROBE_CACHE_MAX) {
    const arr = [...probeCache.entries()].sort((a, b) => a[1].at - b[1].at);
    const drop = probeCache.size - PROBE_CACHE_MAX;
    for (let i = 0; i < drop; i++) probeCache.delete(arr[i][0]);
  }
}
export async function probeUrl(url, ua = settings.userAgent) {
  const ttl = currentProbeTtl(); // A-27：生效 TTL 现取（run 作用域 > 全局缺省）
  const hit = probeCache.get(url);
  if (hit && ttl > 0 && Date.now() - hit.at < ttl) { probeHits++; return hit.result; }
  if (hit) probeCache.delete(url);
  probeMisses++;
  let status = 0, finalUrl = url, contentType = '', redirected = false, withUa = false;
  try {
    const r1 = await timedFetch(url, { ua });
    status = r1.status;
    finalUrl = r1.url || url;
    contentType = r1.headers.get('content-type') || '';
    redirected = (r1.redirected || finalUrl !== url);
    if (status === 403 || status === 401) {
      // 可能是反爬识别非浏览器 UA：换一个形态不同的真实浏览器 UA 复测（F-37；与首请求 UA 相同则跳过无效重试）
      if (ua !== REAL_BROWSER_UA) {
        const r2 = await timedFetch(url, { ua: REAL_BROWSER_UA });
        if (r2.status < 400) { status = r2.status; withUa = true; }
      }
    }
  } catch (e) {
    status = 0;
  }
  const result = { url, status, finalUrl, contentType, redirected, needsBrowser: withUa, ok: status >= 200 && status < 400 };
  // 只缓存真实 HTTP 结论（status>0）；网络异常/超时的暂时性失败不缓存，避免把"暂时不可达"固化 5 分钟
  if (status > 0 && ttl > 0) { probeCache.set(url, { result, at: Date.now() }); pruneProbeCache(); }
  return result;
}

// 解析仓库默认分支（git smart-HTTP 协议，零依赖）：
// GET <repo>/info/refs?service=git-upload-pack 的响应体里 refs/heads/<branch> 那行带
// `symref=HEAD:refs/heads/<branch>`，即该仓库的真实默认分支。任何失败（网络/非 git 主机/
// 超时/无 symref）都回落 'main'——探测只是为了让 codeload tarball 地址猜对，
// 不因探测失败阻塞链路。recon 的 fetch 一律走 timedFetch（SSRF 闸 + 超时 + 重定向逐跳复检）。
// A-25（读取上限统一）：`await r.text()` 无上限读取改走 readCapped（4MB 上限——info/refs 对超大仓库
// 为 1~4MB 量级；截断按失败/降级处理回落 'main' 并留痕，绝不把故障/恶意大响应全量读入内存）。
const GIT_REFS_MAX_BYTES = 4 * 1024 * 1024;
// 导出仅供单测（A-25 验收：mock 超大响应断言截断降级而非全量读入）
export async function resolveDefaultBranch(repoUrl) {
  const RE_BRANCH = /symref=HEAD:refs\/heads\/([^/\s]+)/i;
  try {
    const r = await timedFetch(`${repoUrl}/info/refs?service=git-upload-pack`, {
      method: 'GET', ua: settings.userAgent, timeout: Math.min(settings.requestTimeout, 8000),
    });
    if (!r.ok) return null;
    const { buffer, truncated } = await readCapped(r, GIT_REFS_MAX_BYTES);
    if (truncated) {
      log.dim(`info/refs 响应体超过 ${GIT_REFS_MAX_BYTES} 字节上限，已截断（降级回落默认分支）`);
      return null;
    }
    const m = buffer.toString('utf8').match(RE_BRANCH);
    if (m && m[1]) return m[1];
  } catch { /* 探测失败：由调用方回落默认分支 */ }
  return null;
}

// GitHub/Gitee 仓库存在性 + codeload tarball 地址推导（无 git 环境用 tarball）
export async function detectRepo(urlOrRepo, { ctx = null, opts = null } = {}) {
  const m = urlOrRepo.match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git|\/|$)/i)
         || urlOrRepo.match(/gitee\.com\/([^/]+)\/([^/]+?)(?:\.git|\/|$)/i);
  if (!m) return null;
  const [, owner, repoRaw] = m;
  const repo = repoRaw.replace(/\.git$/, '');
  // 分支优先级（P1 修复）：LLM/编排上下文已给出分支就用它（显式意图优先，且不付探测成本），
  // 否则用 git smart-HTTP HEAD symref 探真实默认分支，最后才回落 'main'。
  // 原实现硬编码 'main'：大量仓库默认分支是 master/develop，codeload 地址必然 404，repo 通道直接失败。
  const host = /gitee/i.test(urlOrRepo) ? 'gitee' : 'github';
  const repoUrl = `https://${host === 'gitee' ? 'gitee.com' : 'github.com'}/${owner}/${repo}`;
  const declared = (ctx && (ctx.decision?.repo?.branch || ctx.decision?.repoBranch))
    || (opts && (opts.params?.repoBranch || opts.params?.repo?.branch))
    || '';
  let branch = declared ? String(declared).trim() : '';
  if (!branch) branch = (await resolveDefaultBranch(repoUrl)) || 'main';
  const codeload = host === 'github'
    ? `https://codeload.github.com/${owner}/${repo}/tar.gz/refs/heads/${branch}`
    : `https://gitee.com/${owner}/${repo}/repository/archive/${branch}.tar.gz`;
  // HEAD 探测仓库主页 + tarball 可达性
  const [page, tar] = await Promise.all([
    probeUrl(repoUrl),
    probeUrl(codeload),
  ]);
  return {
    kind: 'repo',
    host, owner, repo, branch,
    repoUrl,
    tarballUrl: codeload,
    reachable: page.ok,
    tarballReachable: tar.status >= 200 && tar.status < 400,
  };
}

// 官方 API 存在性启发式：常见 docs API 端点探测
const API_HINTS = [
  '/api/docs', '/api/v1/docs', '/api/v2/docs',
  '/docs/api', '/api/documentation', '/openapi.json', '/swagger.json',
];
export async function detectApi(baseUrl) {
  const origin = new URL(baseUrl).origin;
  for (const hint of API_HINTS) {
    const r = await probeUrl(origin + hint);
    if (r.ok && /json|html/i.test(r.contentType)) {
      return { kind: 'api', endpoint: r.finalUrl, contentType: r.contentType };
    }
  }
  return null;
}

// 知识库下载探测：抓首页 HTML，找 zip/pdf 下载链接（方法论 1.1 离线件存在性）
export async function detectKbDownload(baseUrl, html) {
  if (!html) return null;
  const $ = cheerio.load(html);
  const links = [];
  $('a[href]').each((_, a) => {
    const href = $(a).attr('href') || '';
    const text = $(a).text().trim();
    if (/\.(zip|tar\.gz|tgz|pdf|epub)$/i.test(href) || /download|离线|offline|pdf|下载/i.test(text)) {
      try { links.push({ href: new URL(href, baseUrl).href, text, ext: (href.match(/\.(zip|tar\.gz|tgz|pdf|epub)$/i) || [, ''])[1] }); } catch {}
    }
  });
  // HEAD 验证最有可能的候选
  for (const l of links.slice(0, 5)) {
    const r = await probeUrl(l.href);
    if (r.ok) return { kind: 'kb', url: r.finalUrl, text: l.text, ext: l.ext || 'bin', contentType: r.contentType };
  }
  return null;
}

// 用 Playwright 打开 SPA 页面，监听 XHR/fetch，收集疑似 API URL（关键：让 LLM 能发现非常规路径如 /searchpro-api/.../list）
// §10.5：浏览器经 acquireBrowser 池化复用；F-24：newPage/goto 异常返回 null（缺能力语义），不再向上抛错
// S-10 补遗修复（2026-10-31）：这是第二条浏览器路径，此前完全没有 SSRF 闸（S-10/P1 只封了 httpInfra.fetchHtmlRendered）——
// 公网页面的 302/子资源可让 Chromium 替我们探内网（169.254.169.254/10.x/::1 等），探到的端点还会进 LLM 决策。
// 与 fetchHtmlRendered 同闸位：入口 assertPublicUrl 首跳闸 + page.route 逐请求复检（违规在请求发出前 abort，
// 响应监听器自然收不到被拦端点）。
export async function detectApiViaBrowser(url, { waitMs = 2500 } = {}) {
  try {
    await assertPublicUrl(url); // 首跳闸（fetchHtmlRendered 同语义：违规抛 UrlPolicyError，不静默放行）
  } catch (e) {
    log.warn(`浏览器 XHR 探测目标被安全策略拒绝：${e.message}`);
    throw e;
  }
  // robots 门（浏览器渲染路径 page.goto 前，与 fetchHtmlRendered 同闸位）：enforce 命中抛 RobotsBlockedError →
  // 由 recon 的 .catch(() => null) 兜底按「无 API」处理；log 模式仅记事件
  await robotsEnforceGuard(url, 'browser-xhr-probe');
  const handle = await acquireBrowser(); // playwright 缺失/启动失败 → null（F-24 缺能力语义，httpInfra 统一判定）
  if (!handle) return null;
  const { browser, release } = handle;
  const apiUrls = new Set();
  let page = null;
  let routeGuardBound = false; // 提到 try 外：finally 卸载闸用（fetchHtmlRendered 同款）
  try {
    page = await browser.newPage();
    // 逐请求复检闸（与 httpInfra.fetchHtmlRendered 的 page.route 同实现）：页面自行跟随的重定向与
    // 子资源/XHR 一律先过 assertPublicUrl，命中内网/保留段在请求发出前 abort
    try {
      await page.route('**/*', async (route) => {
        try { await assertPublicUrl(route.request().url()); } catch { await route.abort('blockedbyclient'); return; }
        await route.continue();
      });
      routeGuardBound = true;
    } catch (e) { log.dim(`浏览器请求闸装配失败（继续探测，闸位仅覆盖首跳）：${e.message}`); }
    page.on('response', async res => {
      try {
        const u = res.url();
        const ct = res.headers()['content-type'] || '';
        if (/json/i.test(ct) && !/\.(js|css|png|jpg|svg|woff|ico|gif|webp)$/i.test(u)) {
          apiUrls.add(u);
        }
      } catch {}
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: settings.requestTimeout });
    if (waitMs > 0) await page.waitForTimeout(waitMs);
  } catch (e) {
    log.warn(`浏览器 XHR 探测失败（按无 API 处理）：${e.message}`); // F-24：缺能力/页面异常返回 null
    return null;
  } finally {
    if (routeGuardBound) { try { await page.unroute('**/*'); } catch { /* 卸载失败不影响关闭 */ } }
    try { if (page) await page.close(); } catch { /* 关闭失败不致命 */ }
    await release();
  }
  const unique = [...apiUrls];
  if (unique.length === 0) return null;
  // 选最像 tree/list/menu API 的端点
  const best = unique.find(u => /list|tree|menu|catalog|door|feishu/i.test(u)) || unique[0];
  log.ok(`浏览器 XHR 抓取发现 ${unique.length} 个 API 端点，首选 ${best}`);
  return { kind: 'api', endpoint: best, xhrApis: unique, source: 'browser' };
}

// ===== BP-01（borrow:llms.txt规范）：把 /llms.txt作为一等采集入口 =====
//纯解析：H1标题、首个引用块摘要、若干 H2章节下的 `- [title](url):说明`列表。
//规范约定 `## Optional`小节「上下文紧张时可跳过」，此处默认排除；解析失败/畸形行一律忽略而不抛错。
//返回结构 { title, summary, sections:[{name,links[]}], pages[] }，pages为扁平权威页面清单。
export function parseLlmsTxt(text, baseUrl = '') {
 const out = { title: '', summary: '', sections: [], pages: [] };
 if (typeof text !== 'string' || !text.trim()) return out;
 const resolve = (href) => {
 try { return new URL(String(href), baseUrl || undefined).href; } catch { return ''; }
 };
 let section = null;
 let inOptional = false;
 for (const rawLine of text.split(/\r?\n/)) {
 const line = rawLine.trim();
 if (!line) continue;
 const h1 = /^#(?!#)\s*(.+)$/.exec(line);
 if (h1) { if (!out.title) out.title = h1[1].trim(); continue; }
 const h2 = /^##\s*(.+)$/.exec(line);
 if (h2) {
 const name = h2[1].trim();
 // Optional小节按规范语义排除（其链接不进权威清单）
 inOptional = /^optional\b/i.test(name);
 section = inOptional ? null : { name, links: [] };
 if (section) out.sections.push(section);
 continue;
 }
 const quote = /^>\s?(.*)$/.exec(line);
 if (quote) {
 if (!out.summary && !out.sections.length) out.summary = quote[1].trim();
 continue;
 }
 const item = /^[-*]\s+\[([^\]]*)\]\(([^)\s]+)\)\s*(?::\s*(.*))?$/.exec(line);
 if (!item) continue;
 if (inOptional) continue; // Optional小节条目按规范默认排除
 const url = resolve(item[2]);
 if (!url) continue; //非法/无法解析的链接直接丢弃（坏格式不抛异常）
 const link = { title: item[1].trim(), url, desc: (item[3] || '').trim() };
 if (!section) { section = { name: 'Main', links: [] }; out.sections.push(section); }
 section.links.push(link);
 out.pages.push(link);
 }
 return out;
}

// llms.txt响应体上限（纯文本清单，远小于 HTML；超限视为不可用并回退）
const LLMS_TXT_MAX_BYTES =512 *1024;

//探测 llms.txt：候选 =根 `/llms.txt`与「起始路径目录」下的 `llms.txt`（规范允许任意子路径，
//多个时取最具体者）。命中且解析出至少一条页面链接才返回；任何失败（404/网络/坏格式/超限）一律
//返回 null，由调用方原路回退 sitemap/导航链路——绝不让探测失败中断任务。
// fetchImpl可注入（单测零网络）；默认走 timedFetch（SSRF闸 +超时 +编码 +重试）。
export async function discoverLlmsTxt(startUrl, { fetchImpl = timedFetch } = {}) {
 let u;
 try { u = new URL(String(startUrl)); } catch { return null; }
 const dir = u.pathname.replace(/[^/]*$/, ''); //起始路径所在目录（末尾带 /）
 const cands = [`${u.origin}/llms.txt`];
 if (dir && dir !== '/') cands.push(`${u.origin}${dir}llms.txt`);
 cands.sort((a, b) => b.length - a.length); //最具体者优先
 for (const cand of cands) {
 try {
 const r = await fetchImpl(cand, { ua: settings.userAgent });
 if (!r || !r.ok) continue;
 const ct = r.headers && typeof r.headers.get === 'function' ? (r.headers.get('content-type') || '') : '';
 if (ct && !/text\/plain|text\/markdown|application\/octet-stream|text\/html|text\/x-markdown/i.test(ct)) continue;
 const { buffer, truncated } = await readCapped(r, LLMS_TXT_MAX_BYTES);
 if (truncated) { log.dim(`llms.txt超过 ${LLMS_TXT_MAX_BYTES}字节上限，忽略并回退`); continue; }
 const parsed = parseLlmsTxt(buffer.toString('utf8'), cand);
 if (!parsed.pages.length) continue;
 log.ok(`llms.txt命中：${r.url || cand}（${parsed.pages.length}个页面）`);
 return { url: r.url || cand, ...parsed };
 } catch { /*探测失败：继续下一候选，最终回退 null */ }
 }
 return null;
}

// ===== BP-02：页面 `.md`变体直取（rel=alternate / Link头）=====
//从响应头 `Link: <...>; rel="alternate"; type="text/markdown"`与 HTML `<link rel=alternate type=text/markdown>`
//收集 Markdown变体地址（绝对化、去重）。纯函数，坏输入返回空数组。
export function parseMarkdownAlternate(headers, html = '', baseUrl = '') {
 const found = [];
 const push = (href) => {
 if (!href) return;
 try {
 const abs = new URL(String(href), baseUrl || undefined).href;
 if (!found.includes(abs)) found.push(abs);
 } catch { /*非法 href忽略 */ }
 };
 const headerVal = (() => {
 try {
 if (headers && typeof headers.get === 'function') return headers.get('link');
 if (headers && typeof headers === 'object') return headers.link || headers.Link || null;
 } catch { /*头读取异常按无处理 */ }
 return null;
 })();
 if (headerVal) {
 for (const m of String(headerVal).matchAll(/<([^>]+)>\s*;?\s*([^,<]*)/g)) {
 const params = m[2] || '';
 if (/rel\s*=\s*"?alternate"?/i.test(params) && /type\s*=\s*"?text\/markdown"?/i.test(params)) push(m[1]);
 }
 }
 if (html && baseUrl) {
 try {
 const $ = cheerio.load(html);
 $('link[rel~="alternate"]').each((_, el) => {
 const type = String($(el).attr('type') || '').toLowerCase();
 if (/markdown|text\/md/.test(type)) push($(el).attr('href'));
 });
 } catch { /* HTML畸形：跳过 */ }
 }
 return found;
}

//完整侦察报告：供 LLM决策
// additive（robots 接线）：opts.params 缺省不传时行为与改造前完全一致；传入 params.robotsMode（任务级覆盖）
// 时按其激活 robots 作用域（缺省回落全局配置 robotsMode，仍缺省 'log'）——侦察期全部站点 fetch（probeUrl/
// fetchHtml/detectApi/detectKbDownload/detectApiViaBrowser）在作用域内按 robots.txt 评估（log 默认仅记事件）。
export async function recon(url, { params } = {}) {
  // A-01：robots 作用域经 ALS 挂载（withRobotsScope）——本链内全部站点 fetch 评估命中本次侦察的作用域，
  // 并发多目标/多轮侦察互不串扰缓存与 mode；作用域随返回自动摘除。
  return withRobotsScope({ mode: params?.robotsMode }, () => reconReport(url));
}

// 侦察主体（原 recon 函数体；作用域由 recon 包裹激活）
async function reconReport(url) {
  log.step(`侦察 ${url}`);
  const probe = await probeUrl(url);
  log.dim(`  状态=${probe.status || '不可达'} 重定向=${probe.redirected ? probe.finalUrl : '无'} 需浏览器=${probe.needsBrowser}`);
  if (!probe.ok) {
    return { url, probe, html: '', finalUrl: url, repo: null, api: null, kb: null, needsBrowser: probe.needsBrowser };
  }
  const finalUrl = probe.finalUrl || url;
  let html = '', api = null, kb = null, pageHeaders = null;
  try {
  const page = await fetchHtml(finalUrl);
  html = page.html;
  pageHeaders = page.headers || null;
  } catch (e) { log.warn(`首页抓取失败: ${e.message}`); }
  // BP-01/BP-02（additive）：llms.txt权威清单与页面 .md变体线索；全部失败安全（null/[]）
  const [llmsTxt, markdownAlternates] = await Promise.all([
  discoverLlmsTxt(finalUrl).catch(() => null),
  Promise.resolve(parseMarkdownAlternate(pageHeaders, html, finalUrl)),
  ]);
  const [repo, apiRes, kbRes] = await Promise.all([
    detectRepo(finalUrl).catch(() => null),
    detectApi(finalUrl).catch(() => null),
    detectKbDownload(finalUrl, html).catch(() => null),
  ]);
  api = apiRes;
  // SPA 探测：静态 API 未发现 + 页面疑似 SPA → 用浏览器抓 XHR 发现真实 API 端点
  // 关键：让 LLM 能发现非常规路径如 /searchpro-api/anno/data/feishu/door/list
  if (!api && looksSpa(html)) {
    log.dim('  静态 API 探测无果，疑似 SPA，启动浏览器 XHR 抓取…');
    api = await detectApiViaBrowser(finalUrl).catch(() => null);
  }
  return { url, probe, finalUrl, html, repo, api, kb: kbRes, llmsTxt, markdownAlternates, needsBrowser: probe.needsBrowser || Boolean(api?.source === 'browser') };
}
