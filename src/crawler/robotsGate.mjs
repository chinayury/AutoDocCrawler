// robots.txt 接线层（纯解析 robotsTxt.mjs 与网络层 httpInfra 之间的桥）：
//   · run 作用域（withRobotsScope）：一次目标运行内有效——按 host 抓取 robots.txt（timedFetch 现有入口，
//     超时 + 响应体 64KB 截断），结果缓存于作用域（Map<host, entry>），任务级有效；off 模式不建作用域，
//     完全不请求、零事件；当前链已有作用域时内层挂载为 no-op（嵌套防御，外层优先）。
//   · 作用域隔离（A-01）：不再进程级单槽（原 beginRobotsScope 单槽使多目标并发时后续 run 拿 no-op、
//     串扰首个 run 的缓存与 mode，且首个 run 结束后在跑的 run 全部跳过 robots 评估）——改为
//     AsyncLocalStorage 挂载（与 channels/base.mjs 的 runScope 同机制）：每个 run 在自己的异步链上
//     挂载本 run 作用域，同链内全部 fetch（含嵌套 await/worker）评估命中本 run 的缓存与 mode；
//     并发 run 各自的链互不可见，run 结束只摘除本 run 的登记。RUN_SCOPES 为进程级登记观测面。
//   · robotsEnforceGuard：每次站点 fetch 的评估点（httpInfra.timedFetch 逐跳 + fetchHtmlRendered page.goto 前 +
//     recon.detectApiViaBrowser 入口）——log 模式仅记事件不改变行为；enforce 命中禁止即抛 RobotsBlockedError
//     （nonRetryable，不触发重试风暴）。事件经 log.* 落 task_events（消息以 robots_skip/robots_unavailable
//     为类型前缀），同 host 同规则只记首次（防刷屏）。
//   · getRobotsInfo：sitemap 发现（siteCrawl.plan）取 robots.txt 的 Sitemap: 行——log/enforce 作用域内复用
//     本次 run 缓存；off（无作用域）按「off 完全不请求」语义返回 skipped，由调用方回退常见路径探测。
// 模式解析（resolveRobotsMode）：任务参数 robotsMode > 全局配置 robotsMode > 'log'（默认仅记录，零行为回归）。
// 作用域只由站点抓取链路激活（recon + siteCrawl 通道）；api/kb/repo 三通道不激活 → 本模块全部检查为 no-op。
import { AsyncLocalStorage } from 'node:async_hooks';
import { settings } from '../config/config.mjs';
import { getConfigRaw } from '../config/configStore.mjs';
import { log } from '../core/log.mjs';
import { parseRobots, evaluate } from './robotsTxt.mjs';
import { timedFetch, readCapped } from './httpInfra.mjs';
import { HostRateLimiter } from '../engine/queue.mjs'; // R3-2：crawl-delay 节律钟落点（无环：queue 不依赖本模块）

export const ROBOTS_MODES = ['log', 'enforce', 'off'];
const ROBOTS_MAX_BYTES = 64 * 1024;           // 响应体截断上限（64KB，故障/恶意响应不撑内存）
const ROBOTS_TIMEOUT_CAP_MS = 10000;          // robots.txt 抓取超时上限（取 settings.requestTimeout 与此值较小者）

// enforce 拦截错误：nonRetryable=true（pipeline.attempt 不重试；manager.isRetryableError 同口径判不可重试）
export class RobotsBlockedError extends Error {
  constructor(url, rule) {
    super(`robots.txt 禁止抓取（mode=enforce）：${url} 命中 Disallow「${rule ?? '(空)'}」`);
    this.name = 'RobotsBlockedError';
    this.url = url;
    this.rule = rule ?? null;
    this.nonRetryable = true;
  }
}

function validMode(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return ROBOTS_MODES.includes(s) ? s : null;
}

// 模式解析：显式值（任务参数）优先，其次全局配置，缺省 'log'（默认仅记录，行为零回归）
export function resolveRobotsMode(explicit) {
  const v = validMode(explicit);
  if (v) return v;
  try {
    const g = validMode(getConfigRaw().robotsMode);
    if (g) return g;
  } catch { /* 配置缺席：走默认 */ }
  return 'log';
}

