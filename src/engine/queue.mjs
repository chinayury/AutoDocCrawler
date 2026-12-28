// 任务引擎 · 队列与并发基建（spec §4.3b）
// 目标领取循环（DB 驱动 + 租约）/ 每 host 令牌桶限流（§10.1）/ 事件批量缓冲（§13.3）
// 契约：导出签名冻结；DB 操作一律走 store 类型化访问器（动态 import——DB 模块缺席不炸本模块加载，
// 首次触库时才暴露错误，交给调用方降级：adminServer D3 / bench taskAvailable:false）
import { AsyncLocalStorage } from 'node:async_hooks';
import { log, subscribe } from '../core/log.mjs';
import { settings } from '../config/config.mjs';
import { getConfigRaw } from '../config/configStore.mjs';
import { safeJsonParse } from '../core/naming.mjs'; // Q1 收敛：JSON 安全解析单一出处（原本文件内本地副本已删除）

// ===== 日志任务上下文（等价 spec §4.8 withLogContext 的职责，落点在本模块以避免改 log.mjs）=====
// manager 执行目标时以 logContext.run({taskId, targetId}, fn) 包裹执行体：包裹期内任意深层的 log.* 调用
// （orchestrator/channel/pipeline）在 EventBuffer 订阅回调里均可取回任务上下文 → 落 task_events。
// 若 log.mjs（spec §5 归 ②）后续补上 withLogContext 并把 taskId 附加进 emit payload，
// EventBuffer 优先读 payload.taskId，本机制自动退居二线（见 EventBuffer.subscribeGlobal）。
export const logContext = new AsyncLocalStorage();
export function getLogContext() { return logContext.getStore() || {}; }

// ===== 代码默认参数（spec §11.1 白名单默认值；单管理员模型参数链的合成基底，其上为全局 tunables 与任务/目标覆盖）=====
export const CODE_DEFAULTS = Object.freeze({
  concurrency: 4,          // 目标内章节级并发
  targetConcurrency: 2,    // 任务级目标并发
  retries: 2,              // 单元级重试次数
  retryBaseMs: 1000,       // 退避基数 ms
  requestTimeoutMs: 20000, // 单请求超时 ms
  ratePerMinute: 120,      // 每 host 令牌桶速率
  rateBurst: 5,            // 桶容量
  batchSize: 100,          // 事件缓冲批量（进程级）
  flushIntervalMs: 500,    // 缓冲冲刷间隔（进程级）
  noImages: false,
  secretsScan: true,    // 产物落盘前凭据形态扫描（A4；repo/kb 文件型通道生效，误报可按任务关闭）
  rearchiveIntervalMs: 0, // 周期重新归档间隔（A5；0=不周期，>0 时目标完成即登记下次重跑时刻）
  maxDepth: 5,
  browserPoolSize: 1,
  integrityMaxAgeDays: 30,
  probeCacheTtlMs: 300000, // recon HEAD 缓存 TTL（进程级）
  robotsMode: 'log',       // robots.txt 遵循模式（仅站点抓取链路；log 仅记录 | enforce 拦截 | off 不请求）
  paginationBudget: 100,   // 列表页分页自动展开预算（siteCrawl.plan；0=关闭）
});

// safeJsonParse 已收敛至 core/naming.mjs（Q1）；本文件顶部导入，行为逐字节一致
const sleep = (ms) => new Promise(r => { const t = setTimeout(r, ms); if (typeof t.unref === 'function') t.unref(); });

// ===== 全局默认参数层（单管理员模型）：config.mjs settings + configStore tunables → Params 白名单子集 =====
// 只映射白名单键、缺省键跳过（调用方以 CODE_DEFAULTS 兜底）；永不 throw（配置缺席静默退化）。
// 键名映射：retryMax→retries、rateLimitPerMin→ratePerMinute，其余同名（concurrency/requestTimeout 取 settings 运行时快照）
export function globalParams() {
  const out = {};
  const conc = Number(settings.concurrency);
  if (Number.isInteger(conc) && conc >= 1) out.concurrency = conc;
  const rt = Number(settings.requestTimeout);
  if (Number.isInteger(rt) && rt >= 1) out.requestTimeoutMs = rt;
  try {
    const c = getConfigRaw();
    const map = { retryMax: 'retries', rateLimitPerMin: 'ratePerMinute', rateBurst: 'rateBurst', batchSize: 'batchSize', flushIntervalMs: 'flushIntervalMs', browserPoolSize: 'browserPoolSize' };
    for (const [ck, name] of Object.entries(map)) {
      const n = Number(c?.[ck]);
      if (Number.isInteger(n) && n >= 0) out[name] = n;
    }
    // robots/sitemap/翻页接线：全局默认 tunables 进入参数链（任务/目标级 params 可覆盖）
    const pb = Number(c?.paginationBudget);
    if (Number.isInteger(pb) && pb >= 0) out.paginationBudget = pb; // 0=关闭（合法语义值）
    const rm = String(c?.robotsMode ?? '').trim().toLowerCase();
    if (['log', 'enforce', 'off'].includes(rm)) out.robotsMode = rm;
  } catch { /* configStore 缺席：仅 settings 层生效 */ }
  return out;
}

