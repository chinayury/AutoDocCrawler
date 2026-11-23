// 任务引擎 · 阶段化流水线（spec §4.5 —— 全项目最关键契约）
// 通用通道执行驱动：plan → storeToc → 单元循环（prepare/download/convert/store/record，N worker 消费同一单元队列）→ finalize
// CLI/fixture/bench --core 路径零 DB 副作用：params 缺省时纯内存合成（不触 store、不节流，保基线可比 §14.1）
// 本文件静态 import 仅稳定基建（recon/assets/config/log/naming + 同模块 queue），禁止 import channels（F-15：
// 目录命名工具本地实现，单一出处待 core/naming 移层后切换）与 db（§4.5 红线）；db 仅允许动态 import
//（账号矩阵 cookie 选用 F-08，缺席静默降级——§1.2 规则 3 的 L4 动态触库形态）
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { settings } from '../config/config.mjs';
import { log } from '../core/log.mjs';
import { siteDirName, sectionDirName, fitPathBudget } from '../core/naming.mjs'; // T09：fitPathBudget 路径总长预算
import { fetchHtml, fetchHtmlSmart, fetchHtmlRendered, timedFetch, setBrowserPoolSize, readCapped, decodeHtmlResponse, MAX_BINARY_BYTES } from '../crawler/recon.mjs';
import { newDedupeMap } from '../crawler/assets.mjs';
import { HostRateLimiter, CODE_DEFAULTS, NormalizedUrlSet } from './queue.mjs';
import { checkContentFidelity } from './integrity.mjs'; // P15 转换保真门禁（独立纯函数，与 converter 不共享实现）

// 五阶段（spec §4.5 冻结）；storeToc/finalize 为流程性环节，不计入阶段词表
export const STAGES = ['plan', 'download', 'convert', 'store', 'record'];

// ===== 内部工具：超时 / 重试 / 限流错误 =====
function isRetryableStatus(st) { return st === 429 || (st >= 500 && st <= 599); }

// HTTP 状态错误：4xx（除 429）不可重试（spec §10.4），5xx/429 可重试。
// R3-2（borrow:Crawlee 双时钟借鉴，additive）：429 时可选携带 retryAfterMs（Retry-After 解析值）——
// attempt 据此做独立预算退避，HostRateLimiter 据此暂停该 host 桶；无该字段回退指数退避。
class HttpError extends Error {
  constructor(status, message, url, opts = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
    this.nonRetryable = !isRetryableStatus(status);
    const ra = Number(opts?.retryAfterMs);
    this.retryAfterMs = Number.isFinite(ra) && ra > 0 ? Math.round(ra) : null;
  }
}

// Retry-After 响应头解析（R3-2）：秒数形态 → 毫秒；HTTP 日期形态 → 距今毫秒（≥0）；缺失/畸形 → null
function retryAfterMsOf(res) {
  try {
    const v = String(res?.headers?.get?.('retry-after') || '').trim();
    if (!v) return null;
    if (/^\d+$/.test(v)) return Number(v) * 1000;
    const t = Date.parse(v);
    return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
  } catch { return null; }
}