// ===== run 作用域（A-01 并发隔离）=====
// AsyncLocalStorage 挂载（仿 base.mjs runScope 机制）：评估点从当前异步链取作用域——并发 run 各自的链
// 互不可见，不存在「后启动 run 覆盖先启动 run」或「先结束 run 摘掉别人的作用域」。
const scopeStorage = new AsyncLocalStorage();
const RUN_SCOPES = new Map(); // token -> scope（进程级登记观测面：当前存活的 run 作用域，供测试/排查）
let RUN_SEQ = 0;

// 在 fn 执行期间挂载一次目标运行的 robots 作用域；返回 fn 的返回值（Promise 或同步值）。
//   active=false（api/kb/repo 等非站点通道）：不挂载；当前链已有作用域：内层 no-op（外层优先）；
//   off：不建作用域（完全不请求 robots.txt、零事件）。runId 仅作登记观测标识（base.runStageAdapter 传入）。
// T16①（bug/low 修复）：fn 同步抛错时（当前生产调用方均为 async，风险集中在测试/未来调用方），
// 登记同样必须摘除——scopeStorage.run 包 try/catch，同步异常路径先 RUN_SCOPES.delete(token) 再 rethrow，
// 长驻 admin 进程的进程级登记不再逐次泄漏。
export function withRobotsScope({ mode, runId, active = true } = {}, fn) {
  if (typeof fn !== 'function') throw new Error('withRobotsScope: fn 必须为函数');
  if (!active || scopeStorage.getStore()) return fn();
  const m = resolveRobotsMode(mode);
  if (m === 'off') return fn();
  const scope = { mode: m, robots: new Map(), inflight: new Map(), logged: new Set(), runId: runId ?? null };
  const token = { seq: ++RUN_SEQ, runId: scope.runId };
  RUN_SCOPES.set(token, scope);
  const done = () => { RUN_SCOPES.delete(token); }; // 只摘除本 run 的登记，不触碰并发 run 的作用域
  // 注意：不再额外包一层 async 箭头（A-01 实测：嵌套 async 包裹会在 Windows 上与 process.exit 竞态触发
  // libuv 的 uv_async 句柄收殓断言）。scopeStorage.run 只包住 fn 的同步首段，async fn 的后续续体天然
  // 继承同一 store（与 base.runScope 的既有用法同形）；登记摘除挂在返回 Promise 的 finally 上。
  let ret;
  try {
    ret = scopeStorage.run(scope, fn);
  } catch (e) {
    done(); // 同步抛错：先摘登记再 rethrow（长驻进程泄漏修复）
    throw e;
  }
  if (ret && typeof ret.then === 'function') ret.then(done, done);
  else done();
  return ret;
}

// 进程级登记观测面（导出仅供单测/排查，T16① 验收：同步抛错后 RUN_SCOPES 无残留）
export function activeRobotsScopeCount() {
  return RUN_SCOPES.size;
}

// 事件去重记账（同 key 只记首次）：回调异常吞掉，不影响主流程
function noteOnce(scope, key, fn) {
  if (scope.logged.has(key)) return;
  scope.logged.add(key);
  try { fn(); } catch { /* 日志失败不致命 */ }
}

// 取某 host 的 robots 条目（缓存 + 在途去重）：4xx=无限制；5xx/网络错误=error；2xx/3xx=解析文本
async function entryFor(scope, origin, host) {
  const hit = scope.robots.get(host);
  if (hit) return hit;
  const pending = scope.inflight.get(host);
  if (pending) return pending;
  const p = (async () => {
    const entry = { kind: 'error', status: 0, parsed: null };
    try {
      const r = await timedFetch(`${origin}/robots.txt`, {
        method: 'GET',
        timeout: Math.min(Number(settings.requestTimeout) > 0 ? Number(settings.requestTimeout) : 20000, ROBOTS_TIMEOUT_CAP_MS),
        accept: 'text/plain,*/*',
        robotsBypass: true, // 自取 robots.txt 不再过 robots 门（防递归）；SSRF 闸照常生效
      });
      entry.status = r.status;
      if (r.status >= 400 && r.status < 500) entry.kind = 'unrestricted'; // 4xx：视为无限制
      else if (r.status >= 500) entry.kind = 'error';                     // 5xx：enforce 禁止 / log 仅记录
      else {
        const { buffer } = await readCapped(r, ROBOTS_MAX_BYTES);         // 64KB 截断
        entry.kind = 'ok';
        entry.parsed = parseRobots(buffer.toString('utf8'));
      }
    } catch { entry.kind = 'error'; entry.status = 0; }                    // 网络错误/超时：同 5xx 语义
    scope.robots.set(host, entry);
    scope.inflight.delete(host);
    return entry;
  })();
  scope.inflight.set(host, p);
  return p;
}