// ===== 每 host 令牌桶（§10.1；pipeline 的 ctx.http 唯一消费方）=====
// A-24：ratePerMinute=0 与 Infinity 同语义 =「不限流」（与 settings 层约定一致）——统一谓词
// isUnlimitedRate：非有限值或 <=0 恒放行。原实现 0 会建出「永不回填」的桶（take 永久等待），
// 且 halve() 会把 0 变成 Math.max(1, 0/2)=1（不限流被悄悄改成 1/分钟）。
const isUnlimitedRate = (r) => !Number.isFinite(r) || Number(r) <= 0;
export class TokenBucket {
  constructor({ ratePerMinute = 120, burst = 5 } = {}) {
    this.ratePerMinute = Number(ratePerMinute);
    this.burst = Math.max(1, Number(burst) || 1);
    this.tokens = this.burst;
    this.lastRefill = Date.now();
    this.waiters = []; // FIFO [{cost, resolve}]
    this.timer = null;
    // R3-2（borrow:Crawlee ThrottlingRequestManager 双时钟借鉴，additive）：令牌钟之外的
    // 两把「礼貌钟」——① 429 暂停钟（pauseUntil：源端限流时全桶暂停放行）；
    // ② robots crawl-delay 节律钟（minIntervalMs + lastTakeAt：两次放行最小间隔）。
    // 默认全零 = 不生效，既有行为逐字节不变；仅由 HostRateLimiter.note429/applyCrawlDelay 激活。
    this.pauseUntil = 0;
    this.consec429 = 0;
    this.lastTakeAt = 0;
    this.minIntervalMs = 0;
  }
  #refill() {
    if (isUnlimitedRate(this.ratePerMinute)) { this.tokens = this.burst; return; } // Infinity/0 = 不限流（CLI/bench 红线 + A-24 约定）
    const now = Date.now();
    const add = ((now - this.lastRefill) / 60000) * this.ratePerMinute;
    if (add > 0) { this.tokens = Math.min(this.burst, this.tokens + add); this.lastRefill = now; }
  }
  tryTake(cost = 1) {
    const now = Date.now();
    if (now < this.pauseUntil) return false; // R3-2 ①：429 暂停钟未到期，全桶不放行
    if (this.minIntervalMs > 0 && now - this.lastTakeAt < this.minIntervalMs) return false; // R3-2 ②：节律钟未到间隔
    if (isUnlimitedRate(this.ratePerMinute)) { this.lastTakeAt = now; return true; }
    this.#refill();
    if (this.tokens >= cost) { this.tokens -= cost; this.lastTakeAt = now; return true; }
    return false;
  }
  async take(cost = 1) { // 不足时等待（内部定时唤醒，unref 不拖住进程退出）
    if (this.tryTake(cost)) return;
    return new Promise((resolve) => {
      this.waiters.push({ cost, resolve });
      this.#scheduleWake();
    });
  }
  #scheduleWake() {
    if (this.timer || !this.waiters.length) return;
    const now = Date.now();
    // R3-2：唤醒时刻取三钟最晚——令牌钟（按桶速率补足）、429 暂停钟、crawl-delay 节律钟。
    // 不限流桶也可能被礼貌钟挡住（原实现对此直接 return，现按钟点排程）。
    const tokenNeed = isUnlimitedRate(this.ratePerMinute)
      ? 0
      : Math.max(1, Math.ceil(((this.waiters[0].cost - this.tokens) / this.ratePerMinute) * 60000));
    const pauseNeed = Math.max(0, this.pauseUntil - now);
    const gateNeed = this.minIntervalMs > 0 ? Math.max(0, this.lastTakeAt + this.minIntervalMs - now) : 0;
    const needMs = Math.max(tokenNeed, pauseNeed, gateNeed);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.#refill();
      while (this.waiters.length && this.tryTake(this.waiters[0].cost)) this.waiters.shift().resolve();
      if (this.waiters.length) this.#scheduleWake();
    }, needMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }
  halve() { if (!isUnlimitedRate(this.ratePerMinute)) this.ratePerMinute = Math.max(1, this.ratePerMinute / 2); } // A-24：不限流桶不降速

  // ===== R3-2 礼貌钟（borrow:Crawlee 双时钟借鉴；bucketFor 静态面经 HostRateLimiter 激活）=====
  // note429：源端限流反馈——Retry-After 秒数优先（夹取 1s..60s），缺省按连续 429 次数指数回退
  //   （2s×2^(k-1)，封顶 60s）；成功请求经 noteOk 归零，暂停钟不主动清除（到点自然放行）。
  // applyCrawlDelay：robots.txt crawl-delay 节律下限（秒 → 毫秒，夹取至 ≤1h；多次声明取更严者）。
  note429(retryAfterMs) {
    this.consec429 += 1;
    const ra = Number(retryAfterMs);
    const delay = Number.isFinite(ra) && ra > 0
      ? Math.min(60000, Math.max(1000, Math.round(ra)))
      : Math.min(60000, 2000 * (2 ** (this.consec429 - 1)));
    this.pauseUntil = Math.max(this.pauseUntil, Date.now() + delay);
    this.#scheduleWake();
  }
  noteOk() { this.consec429 = 0; }
  applyCrawlDelay(seconds) {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s <= 0) return;
    this.minIntervalMs = Math.min(3600000, Math.max(this.minIntervalMs, Math.round(s * 1000)));
  }
}