// ===== P17 分类重试预算（borrow:firecrawl RetryTracker）=====
// attempt 的既有上限（retries + 429 独立预算）是总封顶；其上按失败原因分类计数，同源失败共享同一桶
// （firecrawl pdf_antibot + pdf_fetch_proxy 同款：防『每种各一份额度』）。取值纪律：默认 retries=2 时
// 各桶上限均不低于既有行为可达的重试次数（timeout/渲染 ≤2 < 4、429 ≤3 = 3、通用 ≤2 < 4）——默认参数
// 下逐字节零行为变化；上限只在显式调高 retries 的配置下收敛失控重试。超限抛携带统计快照的错误
//（message + retryStats），经既有失败事件落 task_events，供 admin 任务详情展示失败构成。
// 导出仅供单测（tests/unit-queue-a.mjs）。
export const RETRY_REASON_CAPS = Object.freeze({ fetch: 4, rate429: 3, parse: 4 });
// 失败原因分类：网络超时与渲染回退（200 挑战页软失败，challenge 标记）共享 fetch 桶；429 限速独立；
// 无结构标记的通用网络失败归 parse 桶。
export function classifyRetryReason(e) {
  if (e?.timeout) return 'fetch';
  if (e?.challenge) return 'fetch';
  if (e?.status === 429) return 'rate429';
  return 'parse';
}
export class RetryBudget {
  #counts = { fetch: 0, rate429: 0, parse: 0 };
  #total = 0;
  record(reason) { // 计数并返回是否超限（超限即该桶已达上限）
    const r = RETRY_REASON_CAPS[reason] !== undefined ? reason : 'parse';
    this.#counts[r] += 1;
    this.#total += 1;
    return this.#counts[r] > RETRY_REASON_CAPS[r];
  }
  snapshot() {
    const text = Object.entries(RETRY_REASON_CAPS)
      .map(([k, cap]) => `${k}×${this.#counts[k]}/${cap}`).join('，');
    return { counts: { ...this.#counts }, caps: { ...RETRY_REASON_CAPS }, total: this.#total, text };
  }
}

// F-02 协同（C-5）：binary/image 是引擎自持的裸 fetch 触点，经 httpInfra.assertPublicUrl 闸校验
//（私网/环回/链路本地/元数据段拒绝）。httpInfra 由采集域交付：模块缺席=闸未就绪，跳过校验不炸主流程；
// 违规错误标记 nonRetryable——目标地址不会因重试变成公网，杜绝重试风暴。
let _assertPublicUrl; // undefined=未探测 | null=不可用 | function=闸就绪
async function ssrfGate(url) {
  if (_assertPublicUrl === undefined) {
    try { _assertPublicUrl = (await import('../crawler/httpInfra.mjs')).assertPublicUrl || null; }
    catch { _assertPublicUrl = null; }
  }
  if (typeof _assertPublicUrl !== 'function') return;
  try { await _assertPublicUrl(url); } catch (e) { // 必须 await：assertPublicUrl 是 async，未 await 时 throw 落在游离 Promise 上，
    // 既不会被本 try/catch 捕获（闸形同虚设），也会触发进程级 unhandledRejection
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { nonRetryable: true });
  }
}

// 带总时限的下载（F-22）：AbortController 把超时与 fetch/响应体读取关联——超时即中止在途请求，
// 重试前上一请求已终止，不再遗留僵尸 fetch 占用连接与带宽（原 Promise.race 输方继续后台跑）。
// 超时转译为 { timeout:true } 形态（attempt 按可重试处理）；网络错误原样上抛（默认可重试）。
// P1 修复（2026-10-15 收口三轮）：原实现用原生 fetch(redirect:'follow')，重定向目标不过 SSRF 闸——
// 过闸的公网 URL 302 到 169.254.169.254/10.x/::1 即可让响应体原样落盘进产物，并随 24h 直链外带
// 云元数据凭据（不只是盲探测）。改走 httpInfra.timedFetch：manual 逐跳跟随 + 每跳 assertPublicUrl
// 复检 + 跨 origin 剥离凭据，与 httpInfra 自身的闸位语义完全一致。
async function fetchWithDeadline(url, { headers, timeoutMs, label }) {
  let res;
  try {
    res = await timedFetch(url, {
      method: 'GET', redirect: 'follow', timeout: timeoutMs,
      headers: { ...(headers || {}), Accept: '*/*' },
    });
  } catch (e) {
    if (e?.timeout) throw Object.assign(new Error(`${label} 超时（>${timeoutMs}ms）`), { timeout: true });
    throw e;
  }
  if (res.status >= 400) throw new HttpError(res.status, `HTTP ${res.status} ${url}`, url, { retryAfterMs: res.status === 429 ? retryAfterMsOf(res) : null });
  // 响应体上限：超限即中止（nonRetryable——文件不会因重试变小，杜绝重试风暴与内存打满）
  const { buffer, truncated } = await readCapped(res, MAX_BINARY_BYTES);
  if (truncated) {
    throw Object.assign(new Error(`${label} 响应体超过 ${MAX_BINARY_BYTES} 字节上限，已中止`), { nonRetryable: true });
  }
  return { buffer, status: res.status, finalUrl: res.url || url };
}

// 指数退避重试：retryBaseMs*2^attempt + rand(0..500)（§10.4 单元级）；一次单元失败最终只抛一次。
// R3-2（borrow:Crawlee，additive）：429 走【独立退避预算】（max429=3，不消耗普通重试额度），
// 且 Retry-After 可解析时优先按源端指示等待（夹取 200ms..60s）——限流反馈与失败重试两钟分离。
// 导出仅供单测（tests/unit-r3-borrow.mjs）；生产路径仅 buildFetchCtx 内部消费。
// P17：budget（RetryBudget）可选注入——分类重试预算超限时立即抛携带统计快照的错误（不再退避重试）；
// 不注入时行为与旧版逐字节一致。
export async function attempt(fn, { retries = 2, retryBaseMs = 1000, label = '请求', budget = null } = {}) {
  let lastErr;
  const max = Math.max(0, Number(retries) || 0);
  const max429 = 3; // 429 独立预算：普通额度之外至多再退避重试 3 次
  for (let a = 0, r429 = 0; a <= max;) {
    try { return await fn(); } catch (e) {
      lastErr = e;
      const is429 = e?.status === 429;
      const retryable = e?.nonRetryable === true ? false
        : e?.timeout ? true
        : e?.status != null ? isRetryableStatus(e.status)
        : true; // 无状态错误（网络异常/TypeError）默认可重试
      if (!retryable) break;
      // P17 分类重试预算：可重试失败先过分类计数，桶超限即中止本单元重试链并抛快照
      if (budget && typeof budget.record === 'function') {
        const reason = classifyRetryReason(e);
        if (budget.record(reason)) {
          const snap = budget.snapshot();
          throw Object.assign(e instanceof Error ? e : new Error(String(e?.message || e)), {
            budgetExceeded: true,
            retryReason: reason,
            retryStats: snap,
            message: `${label} 重试预算超限（${snap.text}）：${e?.message || e}`,
          });
        }
      }
      const use429 = is429 && r429 < max429;
      const exp = use429 ? r429 : a; // 指数先取后进位：普通失败退避与旧口径逐字节一致（base*2^a）
      if (use429) {
        r429++; // 429：消耗独立预算，不动普通额度 a
      } else if (a === max) {
        break; // 普通预算耗尽（429 独立预算用尽后同样落到这里收口）
      } else {
        a++;
      }
      const ra = Number(e?.retryAfterMs);
      const delay = (is429 && Number.isFinite(ra) && ra > 0)
        ? Math.min(60000, Math.max(200, Math.round(ra))) // Retry-After 优先（源端指示），夹取 200ms..60s
        : retryBaseMs * (2 ** exp) + Math.floor(Math.random() * 501);
      await new Promise(r => { const t = setTimeout(r, delay); if (typeof t.unref === 'function') t.unref(); });
    }
  }
  throw lastErr;
}

// ===== ctx.http 构造（§4.5 FetchCtx）：限流→超时→退避重试 三者统一收口 =====
// 覆盖三个面：单元下载（get）、归档/任意文件字节（binary）、图片（image）——通道不得绕过裸 fetch（§13.1）
function buildFetchCtx({ params, limiter }) {
  let consecutive403 = 0;
  const note403 = (url) => { // 403 密发半速（§10.1 可选行为）：连发 5 个 403 → 该 host 桶速率减半
    // 跨 run 持久（P2 修复）：经 queue.mjs 的进程级注册表取桶，halve() 的效果保留到后续目标/后续 resume，
    // 不再随本次 run 的 limiter 实例一起被丢弃（原 per-run limiter 使半速只在本目标内有效）
    consecutive403 += 1;
    if (consecutive403 >= 5) {
      try { HostRateLimiter.bucketFor(new URL(url).hostname).halve(); } catch {}
      consecutive403 = 0;
    }
  };
  const noteNot403 = () => { consecutive403 = 0; };
  // T04①：200 挑战页连发半速（与 403 密发半速同机制；生效前提 = httpInfra challenged 标记，backend-2 T12）
  let consecutiveChallenge = 0;
  const noteChallenge = (url) => {
    consecutiveChallenge += 1;
    if (consecutiveChallenge >= 3) {
      try { HostRateLimiter.bucketFor(new URL(url).hostname).halve(); } catch {}
      consecutiveChallenge = 0;
    }
  };
  const noteNotChallenge = () => { consecutiveChallenge = 0; };

  // F-08：账号矩阵 cookie 选用（统一收口点，渠道无显式 cookieHeader 时自动注入）。
  // run 级缓存：每 host 至多查询一次并 touchAccount 记轮换（逐请求查询/记账会把轮换语义放大成逐请求）；
  // store 缺席（CLI/bench 零库路径）或 DB 抖动一律静默回落空串，不得破坏抓取主路径。
  const cookieCache = new Map(); // host -> cookie 串（空串=无命中，也缓存避免重复查库）
  async function pickCookieFor(url) {
    let host = '';
    try { host = new URL(url).hostname; } catch { return ''; }
    if (cookieCache.has(host)) return cookieCache.get(host) || '';
    let cookie = '';
    try {
      const store = await import('../db/store.mjs');
      // 零库路径（CLI 纯抓取/bench --core）不建库：DB 文件不存在即视为无账号矩阵，
      // 不因 cookie 选用把纯抓取路径拖进控制面建库（F-16 语义）
      if (typeof store.pickAccountForHost === 'function' && store.DB_PATH && existsSync(store.DB_PATH)) {
        const acc = store.pickAccountForHost(host);
        if (acc && acc.cookies) {
          cookie = acc.cookies;
          try { store.touchAccount(acc.id); } catch { /* 轮换记账失败不致命 */ }
        }
      }
    } catch { /* 零库路径/DB 抖动：静默回落 */ }
    cookieCache.set(host, cookie);
    return cookie;
  }

  async function get(url, { smart = false, render = false, accept, referer, cookieHeader, conditional } = {}) {
    await limiter.acquire(url);
    // A-17②：源端条件校验请求头组装（borrow:D2）——调用方（siteCrawl revalidate 链）传入上次抓取的
    // etag/lastModified，静态分支组装 If-None-Match/If-Modified-Since 并统一加 Cache-Control: no-cache
    //（强制源端裁决，不吃中间缓存）。不照抄 ?v=time() URL 打点方案：下载账本按 URL 记键，URL 变体
    // 会与账本键失配。渲染/智能分支不支持条件头（浏览器自身缓存语义不可控），按原行为执行。
    const condHeaders = {};
    if (conditional && typeof conditional === 'object') {
      if (conditional.etag) condHeaders['If-None-Match'] = String(conditional.etag);
      if (conditional.lastModified) condHeaders['If-Modified-Since'] = String(conditional.lastModified);
      if (condHeaders['If-None-Match'] || condHeaders['If-Modified-Since']) condHeaders['Cache-Control'] = 'no-cache';
    }
    const hasConditional = Boolean(condHeaders['If-None-Match'] || condHeaders['If-Modified-Since']);
    try {
      const page = await attempt(async () => {
        let p;
        if (render) {
          // 渲染路径走浏览器（⑥ 池化后自动受限）；playwright 缺失返回 null → 回落静态；
          // 显式 cookieHeader 透传给渲染会话（recon 注入序：显式 > 账号矩阵 > 全局配置）
          p = await fetchHtmlRendered(url, { timeout: params.requestTimeoutMs, ...(cookieHeader ? { cookies: cookieHeader } : {}) });
          if (!p) p = await fetchHtml(url, { ua: settings.userAgent });
        } else if (smart) {
          p = await fetchHtmlSmart(url, { timeout: params.requestTimeoutMs, ...(cookieHeader ? { cookies: cookieHeader } : {}) });
        } else {
          // Q5（质量审计）：pickCookieFor 原来在条件判断与分支内各查一次。收敛为一次查询、
          // 条件判断与取值共用结果，且严格保持原短路顺序：显式 cookieHeader 或条件请求
          // 成立时不查矩阵（pickCookieFor 内部会触发账号轮换记账，这两类场景不应误触）。
          const picked = (cookieHeader || hasConditional) ? '' : await pickCookieFor(url);
          if (cookieHeader || hasConditional || picked) {
            // F-08：静态分支注入账号矩阵 cookie（渲染/智能分支由 recon 内部自行选用）。recon.fetchHtml
            // 暂无 headers 扩展位，故此处经统一收口 timedFetch 自组页面形状（与 fetchHtml 返回逐字段一致，
            // 含编码自适应与响应体上限——GBK 站点与超大响应在这一分支同样被覆盖）。
            // A-17②：条件请求走同一分支（timedFetch 具备 headers 扩展位）。
            const cookie = cookieHeader || picked;
            const headers = {};
            if (cookie) headers.Cookie = cookie;
            // P50：内容协商 accept 扩展位消费（siteCrawl 原生 MD；此前为无调用方的预留位）
            if (accept) headers.Accept = accept;
            Object.assign(headers, condHeaders);
            const r = await timedFetch(url, { method: 'GET', ua: settings.userAgent, headers });
            const { html, encoding, truncated } = await decodeHtmlResponse(r);
            p = {
              html, finalUrl: r.url || url, status: r.status,
              contentType: r.headers.get('content-type') || '', encoding, truncated,
              etag: r.headers.get('etag') || '', lastModified: r.headers.get('last-modified') || '',
              retryAfterMs: retryAfterMsOf(r), // R3-2：429 退避用（其余状态恒 null）
            };
          } else {
            // P50：accept 扩展位消费——静态主路径透传 fetchHtml（内部 timedFetch headers 组装），无 accept 时形状不变
            p = await fetchHtml(url, { ua: settings.userAgent, ...(accept ? { accept } : {}) });
          }
        }
        if (p.status >= 400) throw new HttpError(p.status, `HTTP ${p.status} ${url}`, url, { retryAfterMs: p.status === 429 ? p.retryAfterMs : null });
        // T04①（borrow:P02 消费端；生效前提 = httpInfra fetchHtml 的 challenged 标记，backend-2 T12 交付）：
        // 200 状态反爬挑战页按软失败分流——抛可重试 challenge 错误走既有退避重试 + P17 fetch 共享预算，
        // 修正 llmAgent『403→开浏览器』对 200-challenge 的盲区。标记缺席（T12 未合入/非挑战页）零行为变化。
        if (p.challenged === true) throw Object.assign(new Error(`反爬挑战页（200）：${url}`), { challenge: true });
        return p;
      }, { retries: params.retries, retryBaseMs: params.retryBaseMs, label: `抓取 ${url}`, budget: new RetryBudget() });
      noteNot403();
      noteNotChallenge();
      HostRateLimiter.noteOk(url); // R3-2：成功即归零该 host 的 429 连发计数
      const out = { kind: 'html', html: page.html, status: page.status, finalUrl: page.finalUrl || url };
      // P50：响应 Content-Type 透出——siteCrawl 原生 MD 协商命中判定依据（未协商时照旧缺席）
      if (page.contentType) out.contentType = page.contentType;
      if (page.cookieHeader) out.cookieHeader = page.cookieHeader; // 渲染会话 cookie 供图片鉴权（飞书场景）
      // A-17①：条件校验凭据透出（304/200 裁决后调用方记侧车账本用）
      if (page.etag) out.etag = page.etag;
      if (page.lastModified) out.lastModified = page.lastModified;
      return out;
    } catch (e) {
      if (e?.status === 403) note403(url);
      else if (e?.challenge === true) noteChallenge(url); // T04①：连续命中挑战页 → 该 host 桶半速
      else {
        if (e?.status === 429) HostRateLimiter.note429(url, e.retryAfterMs); // R3-2：429 暂停该 host 桶（Retry-After 优先）
        noteNot403();
        noteNotChallenge();
      }
      throw e;
    }
  }

  async function binary(url, { referer, cookieHeader, accept } = {}) {
    await limiter.acquire(url);
    try {
      const r = await attempt(async () => {
        await ssrfGate(url); // F-02 协同（C-5）
        const cookie = cookieHeader || await pickCookieFor(url); // F-08：kb/repo 归档下载默认携带账号矩阵 cookie
        const headers = { 'User-Agent': settings.userAgent, Accept: accept || '*/*' };
        if (cookie) headers.Cookie = cookie;
        if (referer) headers.Referer = referer;
        return await fetchWithDeadline(url, { headers, timeoutMs: params.requestTimeoutMs, label: `下载 ${url}` });
      }, { retries: params.retries, retryBaseMs: params.retryBaseMs, label: `下载 ${url}`, budget: new RetryBudget() });
      noteNot403();
      HostRateLimiter.noteOk(url); // R3-2：成功即归零该 host 的 429 连发计数
      return r;
    } catch (e) {
      if (e?.status === 403) note403(url);
      else {
        if (e?.status === 429) HostRateLimiter.note429(url, e.retryAfterMs); // R3-2：429 暂停该 host 桶
        noteNot403();
      }
      throw e;
    }
  }

  async function image(url, { cookieHeader, referer } = {}) {
    await limiter.acquire(url);
    try {
      const r = await attempt(async () => {
        await ssrfGate(url); // F-02 协同（C-5）
        const cookie = cookieHeader || await pickCookieFor(url); // F-08：图片无会话 cookie 时回落账号矩阵
        const headers = { 'User-Agent': settings.userAgent, Accept: 'image/*,*/*' };
        if (cookie) headers.Cookie = cookie;
        if (referer) headers.Referer = referer;
        return await fetchWithDeadline(url, { headers, timeoutMs: params.requestTimeoutMs, label: `图片 ${url}` });
      }, { retries: params.retries, retryBaseMs: params.retryBaseMs, label: `图片 ${url}`, budget: new RetryBudget() });
      noteNot403();
      HostRateLimiter.noteOk(url); // R3-2：成功即归零该 host 的 429 连发计数
      return r;
    } catch (e) {
      if (e?.status === 403) note403(url);
      else {
        if (e?.status === 429) HostRateLimiter.note429(url, e.retryAfterMs); // R3-2：429 暂停该 host 桶
        noteNot403();
      }
      throw e;
    }
  }

  return { get, binary, image };
}

// StageStats 旁路计数：pipeline 是单元级跳过/失败计数的唯一责任方（adapter 的阶段实现失败须 throw，不得自吞自计——
// 见 runStages 内注释；stats() 必须返回 adapter 内部活对象，pipeline 直接在其上累加，finalize 以同一对象落 manifest）
function bumpStats(adapter, patch) {
  try {
    const s = adapter.stats?.();
    if (!s) return;
    for (const [k, v] of Object.entries(patch)) s[k] = (Number(s[k]) || 0) + v;
  } catch { /* stats 实现异常不致挂流水线 */ }
}

// 在 ctx 上同步累积权威 loop 级计数（additive：stats() 依赖 ALS 作用域的 adapter——如 ⑥ 的 statsAccessor——
// 在脱离 channel.run 直调 runStages 的场景取不到本次运行对象；ctx.stageStats 提供无作用域依赖的对照源）
function bumpCtxStats(ctx, patch) {
  const s = (ctx.stageStats ??= { files: 0, bytes: 0, failures: 0, skippedByUrl: 0, skippedExists: 0, emptyContents: 0, http403: 0, http404: 0, chapN: 0, chapTotal: 0, failedUnits: [] });
  for (const [k, v] of Object.entries(patch)) s[k] = (Number(s[k]) || 0) + v;
}

function pushFailedUnit(adapter, ctx, unit, err) {
  const entry = {
    key: unit?.key, url: unit?.url || '', name: unit?.name || '',
    sectionIdx: unit?.sectionIdx, chapterIdx: unit?.chapterIdx,
    reason: String(err?.message || err),
  };
  try {
    const s = adapter.stats?.();
    if (s) (s.failedUnits ??= []).push(entry);
  } catch { /* 同上 */ }
  try { (ctx.stageStats ??= { failedUnits: [] }).failedUnits.push(entry); } catch { /* ignore */ }
}

// 缺省 emit：直连 log.*（进度走 log.progress(i,n,msg)，payload 经 log.mjs 广播后由 EventBuffer 捕获入库）
function defaultEmit(level, msg, data) {
  if (level === 'progress' && data && Number.isFinite(data.i) && Number.isFinite(data.n)) { log.progress(data.i, data.n, msg); return; }
  const fn = typeof log[level] === 'function' ? log[level] : log.info;
  fn(msg);
}

// ===== RunCtx 构造（§4.5 createRunCtx 导出契约；供测试/高级用法）=====
// 进程级共享限流门（P2：403 半速跨 run 持久）：返回一个「委托给进程级注册表」的门实例——
// 它自己一只桶都不建，acquire/forHost 全部转交 HostRateLimiter.forHost(host) 的共享实例，
// 于是本 run 的 http 取令牌与 note403 的 halve() 落在同一只桶上，403 半速才真正跨 run 生效。
// （早期版本这里 new HostRateLimiter() 又建了私有 buckets，halve 落在注册表桶上而 acquire 落在私有桶上，
// 半速实际是空操作。）
// 本次 params 的速率/容量经 HostRateLimiter.setDefaults 记为「尚未建桶 host」的兜底 defaults；
// 已存在的桶（含已被 halve 降速的）不重建、速率不被覆盖回满速。
function makeSharedLimiter({ ratePerMinute = 120, burst = 5 } = {}) {
  HostRateLimiter.setDefaults({ ratePerMinute, burst });
  return new HostRateLimiterShared();
}

// 委托门：形态与 HostRateLimiter 一致（defaults/buckets/forHost/acquire），
// 但 forHost 与 acquire 均转发到进程级注册表，使共享桶的 halve() 对本 run 的 http 立即可见。
// buckets 为空 Map：本门不持有任何桶，纯委托（观察面见 HostRateLimiter.forHost().buckets）。
class HostRateLimiterShared {
  constructor() {
    this.defaults = { ...HostRateLimiter.sharedDefaults() };
    this.buckets = new Map();
  }
  forHost(hostname) { return HostRateLimiter.forHost(hostname).forHost(hostname); }
  async acquire(url) {
    let host = '';
    try { host = new URL(String(url)).hostname; } catch { return; } // 非法 URL 不限流（上游已校验）
    await HostRateLimiter.forHost(host).forHost(host).take();
  }
}

export function createRunCtx(adapter, opts = {}) {
  // params 合成：显式传入（管理台/引擎路径，manager 经 resolveParams 已完成分层）→ 补齐 CODE_DEFAULTS；
  // 缺省（CLI/fixture/bench --core）→ 纯内存合成，不触库、不限流（ratePerMinute/burst = Infinity，§14.1 基线可比红线）
  const params = opts.params
    ? { ...CODE_DEFAULTS, ...opts.params }
    : {
        ...CODE_DEFAULTS,
        concurrency: settings.concurrency,
        requestTimeoutMs: settings.requestTimeout,
        ratePerMinute: Infinity,
        rateBurst: Infinity,
      };
  // 浏览器池上限：进程级单例，跟随最近一次 run 的参数（单管理员场景即全局配置/任务覆盖值）
  setBrowserPoolSize(Math.max(1, Math.min(Number(params.browserPoolSize) || 1, 8)));
  // 限流门：P2 修复——无限流需求（CLI/bench 零库路径，ratePerMinute=Infinity）仍用本 run 私有实例；
  // 有限流需求（引擎路径）改用进程级注册表（HostRateLimiter.forHost），使 403 半速等状态跨 run 保留。
  // 共享实例的桶按本次 params 兜底 defaults 建立，但已存在桶（含已 halve 的速率）不被重建覆写。
  // A-24：ratePerMinute=0 统一为「不限流」（与 settings 层约定一致）——0 与 Infinity 同走私有无限流
  // 实例（TokenBucket 对 <=0 恒放行），不再掉进共享注册表的 120 兜底（0 此前经 setDefaults 的 r>0
  // 门槛被丢弃，注册表兜底残留上一次有效 defaults，速率随历史 run 漂移）。
  const unlimited = !Number.isFinite(params.ratePerMinute) || params.ratePerMinute <= 0;
  const limiter = unlimited
    ? new HostRateLimiter({ ratePerMinute: params.ratePerMinute, burst: params.rateBurst }) // Infinity/0 原样传入：TokenBucket 对两者恒放行
    : makeSharedLimiter({ ratePerMinute: params.ratePerMinute, burst: params.rateBurst });
  const ctx = {
    // T09：站点段经 fitPathBudget 预算收缩（下游栏目/章节未定段按 FIT_LEVEL_RESERVE 预留计入）——
    // 长产物根 + 长中文站名的 join 总长不再顶破 Windows MAX_PATH(260) 导致落盘 ENAMETOOLONG
    sd: join(resolve(opts.outputDir || '.'), fitPathBudget({
      base: resolve(opts.outputDir || '.'),
      site: siteDirName(opts.idx || 1, opts.siteName || 'site'),
    }).site),
    // additive 透传（§4.5 typedef 之外的超集字段；通道 plan/finalize 需要按原文取 siteName/url/idx/outputDir）
    url: opts.decision?.url || opts.finalUrl,
    siteName: opts.siteName,
    idx: opts.idx || 1,
    outputDir: resolve(opts.outputDir || '.'),
    // T09：栏目段预算收缩（base=ctx.sd 全路径，下游章节段按预留计入；与 prepare/store/record 的
    // dest 组装同源，账本/exists 判定一致性不受影响——同一 unit 的 sdirOf 输入恒定输出恒定）
    sdirOf: (sectionIdx, sectionName) => join(ctx.sd, fitPathBudget({
      base: ctx.sd,
      section: sectionDirName(sectionIdx, sectionName),
    }).section),
    assetsDirOf: (sdir) => join(sdir, 'assets'),
    params,
    needsBrowser: !!opts.needsBrowser,
    noImages: !!opts.noImages,
    fetchedAt: new Date().toISOString(),
    decision: opts.decision || {},
    // P05（borrow:firecrawl）：归一感知 Set 包装——add/has 双向经 normalizeUrl+变体排列归一，
    // 同页 www/非 www、http/https、index.html、尾斜杠拼写变体归并为同一去重键；siteCrawl 原串
    // 调用点（seenUrls.has(loc)/add(loc)）零改动自动获得变体归并
    seenUrls: new NormalizedUrlSet(), // 进程内跨 unit URL 去重（pipeline 创建并持有）
    forceUrls: new Set(Array.isArray(params.forceUrls) ? params.forceUrls : []),  // 补抓精确清单（§9.4，prepare 必须放行）
    forceAll: params.forceAll === true,
    sharedDedupe: newDedupeMap(),  // 目标级共享图片去重（§10.3）
    http: buildFetchCtx({ params, limiter }),
    emit: opts.emit || defaultEmit,
    cancelled: opts.cancelled || (() => false),  // 协停检查点（R8：单元循环边界响应）
    stageStats: { files: 0, bytes: 0, failures: 0, skippedByUrl: 0, skippedExists: 0, emptyContents: 0, http403: 0, http404: 0, chapN: 0, chapTotal: 0, failedUnits: [] }, // additive：驱动的权威 loop 级计数（无 ALS 依赖对照源）
    tempDirs: [],               // 通道 plan 期登记的临时目录/文件（_src/_kb/归档本体）；runStages 结束（含异常/协停）统一清理
    ledgerWipe: false,          // plan 返回 bulk.ledgerWipe 后由 runStages 置位（kb/repo 忽略账本）
  };
  return ctx;
}

// ===== 通用通道执行驱动（§4.5 runStages 导出契约）=====
// 执行序：adapter.plan → adapter.storeToc → 单元循环（seq 顺序分派，执行顺序可乱、编号不可乱 §10.3）
//         每 unit：prepare → [skip 则计数照旧口径] → download → convert → store → record → emit progress
//           （R8 协停：领取前与 prepare/download/convert 各边界检查 ctx.cancelled()，命中即弃单元退出；在途请求不打断）
//         → adapter.finalize -> manifest。异常：单 unit 失败记 failures++ 并继续（对齐现三处循环行为）。
// 数字口径冻结（§14.3）：files 含 exists/账本跳过项；api chapters=chapN；siteCrawl chapters=chapTotal；failures 每失败单元恰 +1
// @returns {Promise<Manifest>} runStages 自身不触库（事件入库由调用方经 log 上下文与 EventBuffer 完成）
export async function runStages(adapter, opts = {}) {
  for (const m of ['plan', 'storeToc', 'prepare', 'download', 'convert', 'store', 'record', 'finalize']) {
    if (typeof adapter?.[m] !== 'function') throw new Error(`StageAdapter 缺少 ${m} 实现（channel=${adapter?.channel || '?'}）`);
  }
  const ctx = createRunCtx(adapter, opts);
  // [plan] 允许网络 I/O（必须经 ctx.http）但禁止写业务产物（只能写 _src/_kb 等临时目录）
  const planCtx = {
    url: opts.decision?.url || opts.finalUrl,
    decision: opts.decision,
    reconReport: opts.reconReport,
    indexHtml: opts.indexHtml,
    needsBrowser: ctx.needsBrowser,
    params: ctx.params,
    settings,
    http: ctx.http,
    tempDirs: ctx.tempDirs, // 同一数组引用：通道在 plan 期 push 临时目录，runStages 在 finally 统一清理
    cancelled: ctx.cancelled, // 协停查询（R8）：plan 阶段长循环（如 api 通道 planTreeLike 递归遍历）据此响应取消
  };
  let manifest = null;
  try {
    const plan = await adapter.plan(planCtx);
    ctx.ledgerWipe = plan?.bulk?.ledgerWipe === true;
    if (Array.isArray(plan?.anomalies)) {
      for (const a of plan.anomalies) ctx.emit('warn', `plan 异常：${a.type}${a.msg ? ` ${a.msg}` : ''}`);
    }
    // [storeToc] 00_栏目目录.md 唯一写入方（编号顺序冻结）
    await adapter.storeToc(plan, ctx);
    // 单元循环：N 个 worker（params.concurrency）消费同一单元队列；seq 冻结分派
    const units = [...(plan?.units || [])].sort((a, b) => (Number(a?.seq) || 0) - (Number(b?.seq) || 0));
    const total = units.length;
    const workerN = Math.max(1, Math.min(Number(ctx.params.concurrency) || 1, total || 1));
    let next = 0;
    let finished = 0;
    const worker = async () => {
      while (true) {
        if (ctx.cancelled()) return; // 协停检查点：单元边界（R8）——领取前响应；已领取单元在各阶段边界响应（见下）
        const i = next++;
        if (i >= total) return;
        const unit = units[i];
        try {
          const prep = await adapter.prepare(unit, ctx);
          if (ctx.cancelled()) return; // 协停检查点（R8）：prepare 后——被取消的单元不执行下载
          if (prep?.action === 'skip') {
            // 幂等跳过计数（沿用现口径 §14.3.1：files 含跳过；skippedByUrl=账本跳过无落盘、skippedExists=盘上已有）
            const patch = prep.reason === 'downloaded_url' ? { files: 1, skippedByUrl: 1 } : { files: 1, skippedExists: 1 };
            bumpStats(adapter, patch);
            bumpCtxStats(ctx, patch);
          } else {
            const raw = await adapter.download(unit, ctx);
            if (ctx.cancelled()) return; // 协停检查点（R8）：在途下载已自然结束——半途单元丢弃，不再转换/落盘
            const doc = await adapter.convert(unit, raw, ctx);
            if (ctx.cancelled()) return; // 协停检查点（R8）：转换后不再写盘
            // P15 转换保真门禁（T05）：convert→store 之间比对源 HTML 与产物 markdown（字数损失/代码块守恒/
            // 表格守恒）。非页面类通道（raw/doc 无 html+markdown 字符串对）返回 null 零动作；超阈值不阻断整任务：
            // ERROR 记 warn、WARN 记 dim，计数进 stageStats（fidelityWarns/fidelityErrors）供完整性观测。
            try {
              const fid = checkContentFidelity({ html: raw?.html, markdown: doc?.markdown });
              if (fid && fid.level !== 'ok') {
                bumpCtxStats(ctx, fid.level === 'error' ? { fidelityErrors: 1 } : { fidelityWarns: 1 });
                ctx.emit(fid.level === 'error' ? 'warn' : 'dim',
                  `转换保真${fid.level === 'error' ? '异常' : '警示'} ${unit?.name || unit?.key || ''}：${fid.reasons.join('；')}`);
              }
            } catch { /* 保真校验自身异常不影响主链路 */ }
            const out = await adapter.store(unit, doc, ctx);
            // store→record 之间不设检查点：record 为瞬时本地台账追加，完成它保证 URL 账本一致（避免日后补抓重复下载）
            await adapter.record(unit, out || {}, ctx);
          }
        } catch (e) {
          // 单元失败：failures++ 并继续（pipeline 唯一计数点——通道阶段实现失败必须 throw，
          // 不得自行吞错计数，否则违反 §14.3.1「每失败单元恰 +1」造成双计/漏计）
          bumpStats(adapter, { failures: 1 });
          bumpCtxStats(ctx, { failures: 1 });
          pushFailedUnit(adapter, ctx, unit, e);
          ctx.emit('err', `章节失败 ${unit?.name || unit?.key || ''}：${e?.message || e}`);
        }
        finished++;
        ctx.emit('progress', `章节进度 ${finished}/${total}`, { i: finished, n: total });
      }
    };
    await Promise.all(Array.from({ length: workerN }, () => worker()));
    // [finalize] newManifest + bump + anomalies（阈值公式冻结 §14.3）+ additive stats → manifest
    manifest = await adapter.finalize(ctx);
    return manifest;
  } finally {
    // 临时目录清理（安全加固 A4）：_src/_kb 与归档本体是「完整解包内容」，含 .md 之外的全部文件
    // （.env、配置、私钥等）。产物 tar.gz 直链打包的是整个站点目录（download.routes.mjs tar.c(['.'])），
    // 留着它们等于把原始仓库内容随 24h 直链分发。finally 保证异常/协停路径同样清理。
    await cleanupTempDirs(ctx);
  }
}

// 清理通道登记的临时目录/文件（best-effort：单条失败只 warn，不阻断 run 结果向上传递）
async function cleanupTempDirs(ctx) {
  const items = Array.isArray(ctx?.tempDirs) ? ctx.tempDirs : [];
  if (!items.length) return;
  const { rm } = await import('node:fs/promises');
  for (const p of items) {
    try { await rm(p, { recursive: true, force: true }); } catch (e) {
      try { ctx.emit?.('warn', `临时目录清理失败（已保留，含原始解包内容）：${p} — ${e?.message || e}`); } catch { /* emit 不可用不阻断 */ }
    }
  }
}