// 单点评估（无作用域 = no-op；off 不建作用域故同样 no-op）：
//   命中禁止 → log 模式记 dim 事件后放行；enforce 模式记 warn 事件（同 host 同规则首次）后抛 RobotsBlockedError。
//   robots.txt 5xx/网络错误 → enforce 视为禁止（抛错）；log 仅记事件。4xx → 无限制放行。
export async function robotsEnforceGuard(url, phase = '') {
  const scope = scopeStorage.getStore();
  if (!scope) return;
  const s = String(url ?? '');
  let host = '', origin = '';
  try {
    const u = new URL(s);
    host = u.hostname.toLowerCase();
    origin = u.origin;
  } catch { return; } // 非法 URL：交由 SSRF 闸/调用方处理，本门不拦
  if (!host) return;
  const entry = await entryFor(scope, origin, host);
  const ph = phase ? `，${phase}` : '';
  if (entry.kind === 'ok') {
    const r = evaluate(entry.parsed, s, settings.userAgent); // agent 取运行时 UA（无匹配组自然回退 '*'）
    // R3-2（borrow:Crawlee 双时钟借鉴，additive）：crawl-delay 节律钟仅在 enforce 模式激活
    //（log 模式保持「仅记录、零行为回归」；off 无作用域不评估）。命中组（含 '*' 回退）声明的
    // crawl-delay 设为该 host 桶的两次放行最小间隔下限；同 host 同值只记首次。
    if (scope.mode === 'enforce' && r.crawlDelay != null) {
      noteOnce(scope, `cd\u0000${host}`, () => {
        try {
          HostRateLimiter.applyCrawlDelay(s, r.crawlDelay);
          log.info(`robots_crawl_delay: ${host} 声明 crawl-delay ${r.crawlDelay}s，已设为该 host 请求最小间隔（mode=enforce）`);
        } catch { /* 礼貌钟失败不致命 */ }
      });
    }
    if (r.allowed) return;
    if (scope.mode === 'enforce') {
      noteOnce(scope, `skip\u0000${host}\u0000${r.rule}`,
        () => log.warn(`robots_skip: ${s} 命中 robots.txt Disallow「${r.rule || '(空)'}」，已跳过（mode=enforce${ph}）`));
      throw new RobotsBlockedError(s, r.rule);
    }
    noteOnce(scope, `log\u0000${host}\u0000${r.rule}`,
      () => log.dim(`robots_skip: ${s} 命中 robots.txt Disallow「${r.rule || '(空)'}」（mode=log，仅记录不拦截${ph}）`));
    return;
  }
  if (entry.kind === 'error') {
    const desc = entry.status ? `HTTP ${entry.status}` : '请求失败/超时';
    if (scope.mode === 'enforce') {
      noteOnce(scope, `err\u0000${host}`,
        () => log.warn(`robots_skip: ${s} robots.txt ${desc}，enforce 模式按禁止处理${ph}`));
      throw new RobotsBlockedError(s, '(robots.txt 不可得)');
    }
    noteOnce(scope, `err\u0000${host}`,
      () => log.dim(`robots_unavailable: ${host} robots.txt ${desc}（mode=log，仅记录不拦截）`));
  }
  // unrestricted / 其他：放行
}

// sitemap 发现的数据源接口（siteCrawl.plan 消费）：返回 { kind, status, sitemaps }。
//   log/enforce 作用域内复用本次 run 的 robots 缓存（不重复抓取）；off（无作用域）按
//   「off 模式完全不请求」语义返回 skipped，调用方回退常见 /sitemap.xml 等路径探测。
export async function getRobotsInfo(origin) {
  const scope = scopeStorage.getStore();
  if (!scope) return { kind: 'skipped', status: 0, sitemaps: [] };
  const base = String(origin ?? '').replace(/\/+$/, '');
  let host = '';
  try { host = new URL(base).hostname.toLowerCase(); } catch { return { kind: 'skipped', status: 0, sitemaps: [] }; }
  if (!host) return { kind: 'skipped', status: 0, sitemaps: [] };
  const entry = await entryFor(scope, base, host);
  return {
    kind: entry.kind,
    status: entry.status,
    sitemaps: Array.isArray(entry.parsed?.sitemaps) ? entry.parsed.sitemaps : [],
  };
}