// ===== 按 host 限流门：懒建每 host 桶 =====
// F-19/P2（403 自动半速跨 run 持久）：原 pipeline.createRunCtx 每次 run 新建一个 HostRateLimiter，
// 桶（含 halve() 降速后的速率）随 run 结束即弃——403 密发半速只在单目标内有效，下一目标/下次 resume 又回满速。
// 现提供进程级注册表（按 hostname 分桶），halve() 的效果跨 run 保留。
// 静态方法 HostRateLimiter.forHost(host) 从注册表取该 host 的共享桶（首次访问时按默认参数建）；
// 既有实例构造与实例方法 forHost(hostname) 行为保持不变（旧调用方/测试不受影响）。
const HOST_LIMITER_REGISTRY = new Map(); // hostname -> HostRateLimiter（进程级共享注册表）
// 注册表新建实例的兜底 defaults：跟随最近一次带限速参数的 run（单管理员模型即全局配置/任务覆盖值）。
// 只影响「尚未建桶」的 host；已建成的桶（含被 halve() 降速的）带自己的 ratePerMinute，不受此处影响。
let HOST_LIMITER_DEFAULTS = { ratePerMinute: 120, burst: 5 };
// A-23：注册表空闲驱逐参数（与实例桶 #evictIdle 同口径：容量阈值 128、空闲 10 分钟、无等待者）
const HOST_REGISTRY_EVICT_MIN = 128;
const HOST_REGISTRY_IDLE_MS = 600000;
export class HostRateLimiter {
  constructor({ ratePerMinute = 120, burst, rateBurst } = {}) {
    // 兼容 burst/rateBurst 两种键名（pipeline 传 rateBurst，历史调用方传 burst）
    const cap = burst ?? rateBurst ?? 5;
    this.defaults = { ratePerMinute, burst: cap };
    this.buckets = new Map();
    this.lastUseAt = Date.now(); // A-23：实例级最近使用时刻（注册表空闲驱逐依据；forHost 每次触达刷新）
  }
  // 进程级共享实例（按 hostname）：所有 run 的限速状态（含 403 半速）在此跨 run 保留。
  // A-23：静态命中路径先做注册表空闲驱逐——共享路径下每 host 一实例、每实例仅 1 桶，实例层永不触发
  // 桶驱逐阈值，注册表只增不减；超阈值时删除「实例级与全部桶均空闲超时且无等待者」的条目
  // （限速参数可从 defaults 重建，无状态损失；活跃 host 的限流行为不受影响）。
  static forHost(host) {
    const key = String(host || '').toLowerCase() || '_';
    if (HOST_LIMITER_REGISTRY.size >= HOST_REGISTRY_EVICT_MIN) HostRateLimiter.#evictRegistryIdle();
    let inst = HOST_LIMITER_REGISTRY.get(key);
    if (!inst) { inst = new HostRateLimiter({ ...HOST_LIMITER_DEFAULTS }); HOST_LIMITER_REGISTRY.set(key, inst); }
    return inst;
  }
  static #evictRegistryIdle(now = Date.now()) {
    for (const [k, inst] of HOST_LIMITER_REGISTRY) {
      if (now - (inst.lastUseAt || 0) <= HOST_REGISTRY_IDLE_MS) continue;
      let busy = false;
      for (const b of inst.buckets.values()) {
        if ((b.waiters && b.waiters.length) || now - (b.lastUseAt || 0) <= HOST_REGISTRY_IDLE_MS) { busy = true; break; }
      }
      if (!busy) HOST_LIMITER_REGISTRY.delete(k);
    }
  }
  // 该 host 的共享令牌桶（不存在则按注册表实例 defaults 懒建）
  static bucketFor(host) { return HostRateLimiter.forHost(host).forHost(host); }

  // ===== R3-2 礼貌钟的进程级接线面（pipeline/robotsGate 消费）=====
  // 入参兼容 URL 串或 host 名；全部吞异常（限流状态属尽力而为的礼貌语义，不得掀翻抓取主链路）。
  static #hostOf(urlOrHost) {
    const s = String(urlOrHost ?? '').trim();
    if (!s) return '';
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) { try { return new URL(s).hostname.toLowerCase(); } catch { return ''; } }
    return s.toLowerCase();
  }
  static note429(urlOrHost, retryAfterMs) {
    const h = HostRateLimiter.#hostOf(urlOrHost);
    if (!h) return;
    try { HostRateLimiter.bucketFor(h).note429(retryAfterMs); } catch { /* 礼貌钟失败不致命 */ }
  }
  static noteOk(urlOrHost) {
    const h = HostRateLimiter.#hostOf(urlOrHost);
    if (!h) return;
    try { HostRateLimiter.bucketFor(h).noteOk(); } catch { /* 同上 */ }
  }
  static applyCrawlDelay(urlOrHost, seconds) {
    const h = HostRateLimiter.#hostOf(urlOrHost);
    if (!h) return;
    try { HostRateLimiter.bucketFor(h).applyCrawlDelay(seconds); } catch { /* 礼貌钟失败不致命 */ }
  }
  // 共享 defaults 读快照（供委托门暴露，pipeline.makeSharedLimiter 用）
  static sharedDefaults() { return { ...HOST_LIMITER_DEFAULTS }; }
  // 共享 defaults 写入：同步到模块级兜底 + 已存在注册表实例的 defaults。
  // 注意只改「建新桶时的兜底」，绝不重建既有桶——否则 halve() 后的速率会被覆盖回满速。
  // A-24：0 = 不限流，作为合法值写入（不再被 r>0 门槛丢弃导致兜底速率随上一次有效值漂移）。
  static setDefaults({ ratePerMinute, burst } = {}) {
    const r = Number(ratePerMinute);
    const b = Number(burst);
    if (Number.isFinite(r) && r >= 0) HOST_LIMITER_DEFAULTS.ratePerMinute = r;
    if (Number.isFinite(b) && b >= 1) HOST_LIMITER_DEFAULTS.burst = b;
    for (const inst of HOST_LIMITER_REGISTRY.values()) {
      if (Number.isFinite(r) && r >= 0) inst.defaults.ratePerMinute = r;
      if (Number.isFinite(b) && b >= 1) inst.defaults.burst = b;
    }
  }
  forHost(hostname) {
    this.lastUseAt = Date.now(); // A-23：实例触达（注册表空闲驱逐依据）
    let b = this.buckets.get(hostname);
    if (!b) {
      if (this.buckets.size >= 128) this.#evictIdle(); // F-40：懒驱逐空闲桶（防每 host 永驻内存单调增长）
      b = new TokenBucket(this.defaults);
      this.buckets.set(hostname, b);
    }
    b.lastUseAt = Date.now();
    return b;
  }
  // 空闲驱逐：10 分钟未使用且无等待者的桶直接丢弃（限速参数可从 defaults 重建，无状态损失）
  #evictIdle() {
    const now = Date.now();
    for (const [k, v] of this.buckets) {
      if (now - (v.lastUseAt || 0) > 600000 && !(v.waiters && v.waiters.length)) this.buckets.delete(k);
    }
  }
  async acquire(url) {
    let host = '';
    try { host = new URL(String(url)).hostname; } catch { return; } // 非法 URL 不限流（上游已校验）
    await this.forHost(host).take();
  }
}

// ===== 任务级调度器：目标领取循环 + 优先级 + 任务级并发上限（单管理员模型，无租户配额维度）=====
// manager 持有；不落库（库操作全部走 store.claimTarget）。admission 准入谓词由 manager 注入——
// 并发控制唯一权威在 manager，queue 不自持计数。
// 暂停冻结哨兵（F-14/C-2）唯一持有处：pause 把待领取目标 next_run_at 推到 now+PAUSE_HORIZON_MS（365 天），
// 「该行是否处于暂停冻结态」的判定阈值为 now+PAUSE_DETECT_MS（30 天）——合法退避
// （retryBaseMs*2^attempt，attempt≤10）不可能达到，误判面为零。
// 历史三处（manager/queue/reconcile）各自持有 + 注释同步，现收敛为本模块导出、其余一律 import 复用，
// 杜绝改值时漏同步导致 #defer/planResume 把冻结行当普通行解除（pause 被穿透/续跑挂起）。
export const PAUSE_HORIZON_MS = 365 * 24 * 3600 * 1000;
export const PAUSE_DETECT_MS = 30 * 24 * 3600 * 1000;
// 暂停冻结判定谓词（next_run_at 超远期 → true）。入参兼容 number/字符串/NULL。
export const isPauseFrozen = (nextRunAt, now = Date.now()) => Number(nextRunAt) > now + PAUSE_DETECT_MS;

// ===== P05 URL 变体归一（borrow:firecrawl normalizeURL/generateURLPermutations）=====
// 口径：小写 host、剥 www. 前缀、剥默认端口、http/https 归一、路径 /index.html(l)/index.php/尾斜杠 → 裸路径；
// query 保留原序原值；#/ 与 #!/ 开头的 hash 路由整体保留（SPA 路由是内容地址而非锚点），其余 hash 剥除。
// 非法/非 http(s) 输入（关键词、相对路径等）原样返回——不归一，保持原语义。
export function normalizeUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { return s; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return s;
  const hashRoute = /^#(\/|!\/)/.test(u.hash);
  u.hostname = u.hostname.toLowerCase();
  if (u.hostname.startsWith('www.')) u.hostname = u.hostname.slice(4);
  if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) u.port = '';
  if (!hashRoute) u.hash = '';
  let p = u.pathname;
  if (p.length > 1) {
    p = p.replace(/\/index\.(html?|php|aspx?|jsp)$/i, '/');
    while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  }
  u.pathname = p || '/';
  return u.href;
}

// 等价变体排列（firecrawl generateURLPermutations 口径）：www/非 www × http/https × index 文件/尾斜杠/裸路径
// 全排列逐个经 normalizeUrl 归一去重。返回确定性序（字典序升序）的规范形集合——任一等价变体生成的集合
// 相同，排序后首项（lockTarget，归一感知集合的存储/查询键）跨变体稳定，保证 add/has 双向同键。
export function urlVariants(raw) {
  const s = String(raw ?? '').trim();
  const seen = new Set();
  const add = (v) => { const n = normalizeUrl(v); if (n) seen.add(n); };
  add(s);
  let u;
  try { u = new URL(s); } catch { return [...seen].sort(); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return [...seen].sort();
  const bareHost = u.hostname.toLowerCase().replace(/^www\./, '');
  for (const scheme of ['http:', 'https:']) {
    for (const host of [bareHost, `www.${bareHost}`]) {
      for (const pathShape of [null, '/index.html', '/']) { // null=原路径形态；index 文件与尾斜杠两种退化形态
        try {
          const v = new URL(u.href);
          v.protocol = scheme;
          v.hostname = host;
          if (!/^#(\/|!\/)/.test(u.hash)) v.hash = '';
          if (pathShape !== null) v.pathname = (u.pathname.replace(/\/+$/, '') || '/') + pathShape;
          add(v.href);
        } catch { /* 单变体构造失败跳过 */ }
      }
    }
  }
  return [...seen].sort();
}

// 归一感知 Set 包装（pipeline ctx.seenUrls 的创建形态）：add/has 双向先经 normalizeUrl+变体排列归一再入/
// 查内部 Map——同页 4 类拼写变体（www/非 www、http/https、index.html、尾斜杠）归并为同一 lockTarget。
// 消费方（siteCrawl importFromSitemap/expandPagination/importFromFeeds 的原串 has/add）零改动自动获得变体
// 归并。护栏：包装 has 与 add 必须经同一 keyOf 归一函数——expandPagination（siteCrawl.mjs:193-194）依赖
// 「已规划分页页虽在 seenUrls 仍须展开」的 has 判重语义，同一函数保证同串 add 后 has 必命中（跨变体归并
// 只是额外增益，不改变既有单串语义）。
export class NormalizedUrlSet {
  #map = new Map(); // lockTarget（归一键）→ 首个 add 的原始串（保序，迭代面输出原始值）
  keyOf(v) { const vs = urlVariants(v); return vs.length ? vs[0] : String(v ?? ''); }
  add(v) { const k = this.keyOf(v); if (k !== '' && !this.#map.has(k)) this.#map.set(k, String(v ?? '')); return this; }
  has(v) { return this.#map.has(this.keyOf(v)); }
  get size() { return this.#map.size; }
  values() { return this.#map.values(); }
  [Symbol.iterator]() { return this.#map.values()[Symbol.iterator](); }
}
// P1 多任务饿死修复：同一轮内跳过「已达执行上限」的任务重试的次数上限。取 16 是为覆盖
// 「一个任务 targetConcurrency 被拒后仍有后续任务」的常见形态；每次重试只是一次 LIMIT 1 轻查询，
// 只有真的被拒才会发生，稳态下成本为零。
const MAX_CLAIM_ATTEMPTS = 16;

// 已领取目标的放回/放行（A-06③ 抽出为可测导出；runLoop 的两条 #defer 调用路径共用）。
// 竞态窗口复查：claimTarget 选中行（WHERE 父任务 queued/running）与 #defer 之间，父任务可能已被
// cancel 置 canceled——此时不得把行放回 pending：canceled 任务名下的 pending 行永远不会被领取，
// 只会成为僵尸行并占位 uq_targets_inflight 锁死同 URL。按取消语义落 canceled 并清租约
//（与 manager.#cancelClaimedTarget 同口径；任务已是终态，无需再收敛）。
// 其余情形沿用 P2 修复语义：区分「暂停冻结行」（只还租约保留超远期时刻）与「普通并发闸拒绝行」
// （nextRunAt=now+1000 放回 pending）。
// 其余情形沿用 P2 修复语义：区分「暂停冻结行」（只还租约保留超远期时刻）与「普通并发闸拒绝行」
// （nextRunAt=now+1000 放回 pending）。注意 frozen 分支判定用的是 claimed 行快照的 next_run_at，而
// claimTarget 的领取条件要求该值 <= now，故本分支实际不可达（纯防御）；「pause 之后才被领取」的竞态由
// manager.#onClaimed 的暂停闸统一收口（#pauseClaimedTarget 落 pending+哨兵），此处不再重复判断。
export async function deferClaimedTarget(target, store) {
  try {
    let parentStatus = '';
    try {
      const k = await store.getTask(String(target?.taskId ?? target?.task_id ?? ''));
      parentStatus = String(k?.status || '');
    } catch { /* 读失败按未知状态走普通放回（与旧行为一致） */ }
    if (parentStatus === 'canceled') {
      await store.updateTarget(target.id, { status: 'canceled', error: '任务被取消（协停）', leaseOwner: null, leaseExpiresAt: null });
      await store.releaseLease(target.id);
      return;
    }
    if (isPauseFrozen(target?.nextRunAt ?? target?.next_run_at)) {
      await store.releaseLease(target.id); // 只还租约，保留超远期时刻
    } else {
      await store.updateTarget(target.id, { status: 'pending', nextRunAt: Date.now() + 1000 });
      await store.releaseLease(target.id);
    }
  } catch { /* 尽力而为 */ }
}

export class TaskQueue {
  constructor({ pollIntervalMs = 300, workerId = 'w-default', leaseMs = 120000, retryBaseMs = 1000 } = {}) {
    this.pollIntervalMs = Math.max(20, Number(pollIntervalMs) || 300);
    this.workerId = workerId;
    this.leaseMs = leaseMs;
    this.retryBaseMs = retryBaseMs;
    this.wakeCount = 0;
    this.#wake = null; // 当前等待期的唤醒 resolver
  }
  #wake = null;
  enqueue() { // 唤醒信号：submit/resume 后立即触发一轮领取，免等 pollIntervalMs
    const w = this.#wake;
    this.#wake = null;
    if (w) { this.wakeCount++; w(); }
  }
  async #tick() {
    await new Promise((res) => {
      this.#wake = res;
      const t = setTimeout(res, this.pollIntervalMs);
      if (typeof t.unref === 'function') t.unref();
    });
  }
  async runLoop({ onTarget, shouldStop, admission }) {
    let claimFails = 0; // 连续领取失败计数（原实现裸 catch 静默吞错：DB 长期不可用时无任何线索，仅表现为「队列不动」）
    while (!shouldStop()) {
      let store = null;
      try { store = await import('../db/store.mjs'); } catch { await this.#tick(); continue; } // DB 缺席/抖动：等待重试
      try {
        // P1 修复（2026-10-15 收口三轮）多任务饿死：同一轮内最多尝试 MAX_CLAIM_ATTEMPTS 次领取，
        // 把「已达任务执行并发上限」的任务加入 skip 列表后重试，从而越过领先任务看到后续任务的行。
        // 上限取值 > 常见并发任务数即可，成本是每轮最多 N 次轻量查询（仅在确实被拒时才发生）。
        const skip = new Set();
        let dispatched = false;
        for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS && !dispatched; attempt++) {
          const claimed = await store.claimTarget({ workerId: this.workerId, leaseMs: this.leaseMs, skipTaskIds: [...skip] });
          if (!claimed) break; // 无更多可领行（含全部被 skip）：本轮结束
          claimFails = 0;
          let task = null;
          try { task = await store.getTask(claimed.taskId ?? claimed.task_id); } catch { /* 保持 null */ }
          if (!task || !['queued', 'running'].includes(task.status)) {
            await this.#defer(claimed, store); // 父任务状态门（claimTarget 已过滤，防御性双检）
            continue;
          }
          let ok = false;
          try { ok = await admission({ task, target: claimed }); } catch { ok = false; }
          if (!ok) {
            await this.#defer(claimed, store); // 准入不通过：next_run_at=now+1000 并 releaseLease（§4.3b/§12.1）
            skip.add(String(claimed.taskId ?? claimed.task_id)); // 本任务本轮已达执行上限，跳过它看下一个任务
            continue;
          }
          try { Promise.resolve(onTarget(claimed)).catch(() => {}); } catch { /* onTarget 内部自兜底；不派发异常不得崩循环 */ }
          // 派发后立刻尝试下一轮（并发领取；in-flight 计数在 onTarget 内同步登记，admission 下轮即见）
          dispatched = true;
        }
        if (!dispatched) await this.#tick();
      } catch (e) {
        // 单轮失败不退出循环（自愈）：连续失败每 10 轮 warn 一次，既有可观测性又不刷屏
        claimFails++;
        if (claimFails === 1 || claimFails % 10 === 0) {
          try { log.warn(`领取循环连续失败 ${claimFails} 轮：${e?.message || e}`); } catch { /* log 不可用不致命 */ }
        }
        await this.#tick();
      }
    }
  }
  async #defer(target, store) {
    return deferClaimedTarget(target, store);
  }
  // 指数退避重试（§10.4）：now + retryBaseMs*2^attempt + rand(0..500)；retryBaseMs 取目标 params（解析后对象/JSON 串双形态）> 构造默认
  // 不可重试错误类型由 manager 判定后直接置 failed，不走本函数
  // 落库 nextRunAt 必须 await：原实现 fire-and-forget 与调用方紧随其后的 updateTarget({status:'pending'}) 竞态，
  // 两次 UPDATE 谁后写不确定——nextRunAt 可能被随后那次不带 nextRunAt 的 patch 前的旧值覆盖逻辑顺序颠倒，
  // 实际表现为退避时刻偶发丢失（目标被立即重领）。改为 async 后调用方 awaited，顺序确定。
  async scheduleRetry(target, err, attempt, cond = null) {
    void err;
    const pj = target?.params && typeof target.params === 'object' ? target.params : (safeJsonParse(target?.paramsJson ?? target?.params_json, {}) || {});
    const base = Math.max(0, Number(pj.retryBaseMs ?? this.retryBaseMs) || 0);
    const nextRunAt = Date.now() + base * (2 ** attempt) + Math.floor(Math.random() * 501);
    try {
      const { updateTarget } = await import('../db/store.mjs');
      // cond 为可选前置条件（透传 updateTarget 的 whereLeaseOwner/whereStatuses）：租约已丢时退避写不生效
      await updateTarget(target.id, cond ? { nextRunAt, ...cond } : { nextRunAt });
    } catch { /* DB 抖动：下一次 claim 不受影响（退避值已返回给调用方记事件） */ }
    return nextRunAt;
  }
}

// ===== 事件批量缓冲（§13.3）：log 全局订阅 → 内存缓冲 → 满 batchSize 或到 flushIntervalMs → store.appendEvents =====
// 进程级单例 getEventBuffer()：batchSize/flushIntervalMs 基底取 CODE_DEFAULTS，构造与每次冲刷时现读
// 全局参数对齐（F-30：全局 batchSize/flushIntervalMs 保存后随下次冲刷立即生效，不再要求重启）；
// 任务级覆盖不改变进程级缓冲（§11.1 进程级键）
export class EventBuffer {
  constructor({ batchSize = 100, flushIntervalMs = 500 } = {}) {
    this.batchSize = Math.max(1, Number(batchSize) || 100);
    this.flushIntervalMs = Math.max(50, Number(flushIntervalMs) || 500);
    this.buf = [];
    this.timer = null;
    this.flushing = false;
    this.unsub = null;
    this.dropped = 0;
    this.warned = false;
    this.#tune(); // 构造即对齐全局参数（globalParams 同步无 throw；缺键保持当前值）
  }
  #tune() { // F-30：现读全局 batchSize/flushIntervalMs 热更新（配置 reload 后最迟一个冲刷周期生效）
    try {
      const p = globalParams();
      const bs = Math.max(1, Number(p.batchSize) || CODE_DEFAULTS.batchSize);
      const fi = Math.max(50, Number(p.flushIntervalMs) || CODE_DEFAULTS.flushIntervalMs);
      if (bs !== this.batchSize) this.batchSize = bs;
      if (fi !== this.flushIntervalMs) this.flushIntervalMs = fi;
    } catch { /* 配置缺席：保持当前值 */ }
  }
  push({ taskId, targetId, level, msg, ts, data } = {}) {
    if (!taskId) return; // 无任务上下文不入库
    this.buf.push({ taskId, targetId: targetId ?? null, level: level || 'info', msg: String(msg ?? ''), ts: Number(ts) || Date.now(), data });
    if (this.buf.length >= this.batchSize) { this.flush(); return; } // 满 batchSize 立即冲刷
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = null; this.flush(); }, this.flushIntervalMs);
      if (typeof this.timer.unref === 'function') this.timer.unref();
    }
  }
  subscribeGlobal() { // 订阅 log.mjs 全局广播；返回取消订阅函数
    if (this.unsub) return this.unsub;
    this.unsub = subscribe((payload = {}) => {
      // 路由：payload.taskId 优先（log.mjs 将来补 withLogContext 后自动生效）；否则取 logContext ALS 上下文
      const ctx = payload.taskId ? { taskId: payload.taskId, targetId: payload.targetId } : getLogContext();
      if (!ctx?.taskId) return; // 无 taskId 的日志丢弃不入库（§4.3b）
      let data = payload.data;
      let msg = payload.msg;
      if (!data && payload.level === 'progress') {
        // log.progress 只发格式化串 '[i/n] msg'——回解出 {i,n} 供 task_events.data_json（§3.1）
        const m = /^\[(\d+)\/(\d+)\]\s*([\s\S]*)$/.exec(String(payload.msg || ''));
        if (m) { data = { i: Number(m[1]), n: Number(m[2]) }; msg = m[3]; }
      }
      this.push({ taskId: ctx.taskId, targetId: ctx.targetId, level: payload.level, msg, ts: payload.ts, data });
    });
    return this.unsub;
  }
  async flush() {
    if (this.flushing || this.buf.length === 0) return;
    this.#tune(); // F-30：冲刷点现读全局参数（热更新生效点）
    const batch = this.buf.splice(0, this.buf.length);
    this.flushing = true;
    try {
      const { appendEvents } = await import('../db/store.mjs');
      appendEvents(batch.map(e => (e.data === undefined
        ? { taskId: e.taskId, targetId: e.targetId, level: e.level, msg: e.msg, ts: e.ts }
        : e)));
    } catch (e) {
      // DB 不可用：丢弃本批（防内存积压），首败告警一次
      this.dropped += batch.length;
      if (!this.warned) { this.warned = true; log.warn(`事件入库失败（本批 ${batch.length} 条丢弃，累计 ${this.dropped}）：${e.message}`); }
    } finally {
      this.flushing = false;
      if (this.buf.length >= this.batchSize) this.flush(); // 冲刷期间又积满
    }
  }
  async close() { // 进程退出前冲刷
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    // 必须退订全局 log 广播：否则 close 后本缓冲仍是活跃订阅者，每条日志继续 push 进 this.buf 而
    // 再无 flush 消费（stop 后长驻进程里缓冲无限增长）。unsub 幂等（subscribeGlobal 亦防重复订阅）。
    if (this.unsub) { try { this.unsub(); } catch { /* 退订失败不阻断关闭 */ } this.unsub = null; }
    await this.flush();
  }
}

let _eventBuffer = null;
export function getEventBuffer() { // 进程级单例（参数基底 CODE_DEFAULTS，构造/冲刷时经 #tune 对齐全局参数）
  if (!_eventBuffer) _eventBuffer = new EventBuffer({ batchSize: CODE_DEFAULTS.batchSize, flushIntervalMs: CODE_DEFAULTS.flushIntervalMs });
  return _eventBuffer;
}

// ===== P24（borrow:skycaiji Collect 后台常驻）daemon 守护心跳/停止标志（kv 键唯一出处）=====
// run.mjs --daemon 每 tick 写心跳（面板 T25③ 读它展示「调度器存活/最后活动」）；停止标志写入口在
// T22④ 的 admin API 与 T25③ 的面板按钮。轮询间隔固定 15s（skycaiji sleep(15) 同款；不新增 env/配置键，
// .env.example 不动）。导出仅供 run.mjs 与单测（tests/unit-queue-a.mjs）。
export const DAEMON_HEARTBEAT_KEY = 'schedule:heartbeat';
export const DAEMON_STOP_KEY = 'schedule:stop';
export const DAEMON_TICK_MS = 15000;
// 单次守护 tick：写心跳时间戳 + 读停止标志。store 缺席/DB 抖动不致命（heartbeatWritten:false，下轮重试）；
// 停止标志读失败按「未请求停止」处理（宁多跑一轮，不误退出）。
export async function daemonTick({ now = Date.now() } = {}) {
  try {
    const store = await import('../db/store.mjs');
    store.kvSet(DAEMON_HEARTBEAT_KEY, now);
  } catch (e) {
    return { heartbeatWritten: false, stopRequested: false, error: e?.message || String(e) };
  }
  let stopRequested = false;
  try {
    const store = await import('../db/store.mjs');
    const v = store.kvGet(DAEMON_STOP_KEY);
    // 停止标志为「任意真值即请求停止」：写入口两形态——T22④ admin API 写当前时间戳（truthy number）、
    // T25③ 面板/单测写 boolean；false/''/null/0（daemon 退出路径消费后的清理回写）不触发。
    stopRequested = Boolean(v);
  } catch { /* 读失败按未请求处理 */ }
  return { heartbeatWritten: true, stopRequested };
}
