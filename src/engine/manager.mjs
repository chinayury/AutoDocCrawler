// 任务引擎 · 任务管理器（spec §4.3 / §8 / §10.2 / §11.3）
// TaskManager 单例：多任务并发（各任务独立并发策略、互不阻塞）；任务级 start/stop/pause/resume；
// 目标队列 DB 驱动 + 内存执行；去重（目标键全局唯一：未终态撞键即 skipped + conflictTaskId + in-flight 集合）；指数退避；
// 单管理员模型：无租户/工作区/租户配额；参数解析（任务覆盖 > 全局默认 tunables > 代码默认）与 LLM autoTune 完成钩子（无 key 静默降级）。
// 任务产物目录 = settings.outputDir 根下 <taskId>_<name>（单管理员路径模型）。
// 执行体委托现有 orchestrator.run / autonomous.runAutonomous（动态 import 防模块环，§5 依赖方向）；
// 本文件禁止 import 任何 channel（§4.3）。DB/校验/对账模块全部动态 import——缺席不炸加载，
// 首次触库抛错由调用方降级（adminServer D3 503 / bench taskAvailable:false）。
import { randomBytes } from 'node:crypto';
import { join, resolve as resolvePath } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { sanitize, normalizeDedupKey, siteNameFrom, pick, safeJsonParse } from '../core/naming.mjs'; // Q1 收敛：safeJsonParse 单一出处（原本文件内本地副本已删除）
import { saveTaskMeta } from '../core/manifest.mjs';
import { log } from '../core/log.mjs';
import { settings } from '../config/config.mjs';
import { getConfigRaw } from '../config/configStore.mjs';
import { TaskQueue, getEventBuffer, logContext, CODE_DEFAULTS, globalParams, PAUSE_HORIZON_MS, isPauseFrozen } from './queue.mjs';

const URL_RE = /^https?:\/\//i;
// F-14/C-2 暂停冻结常量（哨兵值与判定阈值）由 queue.mjs 唯一持有并导出（manager/queue/reconcile 共用），
// 此处仅 re-export 名称沿用：pause 把待领取目标 next_run_at 推迟到超远期（DB 可见冻结，引擎唯一写入方）——
// claimTarget 的 next_run_at 过滤天然不领取，领取闸再对超远期行双检拒绝；解冻经 C-9 unfreeze / resume 对账清除。
// 检测阈值取 30 天：合法退避（retryBaseMs*2^attempt，attempt≤10）不可能达到，误判面为零。
// 周期重新归档（A5）：目标完成时把下次归档时刻写进 next_run_at（状态保持 done），由 #rearchiveSweep
// 到期翻回 pending 唤醒领取。间隔下限 1 分钟（防过密循环把机器打满）、上限 365 天（与 pause 的
// 远期哨兵同量级但语义不同：pause 是「冻结不跑」，这里是「到点就跑」）。
const REARCHIVE_MIN_MS = 60 * 1000;
const REARCHIVE_MAX_MS = 365 * 24 * 3600 * 1000;
const REARCHIVE_SWEEP_MS = 30 * 1000; // 扫描周期（unref，不拖住进程退出）
// F-40：内存合成条目 Map 容量上限（全合成任务条目无 DB 行可回落，仅保留最近 N 个任务）
const SYNTHETIC_MAP_CAP = 300;
// 旧路由/镜像 status 词表映射（§6.2：旧前端 pollJob/statusBadge 只认 running/done/error）
const OLD_STATUS_MAP = { queued: 'running', running: 'running', interrupted: 'error', completed: 'done', failed: 'error', canceled: 'error' };
const TASK_TERMINAL = ['completed', 'failed', 'canceled', 'interrupted'];
const TARGET_TERMINAL = ['done', 'failed', 'skipped', 'canceled'];

function randomId(prefix) { return prefix + randomBytes(6).toString('hex'); }
// safeJsonParse 已收敛至 core/naming.mjs（Q1）；本文件顶部导入，行为逐字节一致

// 周期重新归档扫描核心（A5；A-06② 重构为可测导出：单测以 store 包装对象注入「复活失败」竞态形态）。
// 返回 { woke: [taskId] }——成功翻回 pending 的目标所属任务 id 集合（去重保序），调用方据此 enqueue 唤醒。
// A-06② 兜底：任务终态复活（updateTask whereStatuses）返回 null（状态已被并发 cancel/另一轮 sweep 改掉）时，
// 目标行不再留在 pending（canceled 任务名下的 pending 行永远不会被领取，只会成为僵尸行并占位
// uq_targets_inflight 锁死同 URL）——回滚为 done + 原 next_run_at + 原 attempt，等待任务真正复活后下轮再入队。
export async function sweepRearchiveTargets(store, { now = Date.now(), limit = 50, isInflight = () => false, onEvent = async () => {}, onTaskRevived = async () => {} } = {}) {
  const due = store.listDueRearchiveTargets(now, limit) || [];
  const woke = [];
  const wokeSet = new Set();
  for (const g of due) {
    const taskId = String(pick(g, 'taskId', 'task_id') || '');
    if (!taskId) continue;
    const task = await store.getTask(taskId);
    if (!task || String(task.status) === 'canceled') continue; // 双检：取消任务不复活
    if (isInflight(g.id)) continue; // 在跑不重复入队（防御：正常情况下 done 行不在 inflight）
    // A-06②：回滚基准（原归档时刻/原 attempt）提前到 try 外——T02 的 catch 分支回滚需要它们
    const origNext = Number(pick(g, 'nextRunAt', 'next_run_at')) || 0;
    const origAttempt = Number(g.attempt) || 0;
    try {
      // attempt 一并重置：周期重跑是「新一轮采集」而非「同一轮的重试」。不重置则 attempt 随轮次
      // 累计，达到 maxAttempts（API 层限 1-10）后目标被判 attempt_exhausted 永久 failed、
      // #scheduleRearchive 不再登记，周期调度静默停摆——用户看到的是「监控跑了几轮就再也不跑」。
      await store.updateTarget(g.id, { status: 'pending', nextRunAt: now, attempt: 0, error: null, leaseOwner: null, leaseExpiresAt: null });
      let rolledBack = false;
      if (String(task.status) === 'completed' || String(task.status) === 'failed' || String(task.status) === 'interrupted') {
        // 终态复活（refetchTarget 同款）：翻 queued + 清 finishedAt——上一轮 finished_at 会把完整性
        // 校验 [5a] 的时间窗上界停在过去，本轮新产物必误判失败（T7-07 根因）。
        // P2 修复（2026-10-15 收口三轮）：带 whereStatuses 状态条件，把「读-判-写」变成原子操作。
        // 原实现是非原子序列，与 cancel 并发时 last-writer-wins——cancel 的 canceled 后到、复活写
        // 后落地，被取消的任务被翻回 queued 并真实重跑（cancel 是显式终止意图，finding #23）。
        // error 一并清：failed 任务复活时残留旧失败原因会误导观测台（resume 同口径）。
        const revived = await store.updateTask(taskId, {
          status: 'queued', finishedAt: null, error: null,
          whereStatuses: ['completed', 'failed', 'interrupted'],
        });
        if (revived) {
          await onTaskRevived(taskId);
          await onEvent(taskId, null, 'step', `↻ 周期归档到期：任务重新入队（目标 ${pick(g, 'seq') || ''}）`);
        } else {
          // A-06②：revived===null（状态已被他人改掉，典型为并发 cancel）——目标回滚 done+原值，
          // 不留 pending 僵尸行（修复前：目标行仍已置 pending，由「后续领取」自然处理的兜底并不存在
          // ——canceled 任务名下的行 claimTarget 不领、planResume 跳过，永无收敛路径）。
          await store.updateTarget(g.id, {
            status: 'done', nextRunAt: origNext || now, attempt: origAttempt,
            error: null, leaseOwner: null, leaseExpiresAt: null,
          });
          rolledBack = true;
          await onEvent(taskId, g.id, 'dim', `周期归档复活失败（任务状态已被并发改写为非终态可复活形态），目标 ${pick(g, 'target') || g.id} 回滚 done 保留原调度时刻`);
        }
      }
      if (!rolledBack) {
        await onEvent(taskId, g.id, 'step', `↻ 周期归档到期，目标重新入队（${pick(g, 'target') || g.id}）`);
        if (!wokeSet.has(taskId)) { wokeSet.add(taskId); woke.push(taskId); }
      }
    } catch (e) {
      // T02（审计 manager.mjs:61）：updateTarget(pending) 成功后 updateTask 等后续步骤抛错（DB 瞬时故障）
      // 时，该行会停在 pending 且父任务终态——claimTarget 不领取、下轮 sweep（只扫 done）也看不见，
      // 周期归档对该 URL 静默停摆且占位 uq_targets_inflight 锁死同 URL。补回滚（A-06② 同款口径）：
      // done + 原 next_run_at + 原 attempt，等待下轮 sweep 到点重试；updateTarget(pending) 本身失败的
      // 场景行仍在 done 原值，本次回滚为幂等重写，无行为差异。回滚自身失败不致命（下轮 sweep 兜底）。
      try {
        await store.updateTarget(g.id, { status: 'done', nextRunAt: origNext || now, attempt: origAttempt, error: null, leaseOwner: null, leaseExpiresAt: null });
        await onEvent(taskId, g.id, 'dim', `周期归档入队失败已回滚：目标 ${pick(g, 'target') || g.id} 置回 done 保留原调度时刻（${e?.message || e}）`);
      } catch { /* 回滚失败不致命：下轮 sweep 到点重试 */ }
      try { log.dim(`周期归档入队失败（目标 ${g.id}）：${e?.message || e}`); } catch { /* ignore */ }
    }
  }
  return { woke };
}

function asManifest(v) { // result 列：store 已 JSON.parse（对象），兼容字符串形态
  if (v && typeof v === 'object') return v;
  if (typeof v === 'string') { const m = safeJsonParse(v, null); return m && typeof m === 'object' ? m : null; }
  return null;
}
// 可重试判定（§10.4）：网络异常/超时/5xx/429 可重试；4xx（除 429）与显式 nonRetryable 不可重试；
// gated 决策是正常 manifest 返回（如实标注），不入错误路径
function isRetryableError(e) {
  if (e?.nonRetryable === true) return false;
  if (e?.timeout) return true;
  if (e?.status != null) return e.status === 429 || (e.status >= 500 && e.status <= 599);
  const msg = String(e?.message || e || '');
  if (/^HTTP 4\d\d/i.test(msg) && !/^HTTP 429/i.test(msg)) return false;
  return true; // 其余（网络抖动/EMFILE 等）默认可重试，受 maxAttempts 约束
}

// 租约心跳（导出仅供单测 tests/unit-lease-loss.mjs）：每 intervalMs 续约一次；renewLease 返回 false 说明
// 本 worker 已不再是租约持有者（租约过期被他人接管、行被重置等）——首次发现即回调 onLost（仅一次），
// 由调用方置租约丢失标志协停执行体。续约抛错（DB 瞬时抖动）不视为丢失，下个周期再试。
export function startLeaseHeartbeat({ store, targetId, workerId, leaseMs, intervalMs = 30000, onLost = () => {} }) {
  let lost = false;
  const hb = setInterval(() => {
    try {
      if (!store.renewLease(targetId, workerId, leaseMs) && !lost) {
        lost = true;
        try { onLost(); } catch { /* 回调异常不影响心跳 */ }
      }
    } catch { /* 心跳失败下次再试 */ }
  }, Math.max(1, Number(intervalMs) || 30000));
  if (typeof hb.unref === 'function') hb.unref();
  return { stop: () => clearInterval(hb), isLost: () => lost };
}

export class TaskManager {
  constructor({ dbPath = undefined, workerId = randomId('w'), targetConcurrency = 2,
                pollIntervalMs = 300, leaseMs = 120000, heartbeatMs = 30000 } = {}) { // bench: new TaskManager() 无参可用（§14.1.4）
    this.dbPath = dbPath;
    this.workerId = workerId;
    this.targetConcurrency = Number(targetConcurrency) || 2; // 全局兜底上限；单任务 cap = task.params.targetConcurrency ?? 本值
    this.pollIntervalMs = pollIntervalMs;
    this.leaseMs = leaseMs;
    this.heartbeatMs = Number(heartbeatMs) > 0 ? Number(heartbeatMs) : 30000; // 租约心跳周期（默认 30s，与旧硬编码一致）
    this.inflight = new Map();       // targetId -> { promise, taskId }（内存级防重 §10.2）
    this.dedupInflight = new Map();  // dedupKey -> targetId（同 tick 防重复领取）
    this.cancelFlags = new Set();    // 协停标志（targetId 级；cancel 置位；执行体在单元/检查点响应，跑完标 canceled）
    this.leaseLostFlags = new Set(); // 租约丢失标志（targetId 级）：心跳 renewLease()===false 置位 → 协停执行体，后续状态写一律带租约条件
    this.taskCancelFlags = new Set(); // 协停标志（taskId 级，缺陷②修复）：cancel 置位 → 目标执行的 cancelled 回调据此快速协停；
                                      // resume/refetch 重新激活任务时清除（取消过的任务复活后不再被旧标志协停）
    // 暂停登记（taskId 级，进程内）：pause 先登记后冻结目标行；#onClaimed 领取闸据此把「已领取但父任务
    // 已暂停」的行按哨兵冻结，而非放回 pending+1s。DB 冻结形态（pending + 超远期 next_run_at）跨重启仍
    // 有效（claimTarget 天然不领），本集合只覆盖「本进程内 pause 之后、领取之前」的竞态窗口——那正是
    // 各穿透路径（并发闸放回 pending+1s、失败退避排近期待点）唯一能绕开 DB 冻结的窗口。
    this._pausedTasks = new Set();
    this.stopping = false;
    this.started = false;
    this.loopPromise = null;
    this.queue = new TaskQueue({ pollIntervalMs, workerId, leaseMs });
    this._storeMod = null;
    this._bootPromise = null;
    this._progressTouchAt = new Map(); // taskId -> 上次 progress 落库时刻（§13.3 节流 ≥2s）
    this._waiters = new Map();         // taskId -> Set<resolve>（submit/resume 在终态 resolve）
    this._syntheticTargets = new Map();// taskId -> [撞键/非法目标的合成条目]（无 DB 行，仅响应与镜像用）
    this._startedTasks = new Set();    // 已置 running+startedAt 的任务（防重复写；终态即清，F-40）
    this._rearchiveTimer = null;       // 周期重新归档扫描定时器（A5；unref）
    this._bootPromise = this.#boot();
  }

  // ===== 生命周期 =====
  // 构造器不触库不 throw（异步启动）。原实现 init 失败仅告警降级：loopPromise 恒为 null、无调度循环、
  // 提交全部走降级面——进程「永久半残」且无自愈。现补一次短延时重试（常见失败为库迁移/建库瞬时竞态），
  // 仍失败才降级为告警（submit 时由 #ensureReady 真实报错，契约不变）。
  async #boot() {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try { await this.#init(); return; } catch (e) {
        if (attempt === 1) {
          try { log.warn(`任务引擎启动失败，1s 后重试：${e?.message || e}`); } catch { /* ignore */ }
          await new Promise(r => { const t = setTimeout(r, 1000); if (typeof t.unref === 'function') t.unref(); });
        } else {
          try { log.warn(`任务引擎启动降级：${e?.message || e}`); } catch { /* ignore */ }
        }
      }
    }
  }
  async #init() {
    const store = await this.#store();
    if (this.dbPath) { // 定向库路径（内存库/临时库测试）：须在首次 getDb 前；已初始化则忽略（回退默认库）
      try { if (typeof store.setDbPath === 'function') store.setDbPath(this.dbPath); } catch { /* 单例已初始化 */ }
    }
    // 启动对账（§4.10：manager 构造时调用一次，幂等；running/queued → interrupted、租约/会话清理）
    try { const { reconcileOnStartup } = await import('./reconcile.mjs'); await reconcileOnStartup({}); } catch (e) { log.dim(`启动对账跳过：${e?.message || e}`); }
    // 事件批量缓冲：进程级单例 + 全局订阅（日志 → task_events）
    getEventBuffer().subscribeGlobal();
    // 调度循环：DB 驱动领取 + admission 双独立并发条件（§4.3b）
    this.loopPromise = this.queue.runLoop({
      onTarget: (t) => this.#onClaimed(t),
      shouldStop: () => this.stopping,
      admission: ({ task, target }) => this.#admission(task, target),
    }).catch((e) => { try { log.warn(`调度循环退出：${e?.message || e}`); } catch { /* ignore */ } });
    this.started = true;
    this.#startRearchiveSweep(); // A5：周期重新归档扫描（无配置时每轮空转，开销一次索引查询）
  }
  // 周期重新归档扫描（A5）：把「done 且 next_run_at 已到期」的目标翻回 pending 唤醒领取；
  // 任务已终态则一并翻回 queued 并清 finishedAt（同 refetchTarget 的终态复活口径，T7-07 同源）。
  // canceled 任务不复活（finding #23：取消是显式终止意图）——store 查询层已排除，此处双检。
  #startRearchiveSweep() {
    if (this._rearchiveTimer) return;
    const t = setInterval(() => {
      // 错误必须可见：原写法 .catch(() => {}) 会把 store 访问器笔误这类故障吞掉，表现为
      // 「周期归档配了却永远不重跑」且无任何线索（实测该静默吞错让 bug 潜行 150s 才被发现）
      this.#sweepRearchive().catch((e) => {
        try { log.dim(`周期归档扫描失败（下轮重试）：${e?.message || e}`); } catch { /* log 不可用不致命 */ }
      });
    }, REARCHIVE_SWEEP_MS);
    if (typeof t.unref === 'function') t.unref();
    this._rearchiveTimer = t;
  }
  async #sweepRearchive() {
    if (this.stopping) return;
    const store = await this.#store();
    const { woke } = await sweepRearchiveTargets(store, {
      now: Date.now(),
      isInflight: (id) => this.inflight.has(id),
      onEvent: (taskId, targetId, level, msg) => this.#event(taskId, targetId, level, msg).catch(() => {}),
      onTaskRevived: async (taskId) => {
        this.taskCancelFlags.delete(taskId); // 取消过的任务已在候选阶段排除，此处清标志仅为语义完备
        this._startedTasks.delete(taskId);
        await this.#writeTaskMirror(taskId);
      },
    });
    if (woke.length) for (const tid of woke) this.queue.enqueue(tid);
  }
  async #store() { if (!this._storeMod) this._storeMod = await import('../db/store.mjs'); return this._storeMod; }
  async #ensureReady() { // submit/resume/cancel/refetch 前置：等待 boot 完成；store 缺失时在此抛错（D3 503 面）
    if (this._bootPromise) await this._bootPromise;
    return this.#store();
  }

  // ===== 准入（并发控制唯一权威；单管理员模型：仅任务级 targetConcurrency 上限，无租户配额）=====
  #admission(task, target) {
    if (this.stopping) return false;
    // F-14：领取闸对 pause 冻结行（超远期 next_run_at，C-2）拒绝执行——claimTarget 的 next_run_at 过滤
    // 之外的第二道防御（防 pause 竞态窗口内已选中的行被执行）
    if (isPauseFrozen(pick(target, 'nextRunAt', 'next_run_at'))) return false;
    let perTask = this.targetConcurrency;
    const tp = pick(task, 'params') || {};
    if (Number(tp.targetConcurrency) > 0) perTask = Number(tp.targetConcurrency); // 任务覆盖 > manager 默认
    let taskInFlight = 0;
    for (const info of this.inflight.values()) {
      if (info.taskId === task.id) taskInFlight++;
    }
    return taskInFlight < perTask;      // 单任务 cap：只约束本任务，不随领取摆动
  }

  // 任务级协停查询（缺陷②修复）：cancel(taskId) 置位 → 目标执行的 cancelled 回调（传给执行体，最终抵达
  // runStages 的单元边界检查点）据此返回 true。只反映「任务被取消」，与 pause（冻结，非取消）和 manager
  // 级 stopping（进程收尾）严格区分——pause/stopping 绝不接入本回调。
  #isTaskCancelled(taskId) { return this.taskCancelFlags.has(String(taskId)); }

  // ===== 提交（R1 批量；payload 契约 §4.3；单管理员模型：payload 中 tenantId/workspaceId 字段一律忽略）=====
  // create（F-05/C-1 钉死契约）：任务行/目标行落库即 resolve（返回 { taskId, downloadToken, name }），
  // 不 await 终态——服务层据此删除「轮询 listTasks 反推新建任务句柄」的启发式匹配与忙等
  async create(payload = {}) {
    const store = await this.#ensureReady();
    // 1. 目标规范化：targets（string | object）∪ urls 合并去重（payload 内同 dedup_key 合并，记 dim 事件）
    const raw = [];
    for (const it of (Array.isArray(payload.targets) ? payload.targets : [])) raw.push(it);
    for (const u of (Array.isArray(payload.urls) ? payload.urls : [])) raw.push(u);
    const merged = new Map();       // dedupKey -> item
    const invalid = [];             // { target, type, error }
    const mergedNotes = [];
    for (const it of raw) {
      const obj = typeof it === 'string' ? { target: it } : (it || {});
      const target = String(obj.target ?? '').trim();
      // P2（空串目标）：纯空白串（'' / '   ' / 无 target 键）直接丢弃，不生成合成 skipped 行——
      // 原实现把空串也记一条 target:'' 的 skipped 条目，UI 渲染出一行空白目标。仅「有内容但非法」
      // 的输入（如非 http URL 的关键词以外形态、normalizeDedupKey 抛错）才记 invalid 供列表展示。
      if (!target) continue;
      const type = obj.type === 'keyword' || obj.type === 'url' ? obj.type : (URL_RE.test(target) ? 'url' : 'keyword');
      let key = null;
      try { key = normalizeDedupKey(type, target); } catch (e) { invalid.push({ target, type, error: `非法目标：${e.message}` }); continue; }
      if (merged.has(key)) { // payload 内重复：合并参数（先到者保 siteName；params 后者覆盖；maxAttempts 取大）
        const prev = merged.get(key);
        prev.params = { ...(prev.params || {}), ...(obj.params || {}) };
        prev.maxAttempts = Math.max(Number(prev.maxAttempts) || 0, Number(obj.maxAttempts) || 0) || undefined;
        mergedNotes.push(target);
      } else {
        merged.set(key, { type, target, params: obj.params || {}, siteName: obj.siteName, maxAttempts: obj.maxAttempts, key });
      }
    }
    const items = [...merged.values()];
    if (items.length === 0) throw new Error('payload 未包含有效目标（targets/urls 均为空或全部非法）');
    // 3. 任务字段：mode/name/priority/params（§11.2 分层由 #resolveParams 在执行期完成，这里存任务级覆盖）
    const types = new Set(items.map(i => i.type));
    const mode = payload.modeHint || (types.size === 1 ? [...types][0] : 'mixed');
    const name = payload.name || sanitize(items[0].target, 40); // 对齐 adminServer 任务名 sanitize(target,40) 截断口径
    const priority = Math.max(0, Number(payload.priority) || 0); // P2：负数归一为 0——claimTarget 按 priority DESC 排序，
    // 负优先级会插到正常任务之前形成「饥饿」；0 即默认档，不改变既有排序契约（非负整数量纲不变）
    // A-05（create 不再烘焙全局默认）：仅落库 payload.params 的用户显式键（清洗：剔除 undefined 值）。
    // 原实现 `{...CODE_DEFAULTS, ...payload.params}` 使任务行恒含全部默认键——而 #resolveParams 的合并序
    // 是 CODE_DEFAULTS < globalParams() < task.params，烘焙默认键位于「任务覆盖层」，管理台改全局
    // 限速/并发/重试对已提交与新建任务全部失效（被行内 120/4/2 等默认值遮蔽）。默认值留给
    // #resolveParams 现场合成（CODE_DEFAULTS 仍在最底层兜底）。
    const taskParams = {};
    for (const [k, v] of Object.entries(payload.params || {})) {
      if (v !== undefined) taskParams[k] = v;
    }
    if (payload.noImages != null) taskParams.noImages = !!payload.noImages;
    // 4. 建任务：outputDir 显式给出 → 直通（bench 契约）；否则 settings.outputDir 根下 <taskId>_<name>（先建后回填）
    const outputDirExplicit = payload.outputDir ? resolvePath(payload.outputDir) : null;
    const downloadToken = randomBytes(16).toString('hex');
    const task = await store.createTask({ name, mode, priority, params: taskParams, outputDir: outputDirExplicit || '', downloadToken });
    // T02（审计 manager.mjs:295）：任务行落库后、目标行写入前的 mkdir/updateTask 失败（outputDir 指向
    // 不可创建路径/DB 瞬时错误）原来直接抛出，留下 0 目标的 queued 孤儿任务，本进程内无收敛路径，
    // 等重启对账才被翻 interrupted。包 try/catch：失败时任务行置 failed（终态）并补一次
    // #finishTaskIfTerminal 幂等收敛（settle 等待者），再抛业务错误——孤儿行不再跨重启滞留。
    // （其后的 #touchProgress/#writeTaskMirror/#event/#finishTaskIfTerminal 各自内部吞错，无新增抛出点。）
    // outputDir 在下方目标行循环（join(outputDir, 'targets', …)）也要用，必须声明在 try 块外——
    // 原先 let 在 try 内，块外引用直接 ReferenceError（smoke 旧链路 /api/crawl 500 的根因）
    let outputDir = outputDirExplicit;
    try {
      if (!outputDir) {
        outputDir = join(resolvePath(settings.outputDir), `${task.id}_${sanitize(name, 40)}`); // 单管理员：全局产物根直拼
        await mkdir(outputDir, { recursive: true });
        await store.updateTask(task.id, { outputDir });
      }
    } catch (e) {
      try { await store.updateTask(task.id, { status: 'failed', finishedAt: Date.now(), error: `任务创建失败（产物目录初始化）：${e?.message || e}` }); } catch { /* DB 抖动：尽力而为 */ }
      try { await this.#finishTaskIfTerminal(task.id); } catch { /* 兜底收敛失败不掩盖原错误 */ }
      throw e;
    }
    // 5. 目标行：目标隔离硬规则（§4.3）——target.outputDir 恒为 <tasks.outputDir>/targets/<seq>_<siteName>/
    const synthetic = [];
    for (const it of invalid) synthetic.push({ id: null, seq: null, target: it.target, type: it.type, status: 'skipped', conflictTaskId: undefined, error: it.error });
    let seq = 0;
    for (const it of items) {
      seq++;
      const siteName = it.siteName || (it.type === 'url' ? siteNameFrom(it.target) : sanitize(it.target, 40));
      // submit 级撞键检查：与全局未终态目标撞键 → skipped + conflictTaskId（不 fail 整个任务，§6.1/§10.2）
      let conflict = null;
      try { conflict = await store.findInFlightDedup(it.key); } catch { /* DB 抖动交给唯一索引兜底 */ }
      if (conflict) {
        synthetic.push({ id: null, seq, target: it.target, type: it.type, status: 'skipped', conflictTaskId: conflict.taskId, error: `已存在未终态的同键目标（任务 ${conflict.taskId}）` });
        await this.#event(task.id, null, 'dim', `目标 ${it.target} 撞键跳过：已有未终态实例（任务 ${conflict.taskId}）`);
        continue;
      }
      const targetDir = join(outputDir, 'targets', `${seq}_${sanitize(siteName, 60)}`);
      try {
        const row = await store.createTarget({
          taskId: task.id, seq, type: it.type, target: it.target, siteName,
          dedupKey: it.key, params: it.params || {}, maxAttempts: it.maxAttempts || undefined,
        });
        await store.updateTarget(row.id, { outputDir: targetDir }); // 目标隔离目录即刻落库（执行期亦兜底重算）
      } catch (e) {
        // 并发窗口撞 uq_targets_inflight（部分唯一索引，§3.1）：降级为 skipped 合成条目
        synthetic.push({ id: null, seq, target: it.target, type: it.type, status: 'skipped', conflictTaskId: undefined, error: `同键目标并发冲突：${e.message}` });
        await this.#event(task.id, null, 'dim', `目标 ${it.target} 并发撞键，已记 skipped`);
      }
    }
    // 合成条目 seq 补齐（listSyntheticTargets 契约字段）：循环内撞键/并发冲突条目已在 push 时带上被消耗的
    // seq；非法目标条目（规范化期收集，不入 seq 循环）在此续号补齐，保证全表 seq 非空且不与已有行/条目冲突
    let synSeq = seq;
    for (const s of synthetic) { if (!s.seq) s.seq = ++synSeq; }
    this._syntheticTargets.set(task.id, synthetic);
    this.#capSyntheticMap(); // F-40：容量上限淘汰最旧任务条目
    // 6. 进度/镜像/事件
    await this.#touchProgress(task.id, true);
    await this.#writeTaskMirror(task.id); // 创建写（§13.3 镜像两次之一）
    await this.#event(task.id, null, 'head', `📋 任务「${name}」已创建：${items.length} 个目标（mode=${mode}，priority=${priority}）`);
    for (const t of mergedNotes) await this.#event(task.id, null, 'dim', `重复目标已合并：${t}`);
    for (const s of synthetic) if (s.error && !s.conflictTaskId) await this.#event(task.id, null, 'dim', `目标 ${s.target || '(空)'} 未入队：${s.error}`);
    this.queue.enqueue(task.id); // 唤醒领取（免等 pollIntervalMs）
    // 全部目标撞键/非法（无 DB 行）时立即收敛终态（幂等）：create 只承诺落库即 resolve，不等终态
    await this.#finishTaskIfTerminal(task.id);
    return { taskId: task.id, downloadToken, name }; // C-1 契约形状
  }
  // submit：create 之上登记终态等待者并返回 SubmitResult（语义不变；bench 120s race 契约依赖）。
  // 等待者先登记再查终态——若任务已在 create 内快速收敛（全撞键快路径，settle 发生在登记前），
  // 此处对已终态任务补一次幂等 settle，避免等待者落空挂死
  async submit(payload = {}) {
    const created = await this.create(payload);
    const pending = this.#awaitTask(created.taskId);
    try {
      const task = await (await this.#store()).getTask(created.taskId);
      if (task && TASK_TERMINAL.includes(task.status)) await this.#settle(created.taskId);
    } catch { /* DB 抖动：终态收敛事件后续仍会 resolve 等待者 */ }
    return pending;
  }
  // 四个别名（bench 探测名单 submit/submitTask/createTask/addTask/enqueue，§14.1.4）
  submitTask(payload) { return this.submit(payload); }
  createTask(payload) { return this.submit(payload); }
  addTask(payload) { return this.submit(payload); }
  enqueue(payload) { return this.submit(payload); }

  // 钉死契约（adminServer 并行改造方消费）：返回任务提交时撞键/非法目标的合成 skipped 条目（无 DB 行，仅内存）。
  // 每条形如 { seq, type, target, status:'skipped', conflictTaskId, error }；无合成条目返回空数组。
  // 同步访问（store 为同步 sqlite 门面，调用方无需 await）；返回浅拷贝，调用方改写不污染引擎内部状态。
  listSyntheticTargets(taskId) {
    const list = this._syntheticTargets.get(String(taskId)) || [];
    return list.map(s => ({
      seq: Number(s.seq) || 0,
      type: s.type,
      target: s.target,
      status: 'skipped',
      conflictTaskId: s.conflictTaskId,
      error: s.error,
    }));
  }

  // ===== 领取 → 执行（manager 内部实现，非导出契约 §4.3）=====
  #onClaimed(target) {
    if (this.stopping) return this.#releaseBack(target);
    if (this.inflight.has(target.id)) return this.#releaseBack(target); // in-flight 防重（§10.2）：行退回 pending 延迟重试（F-04：早退不回写会把行留成 running，稍后被原执行体终态覆盖）
    if (this.#isTaskCancelled(target.taskId)) { // cancel 与领取的窗口期竞态（缺陷②防御）：任务已取消的目标不再执行
      return this.#cancelClaimedTarget(target);
    }
    if (this._pausedTasks.has(String(target.taskId))) { // pause 与领取的窗口期竞态（集成收尾）：任务已暂停的目标不再执行
      return this.#pauseClaimedTarget(target);
    }
    const dedupKey = target.dedupKey;
    if (dedupKey && this.dedupInflight.has(dedupKey)) return this.#releaseBack(target); // 同 tick 撞键：推迟 1s
    const p = this.#executeTarget(target);
    this.inflight.set(target.id, { promise: p, taskId: target.taskId });
    if (dedupKey) this.dedupInflight.set(dedupKey, target.id);
    p.catch(() => {}).finally(() => {
      this.inflight.delete(target.id);
      if (dedupKey && this.dedupInflight.get(dedupKey) === target.id) this.dedupInflight.delete(dedupKey);
      this.cancelFlags.delete(target.id);
      this.leaseLostFlags.delete(target.id);
    });
    return p; // runLoop 不 await（并发派发）；in-flight 登记在上方同步完成
  }
  async #releaseBack(target) {
    try {
      const store = await this.#store();
      await store.updateTarget(target.id, { status: 'pending', nextRunAt: Date.now() + 1000 });
      await store.releaseLease(target.id);
    } catch { /* 尽力而为 */ }
  }
  // 已领取但任务已被取消：不进入执行体，直接落 canceled 并收敛任务（防「canceled 目标复活为 pending」的抖动）
  async #cancelClaimedTarget(target) {
    try {
      const store = await this.#store();
      await store.updateTarget(target.id, { status: 'canceled', error: '任务被取消（协停）', leaseOwner: null, leaseExpiresAt: null });
      await this.#event(target.taskId, target.id, 'warn', `⏹ 目标 ${target.seq}. ${target.type}:${target.target} 任务已取消，未执行即落 canceled`);
    } catch { /* 尽力而为 */ }
    await this.#convergeAfterCancelSweep(target.taskId);
  }
  // 已领取但任务已暂停（集成收尾：pause 穿透竞态统一收口）：不进入执行体，按与 manager.pause 完全一致的
  // 冻结形态落库——status→pending + next_run_at 超远期哨兵 + 清租约。三条理由：
  // ① claimTarget 的领取条件只要求 next_run_at<=now，「已选中未派发」的行天然在 pause 的冻结扫描之外；
  // ② 旧路径把行放回 pending+now+1000（#releaseBack / deferClaimedTarget / scheduleRetry 都是近期待点），
  //    1 秒后又被领取执行——pause 被静默穿透（实测 smoke「暂停期间目标不得推进」偶现 pending→done）；
  // ③ 落 pending+哨兵而非留 running：unfreeze/resume 的「pending + 超远期」判定天然覆盖，解冻后立即可领，
  //    绝不会留下永不收敛的 running 行（那正是 T7-15/T7-16 续跑挂起族的形态）。
  async #pauseClaimedTarget(target) {
    try {
      const store = await this.#store();
      await store.updateTarget(target.id, { status: 'pending', nextRunAt: Date.now() + PAUSE_HORIZON_MS, error: null, leaseOwner: null, leaseExpiresAt: null });
      await this.#event(target.taskId, target.id, 'dim', `⏸ 目标 ${target.seq}. ${target.type}:${target.target} 任务已暂停，领取后未执行即冻结`);
    } catch { /* 尽力而为 */ }
  }
  // 取消扫描后的任务收敛（P1 修复）：cancel() 把 queued 目标一次性扫成 canceled，但「已领取未派发」的目标
  // 由 #cancelClaimedTarget 单独落 canceled——此时若仍有兄弟目标 pending（cancel 扫描之后才变 pending 的行，
  // 或扫描与领取的竞态窗口），#finishTaskIfTerminal 见未终态行会早退，任务停在 canceled 之前的状态不再收敛。
  // cancel() 不会再次执行（任务行已 canceled，早退），故在此循环收敛直到终态落定（最多数轮，必然终止：
  // 每轮要么全终态收敛，要么无变化退出）。
  async #convergeAfterCancelSweep(taskId) {
    for (let i = 0; i < 5; i++) {
      const before = await this.#finishTaskIfTerminal(taskId);
      if (before) return; // 已收敛（任务终态已落库）
      // 仍未收敛：把本任务仍 pending 的目标也按取消语义落 canceled（与 cancel() 扫描同口径），再收敛一轮
      let swept = false;
      try {
        const store = await this.#store();
        const rows = await store.listTargets(taskId);
        for (const r of rows) {
          if (r.status === 'pending') {
            await store.updateTarget(r.id, { status: 'canceled', error: '任务被取消（协停）', leaseOwner: null, leaseExpiresAt: null });
            swept = true;
          }
        }
      } catch { /* DB 抖动：退出重试由上层 finally 的 #finishTaskIfTerminal 兜底 */ }
      if (!swept) return;
    }
  }
  async #executeTarget(target) {
    const store = await this.#store();
    const task = await store.getTask(target.taskId);
    if (!task) { try { await store.updateTarget(target.id, { status: 'failed', error: '父任务不存在' }); } catch { /* ignore */ } return; }
    if (this.#isTaskCancelled(task.id)) { // 执行体启动前的协停闸（与 #onClaimed 门双保险）：不启动执行，直接落 canceled
      try {
        const canceled = await store.updateTarget(target.id, {
          status: 'canceled', error: '任务被取消（协停）', leaseOwner: null, leaseExpiresAt: null,
          whereLeaseOwner: this.workerId, whereStatuses: ['running'],
        });
        if (canceled) await this.#event(task.id, target.id, 'warn', '⏹ 目标已协停取消（未进入执行体）');
      } catch { /* ignore */ }
      await this.#finishTaskIfTerminal(task.id);
      return;
    }
    const params = await this.#resolveParams(task, target);
    const attempt = (Number(target.attempt) || 0) + 1;
    const maxAttempts = Number(target.maxAttempts) || 3;
    // 领取确认写（条件：仍持租约且 running）。领取与进入执行体之间的窗口若租约被他人接管（租约过期后被重新领取），
    // 不启动执行、不覆盖新持有者的行状态。
    const claimed = await store.updateTarget(target.id, {
      status: 'running', attempt, error: null,
      leaseOwner: this.workerId, leaseExpiresAt: Date.now() + this.leaseMs,
      whereLeaseOwner: this.workerId, whereStatuses: ['running'],
    });
    if (!claimed) { this.leaseLostFlags.add(target.id); return; }
    if (!this._startedTasks.has(task.id)) { // 任务级 startedAt/status（幂等防抖）
      this._startedTasks.add(task.id);
      try { await store.updateTask(task.id, { status: 'running', startedAt: Date.now() }); } catch { /* ignore */ }
    }
    // 长目标心跳续约（§10.2）：renewLease()===false 说明租约已被他人接管/行被重置 → 置租约丢失标志，协停执行体
    // （cancelled 回调），后续状态写一律带租约条件（whereLeaseOwner），绝不覆盖新持有者。
    const hb = startLeaseHeartbeat({
      store, targetId: target.id, workerId: this.workerId, leaseMs: this.leaseMs, intervalMs: this.heartbeatMs,
      onLost: () => {
        this.leaseLostFlags.add(target.id);
        void this.#event(task.id, target.id, 'warn', `⚠ 目标 ${target.seq}. ${target.type}:${target.target} 租约丢失：执行体协停，放弃本轮状态写入`).catch(() => {});
      },
    });
    // E2（质量审计）：task.outputDir 存在「insert 与回填之间崩溃」的空窗（原回落 '.' 会把产物写进
    // 进程 CWD 而非 output 根）。空窗时按建任务同一口径（<settings.outputDir>/<taskId>_<name>）
    // 现场重算并回填，杜绝 CWD 相对路径。
    let taskOutDir = task.outputDir;
    if (!taskOutDir) {
      taskOutDir = join(resolvePath(settings.outputDir), `${task.id}_${sanitize(task.name || 'task', 40)}`);
      try { await store.updateTask(task.id, { outputDir: taskOutDir }); } catch { /* 回填失败不阻断：本次执行仍用重算值 */ }
    }
    const outDir = target.outputDir || join(taskOutDir, 'targets', `${target.seq}_${sanitize(pick(target, 'siteName') || target.target, 60)}`);
    let manifest = null; // 声明提升到 try 外：失败收敛路径（#handleTargetError→#autoTune）也能拿到已产生的部分 manifest
    try {
      await mkdir(outDir, { recursive: true });
      await this.#event(task.id, target.id, 'step', `▶ 目标 ${target.seq}. ${target.type}:${target.target} 开始（attempt ${attempt}/${maxAttempts}）`);
      // 执行体委托（§4.3）：logContext 包裹 → 期内全部 log.* 自动带 taskId/targetId 落 task_events
      // 协停回调（缺陷②修复）：把真实取消标志接入执行体——本回调经 orchestrator/autonomous → channel.run 的
      // opts.cancelled → runStageAdapter → runStages → createRunCtx 消费（pipeline.mjs 单元边界检查点已就绪）。
      // 透传已接通：orchestrator.run / autonomous.runAutonomous 均接收 cancelled 并原样写入通道 run opts
      // （orchestrator.mjs:59 / autonomous.mjs:85 均已透传；早期「未透传」记述已过期）。
      // 契约钉死：键名 cancelled、值 () => boolean。租约丢失同样视为协停（执行体在检查点退出）。
      const cancelled = () => this.#isTaskCancelled(task.id) || this.leaseLostFlags.has(target.id);
      await logContext.run({ taskId: task.id, targetId: target.id }, async () => {
        manifest = target.type === 'keyword'
    ? await (await import('../crawler/autonomous.mjs')).runAutonomous({ keyword: target.target, outputDir: outDir, siteName: pick(target, 'siteName') || undefined, noImages: !!params.noImages, idx: 1, params, cancelled })
    : await (await import('../crawler/orchestrator.mjs')).run({ url: target.target, outputDir: outDir, siteName: pick(target, 'siteName') || undefined, noImages: !!params.noImages, idx: 1, params, cancelled });
      });
      // 租约丢失（心跳发现或条件写未生效）：本轮结果作废，不写目标行——行已归新持有者，任何写入都会覆盖其状态
      if (this.leaseLostFlags.has(target.id)) {
        await this.#event(task.id, target.id, 'warn', `⚠ 目标 ${target.seq}. ${target.type}:${target.target} 租约丢失，放弃本轮结果写入`);
        return;
      }
      // manifest → result；channel/strategy 回填（§3.1）。条件写（仍持租约且 running）：租约在检查与写入之间
      // 被接管时返回 null → 按租约丢失处理，不覆盖新持有者。
      const resultSaved = await store.updateTarget(target.id, {
        result: manifest || null, channel: manifest?.channel ?? null, strategy: manifest?.strategy ?? null, outputDir: outDir,
        whereLeaseOwner: this.workerId, whereStatuses: ['running'],
      });
      if (!resultSaved) {
        this.leaseLostFlags.add(target.id);
        await this.#event(task.id, target.id, 'warn', `⚠ 目标 ${target.seq}. ${target.type}:${target.target} 租约已丢失，放弃本轮结果写入`);
        return;
      }
      const coStopped = this.cancelFlags.has(target.id) || this.#isTaskCancelled(task.id);
      if (coStopped) {
        const canceled = await store.updateTarget(target.id, {
          status: 'canceled', error: '任务被取消（协停）',
          whereLeaseOwner: this.workerId, whereStatuses: ['running'],
        });
        if (canceled) await this.#event(task.id, target.id, 'warn', '⏹ 目标已协停取消（结果已保留）');
      } else {
        // 完整性校验（R4：done 后 checkTarget → integrity；返回 report 供 autoTune 消费信号）
        const integrity = await this.#runIntegrity({ target, task, manifest, outDir, params });
        // LLM autoTune 钩子（§11.3）：存在异常/截断/页面失败/完整性未过信号且开关开启时才调 LLM；
        // 无 key/异常/超时/返回 null 一律静默降级（建议写入目标 params，作为下次 resume/refetch 的调整基础）
        await this.#autoTune({ target, manifest, params, integrity });
        // 目标 done 与（若为最后一目标）任务终态收敛同事务落库（§10.2）：
        // 消除「目标已 done、任务仍 running」的读窗口（smoke ④ 的 pollUntil→dbStatus 断言曾命中）；
        // 收敛成功后镜像+事件由此处补发，#finishTaskIfTerminal 走幂等早退不再重发。
        // nextRunAt: null = 清掉行上可能残留的调度时刻（T3-08 根因）：领取期被并发闸放回
        // （#releaseBack / deferClaimedTarget 写 now+1000）或失败退避（scheduleRetry）写过
        // next_run_at 的行，最终成功时旧值不会被 done 补丁覆盖——周期归档扫描
        // （listDueRearchiveTargets：status='done' AND next_run_at 已到期）随即把它当「到期该重跑」，
        // 把已 completed 的任务翻回 queued→running 自发重抓（实测 completed 任务 dbStatus 闪现 running，
        // 且每 30s 一轮无限重抓）。约定收窄为：done 行的 next_run_at 只由 #scheduleRearchive 写入
        // （未配周期则为 NULL），其余路径一律清空。清空后 #scheduleRearchive 仍在其后登记，顺序正确。
        const settled = await this.#convergeTargetAndTask({
          targetId: target.id, taskId: task.id,
          targetPatch: { status: 'done', nextRunAt: null, whereLeaseOwner: this.workerId, whereStatuses: ['running'] },
        });
        if (settled?.conditionFailed) { // 条件写未生效（租约已被接管）：不补发完成事件，交由新持有者收敛
          this.leaseLostFlags.add(target.id);
          await this.#event(task.id, target.id, 'warn', `⚠ 目标 ${target.seq}. ${target.type}:${target.target} 租约已丢失，未写入完成状态`);
          return;
        }
        await this.#event(task.id, target.id, 'ok', `✓ 目标 ${target.seq}. ${target.type}:${target.target} 完成（channel=${manifest?.channel || '?'} / ${manifest?.chapters ?? '?'} 章节 / ${manifest?.files ?? '?'} 文件 / ${manifest?.failures ?? '?'} 失败）`);
        await this.#emitTaskSettled(task.id, settled);
        await this.#scheduleRearchive({ task, target, params }); // A5：配置了间隔则登记下次归档时刻（状态仍 done）
      }
    } catch (e) {
      await this.#handleTargetError({ target, task, attempt, maxAttempts, params, manifest, error: e });
    } finally {
      hb.stop();
      await this.#touchProgress(task.id, true);   // 目标终态强制刷 progress/summary（§13.3）
      await this.#finishTaskIfTerminal(task.id);
    }
  }
  #resolveParams(task, target) { // 任务覆盖 > 全局默认（config settings/tunables）> 代码默认（单管理员模型，无租户模板链）
    return { ...CODE_DEFAULTS, ...globalParams(), ...(pick(task, 'params') || {}), ...(pick(target, 'params') || {}) };
  }
  // 生效参数合成视图（任务级，不含目标级覆盖）：与 #resolveParams 同源（代码默认 < 全局 tunables < 任务行）。
  // A-05 起任务行只落用户显式键、默认值不再烘焙进行内，DB 里的 params_json 不再等于「这个任务实际用的参数」；
  // 本方法是观测/核对生效值的唯一出口（管理台参数中心排障、e2e 断言「非法值被清洗后回退默认」均依赖它）。
  // 只读不写库；任务行不存在时抛错（调用方按需降级）。
  async effectiveParams(taskId) {
    const store = await this.#ensureReady();
    const task = await store.getTask(String(taskId));
    if (!task) throw new Error(`任务不存在：${taskId}`);
    return this.#resolveParams(task, null);
  }
  // 周期重新归档（A5）：目标完成时把下次归档时刻写进 next_run_at，状态保持 done。
  // 为何不把状态改回 pending：① done 行不占 uq_targets_inflight 部分唯一索引，同 URL 仍可被其他
  // 任务提交（周期监控不应锁死该 URL）；② progress/summary 的 done 计数与任务终态收敛语义不变；
  // ③ 崩溃后 schedule 天然在库，无需额外持久化。到点后由 #sweepRearchive 翻回 pending。
  // 间隔越界（<1min 或 >365d）时 clamp 到边界并记 warn——静默丢弃会让用户以为配了却没生效。
  async #scheduleRearchive({ task, target, params }) {
    const raw = Number(params?.rearchiveIntervalMs);
    if (!Number.isFinite(raw) || raw <= 0) return; // 未配置（默认 0）：不写 next_run_at，done 行保持无调度
    // P3 修复（2026-10-15 收口三轮）：整个函数必须自兜底。它跑在 #executeTarget 的 try 内，一旦
    // updateTarget 抛错（目标行被维护清理删掉、DB 抖动），异常会穿到外层 catch 进 #handleTargetError，
    // 把一个**已经成功 done** 的目标翻成 pending/failed——用户看到「采集成功了却显示失败」。
    // 周期登记是附加能力，失败只记 dim，绝不反噬主链路结果。
    try {
      const store = await this.#store();
      const interval = Math.min(REARCHIVE_MAX_MS, Math.max(REARCHIVE_MIN_MS, raw));
      if (interval !== raw) {
        await this.#event(task.id, target.id, 'warn',
          `周期归档间隔 ${raw}ms 越界，已按边界 ${interval}ms 执行（允许范围 ${REARCHIVE_MIN_MS}～${REARCHIVE_MAX_MS}ms）`);
      }
      const nextAt = Date.now() + interval;
      const saved = await store.updateTarget(target.id, { nextRunAt: nextAt, whereLeaseOwner: this.workerId });
      if (!saved) return; // 租约已被接管（写未生效）：不补发登记事件，交给新持有者
      await this.#event(task.id, target.id, 'step',
        `↻ 已登记周期归档：下次将于 ${new Date(nextAt).toISOString()} 重跑（间隔 ${Math.round(interval / 60000)} 分钟）`);
    } catch (e) {
      try { log.dim(`周期归档登记失败（目标 ${target.id}，不影响本次采集结果）：${e?.message || e}`); } catch { /* ignore */ }
    }
  }
  async #handleTargetError({ target, task, attempt, maxAttempts, params, manifest, error }) {
    const store = await this.#store();
    const msg = String(error?.message || error);
    try {
      if (this.leaseLostFlags.has(target.id)) { // 租约已丢：不写失败/重试状态（行归新持有者，写入即覆盖其状态）
        await this.#event(task.id, target.id, 'warn', `⚠ 目标 ${target.seq}. ${target.type}:${target.target} 租约丢失，跳过失败状态写入：${msg}`);
        return;
      }
      if (this.cancelFlags.has(target.id) || this.#isTaskCancelled(task.id)) { // 协停（缺陷②）：目标级或任务级取消标志都算
        const canceled = await store.updateTarget(target.id, {
          status: 'canceled', error: `任务被取消（协停）：${msg}`,
          whereLeaseOwner: this.workerId, whereStatuses: ['running'],
        });
        if (canceled) await this.#event(task.id, target.id, 'warn', `⏹ 目标已协停取消（${msg}）`);
        return;
      }
      if (isRetryableError(error) && attempt < maxAttempts) {
        // 指数退避 + jitter：scheduleRetry 现为 async 且已 await——nextRunAt 先落库，紧随的
        // updateTarget({status:'pending'}) 不再与它竞态（原 fire-and-forget 偶发把退避时刻丢掉，目标被立即重领）
        // P2 修复（2026-10-15 收口三轮）：补 leaseOwner/leaseExpiresAt 清空。原实现只改 status，
        // 而 claimTarget 的租约闸（lease_owner 非空且未过期就不领）会把这行挡到 lease_expires_at
        // （≤ leaseMs=120s）——快速失败的重试退避被拉平到租约剩余时间，用户看到「失败了却半天不重试」。
        // resume 与周期 sweep 早就清租约，唯独重试/refetch 漏了（store.mjs:266-269 自述为待收口项）。
        // 两处写都带租约条件（仍持租约且 running）：租约已丢时写不生效，不覆盖新持有者。
        const nextRunAt = await this.queue.scheduleRetry({ ...target, params }, error, attempt,
          { whereLeaseOwner: this.workerId, whereStatuses: ['running'] });
        const retried = await store.updateTarget(target.id, {
          status: 'pending', error: msg, leaseOwner: null, leaseExpiresAt: null,
          whereLeaseOwner: this.workerId, whereStatuses: ['running'],
        });
        if (retried) await this.#event(task.id, target.id, 'warn', `↻ 目标失败将重试（attempt ${attempt}/${maxAttempts}）：${msg}`, { nextRunAt });
      } else {
        // 终态失败与任务收敛同事务落库（§10.2，同 #executeTarget 成功路径）：防「目标已 failed、任务仍 running」读窗口
        const settled = await this.#convergeTargetAndTask({
          targetId: target.id, taskId: task.id,
          targetPatch: { status: 'failed', error: msg, whereLeaseOwner: this.workerId, whereStatuses: ['running'] },
        });
        if (settled?.conditionFailed) { // 条件写未生效（租约已被接管）：不补发失败事件，交由新持有者收敛
          this.leaseLostFlags.add(target.id);
          await this.#event(task.id, target.id, 'warn', `⚠ 目标 ${target.seq}. ${target.type}:${target.target} 租约已丢失，未写入失败状态`);
          return;
        }
        await this.#event(task.id, target.id, 'err', `✗ 目标失败（attempt ${attempt}/${maxAttempts}${isRetryableError(error) ? '，重试耗尽' : '，不可重试'}）：${msg}`);
        await this.#emitTaskSettled(task.id, settled);
        // 目标收敛为 failed 同样是收敛点：error 信号存在才可能触发 LLM autoTune（无 key/开关关闭时静默同 done 路径）
        await this.#autoTune({ target, manifest: manifest || null, params, error: msg });
      }
    } catch (e2) {
      try { await store.updateTarget(target.id, { status: 'failed', error: `${msg}（状态落库失败：${e2.message}）` }); } catch { /* ignore */ }
    }
  }
  async #runIntegrity({ target, task, manifest, outDir, params }) { // ③ checkTarget（§4.9）；失败不阻断目标终态
    try {
      const { checkTarget, synthesizeProgress } = await import('./integrity.mjs');
      if (typeof checkTarget !== 'function') return;
      const store = await this.#store();
      const freshTarget = await store.getTarget(target.id);
      // T7-07（时间窗陈旧）：入参 task 是 #executeTarget 派发前取的快照——refetch/resume 把任务从终态
      // 翻回 queued 时，本目标的 startedAt 会在下面 L343 之后才写库，而 finished_at 仍是上一轮旧值。
      // 用这份陈旧快照算 [5a] 时间窗，本轮刚抓出的 fetchedAt 必然落在窗口外 → time_range 误判失败 →
      // 触发无谓的补抓计划。故此处重读任务行：同一 listTargets 快照、同一事件循环片段内完成，行级一致。
      let taskRow = task;
      try { taskRow = (await store.getTask(task.id)) || task; } catch { /* 读失败退回原快照 */ }
      // [1c] 一致性：并发目标终态会彼此穿插，progress 若读 task 行可能滞后于 status ——
      // 以同一 listTargets 快照经 synthesizeProgress 现场合成 progress/targets 视图传入（F-18 口径唯一出处，
      // 与 reconcile.recheckTarget 一致：total 只按 DB 行、canceled 计入 skipped；合成 skipped 条目无行不入对照，
      // UI 侧 progress_json 仍含之），保证逐字段一致
      const rowsNow = await store.listTargets(taskRow.id);
      const taskView = { ...taskRow, progress: synthesizeProgress(rowsNow), targets: rowsNow };
      const report = await checkTarget({ target: freshTarget, task: taskView, manifest, targetDir: outDir, params });
      if (!report) return null;
      const integritySaved = await store.updateTarget(target.id, {
        integrity: report, whereLeaseOwner: this.workerId, whereStatuses: ['running'],
      });
      if (!integritySaved) return null; // 租约已被接管：不再写完整性报告/补发事件（新持有者接管）
      const bad = (report.checks || []).filter(c => !c.ok).map(c => c.type);
      await this.#event(task.id, target.id, report.passed ? 'info' : 'warn',
        `完整性校验${report.passed ? '通过' : `未通过（${bad.join('/') || '未知原因'}）`}`,
        { checks: (report.checks || []).map(c => ({ type: c.type, ok: c.ok })), ...(report.warnings?.length ? { warnings: report.warnings } : {}) });
      if (!report.passed && report.plan) {
        await this.#event(task.id, target.id, 'warn', `已生成补抓计划：${report.plan.forceAll ? '整目标重抓' : `${(report.plan.urls || []).length} 个 URL`}`, { urls: report.plan.urls || [], reason: report.plan.reason });
      }
      return report; // 供 #autoTune 消费 integrityReasons 信号
    } catch (e) {
      await this.#event(target.taskId, target.id, 'dim', `完整性校验跳过：${e?.message || e}`);
      return null;
    }
  }
  async #autoTune({ target, manifest, params, integrity = null, error = null }) {
    try {
      // F-09：任务级 autoTune 开关（params.autoTune）优先于全局总开关——显式 false 强制关闭；
      // 显式 true 强制开启（全局关闭也执行）；未设置沿用全局 autoTuneEnabled
      if (params?.autoTune === false) return;
      if (params?.autoTune !== true) {
        try { if (getConfigRaw().autoTuneEnabled === false) return; } catch { /* 配置缺席：默认开启 */ } // 全局总开关（configStore tunables）
      }
      // 信号门（§11.3：不在每次完成都调 LLM）：通道异常 / maxDepth 截断 / 页面失败 / 完整性未过 / 目标执行错误
      // 任一存在才调用；正常完成（无信号）完全静默
      const anomalies = Array.isArray(manifest?.anomalies) ? manifest.anomalies : [];
      const integReasons = Array.isArray(integrity?.reasons) ? integrity.reasons.map(String) : [];
      const failures = Number(manifest?.failures) || 0;
      const truncated = manifest?.stats?.truncatedByMaxDepth === true;
      if (!anomalies.length && !truncated && !failures && !integReasons.length && error == null) return;
      const llm = await import('../crawler/llmAgent.mjs');
      if (typeof llm.autoTuneParams !== 'function') return; // ⑥ 未交付：静默降级
      // stats 契约（llmAgent.autoTuneParams 入参）：任务统计摘要 + 当前生效参数
      const anomalyCount = (type) => { // 异常计数：优先 msg 前缀数字（如「3 个页面返回 403」），无则按条目计 1
        const a = anomalies.find(x => x && x.type === type);
        if (!a) return 0;
        const m = /(\d+)/.exec(String(a.msg || ''));
        return m ? Number(m[1]) : 1;
      };
      const stats = {
        url: target.target,
        channel: manifest?.channel ?? null,
        strategy: manifest?.strategy ?? null,
        sections: Number(manifest?.sections) || 0,
        chapters: Number(manifest?.chapters) || 0,
        files: Number(manifest?.files) || 0,
        failures,
        http403: anomalyCount('http_403'),
        http404: anomalyCount('http_404'),
        emptyContents: anomalyCount('empty_content'),
        truncated,
        integrityReasons: integReasons,
        currentParams: params || {},
        ...(error != null ? { error: String(error) } : {}), // additive：目标执行错误信息（failed 收敛路径）
      };
      const tuned = await Promise.race([
        Promise.resolve(llm.autoTuneParams(stats)).catch(() => null),
        new Promise(r => { const t = setTimeout(() => r(null), 10000); if (typeof t.unref === 'function') t.unref(); }), // 超时 10s → null（§4.8）
      ]);
      if (!tuned || typeof tuned !== 'object') return; // 无 key/异常/超时/解析失败：完全静默，不写事件（§11.3）
      const store = await this.#store();
      const sug = tuned.params && typeof tuned.params === 'object' ? tuned.params : {};
      const reason = String(tuned.reason || '');
      if (!Object.keys(sug).length) { // LLM 已响应但无可应用参数
        await this.#event(target.taskId, target.id, 'dim', `autoTune：LLM 无建议${reason ? `（${reason}）` : ''}`);
        return;
      }
      // 只写目标 params（下次 resume/refetch 的调整基础），不污染任务/全局参数；autoTuned 标记沿用既有行为。
      // P1（丢失更新）：原实现在 LLM 调用前先读一次 t.params、调用返回后才合并写回——那期间任何并发
      // refetch/resume 对同一目标 params 的写入都会被本次「基于旧快照的全量覆盖」静默冲掉。
      // 修法（最低风险、契约不变）：把读挪到写之前且两者之间不插入 await——store 访问器全同步
      // （node:sqlite），读+合并+调用写在同一个事件循环片段内完成，并发写要么整体发生在本读之前、
      // 要么整体发生在本写之后，不存在「读到旧值又覆写新值」的窗口。
      const cur = store.getTarget(target.id);
      const merged = { ...(pick(cur, 'params') || {}), ...sug, autoTuned: true };
      const tunedSaved = await store.updateTarget(target.id, { params: merged, whereLeaseOwner: this.workerId });
      if (!tunedSaved) return; // 租约已被接管：不写参数、不补发事件
      await this.#event(target.taskId, target.id, 'info',
        `autoTune：LLM 建议已应用（${reason || '无理由'}）：${Object.entries(sug).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    } catch { /* 静默 */ }
  }

  // ===== resume（§8.2）/ refetch（§9.4）/ cancel（R2）/ pause（F-14）/ stop =====
  // awaitSettle:false 供 HTTP 层使用——只等「接受/拒绝」结论（入队完成即返回），不等任务终态。
  // 默认 true 保持原语义（submit 风格：resolve 于任务终态）。原实现路由 await 本方法，而本方法
  // 末尾 return #awaitTask（终态才 resolve），导致 POST /resume 把 HTTP 请求挂到全部目标跑完
  // （8 目标实测 ~31s > smoke 客户端 30s 超时 → 步骤④以 "The operation was aborted due to
  // timeout" 失败；引擎本身正常，仅 HTTP 响应被无界延长）。
  async resume(taskId, { awaitSettle = true } = {}) {
    const store = await this.#ensureReady();
    const task = await store.getTask(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (['queued', 'running'].includes(task.status)) throw new Error('任务仍在进行中，无需续跑');
    this._pausedTasks.delete(String(taskId)); // resume 即解除暂停语义（路由已先调 unfreeze，此处兜直接调用方）
    // F-03：cancel 立即返回而在跑目标异步排空——排空完成前 resume 会把协停中的目标重新入队、任务翻回
    // queued，把「取消意图」静默撤销（终态被翻成 completed 而目标仍 canceled）。此处先等待本任务在跑
    // 目标排空（上限 leaseMs），仍未排空则显式拒绝，绝不复活任务
    const drainDeadline = Date.now() + this.leaseMs;
    const stillInflight = () => [...this.inflight.values()].some(v => v.taskId === taskId);
    while (stillInflight() && Date.now() < drainDeadline) {
      await new Promise(r => { const t = setTimeout(r, 100); if (typeof t.unref === 'function') t.unref(); });
    }
    if (stillInflight()) throw new Error('任务仍有在跑目标未排空，拒绝续跑（请稍后重试或先取消任务）');
    this.taskCancelFlags.delete(String(taskId)); // 协停任务经 resume 重新激活：清除取消标志（后续目标不再被旧取消协停）
    // resume 对账（③ planResume：integrity 判定 + forceUrls/forceAll 注入 + resume_skip/repair_refetch 事件）
    let plan = { resumable: [], skipped: [], keepSchedule: [] };
    try { const { planResume } = await import('./reconcile.mjs'); plan = (await planResume(taskId)) || plan; } catch (e) {
      await this.#event(taskId, null, 'warn', `resume 对账降级：${e?.message || e}`);
    }
    // A-04（resume 退避保留修复）：keepSchedule 条目形如 { id, nextRunAt }（原退避时刻随集合上交），
    // 兼容旧字符串形态（旧行为语义=保留行上原值，此时原值以 requeue 跳过键后的 DB 值为准）。
    const keepMap = new Map();
    for (const e of (plan.keepSchedule || [])) {
      if (e && typeof e === 'object') keepMap.set(String(e.id), Number(e.nextRunAt) || 0);
      else keepMap.set(String(e), null); // null=沿用行上原值（requeue 已跳过 next_run_at 键）
    }
    let enqueued = 0;
    for (const tid of (plan.resumable || [])) {
      const t = await store.getTarget(tid);
      if (!t) continue;
      // ③ planResume 已做 attempt 门控与 forceUrls/forceAll 注入；此处防御性兜底（attempt 耗尽的非 done 目标不复活）
      if (t.status !== 'done' && (Number(t.attempt) || 0) >= (Number(t.maxAttempts) || 3)) {
        await store.updateTarget(tid, { status: 'failed', error: pick(t, 'error') || '重试次数耗尽' });
        await this.#event(taskId, tid, 'warn', `目标 ${t.target} 重试次数耗尽，置 failed`);
        continue;
      }
      // A-04：keepSchedule 内的行【显式写回 planResume 上交的原 next_run_at】——这些是失败重试的指数退避
      // 还没到点的行，resume 是用户显式续跑，不应把退避时刻提前。修复前本 keep 分支不带 nextRunAt，
      // 而 requeue 已把该键无条件清成 0——keep 分支保住的只是 0，退避保护整体失效（P2 注释所述
      // 「原实现在 requeue 内保留」的保留值自此才真正存活）。
      const keepNext = keepMap.get(String(tid));
      await store.updateTarget(tid, keepNext !== undefined
        ? { status: 'pending', ...(keepNext ? { nextRunAt: keepNext } : {}), error: null, leaseOwner: null, leaseExpiresAt: null }
        : { status: 'pending', nextRunAt: Date.now(), error: null, leaseOwner: null, leaseExpiresAt: null });
      enqueued++;
    }
    for (const s of (plan.skipped || [])) await this.#event(taskId, s.id, 'dim', `续跑跳过目标：${s.reason || ''}`);
    // 无目标可跑的快速收敛（缺陷①修复）：resumable=0 且无在跑目标时不置 queued——任务收敛只由目标终态事件触发
    // （#finishTaskIfTerminal），无目标入队即无事件，置 queued 会永久卡死且 resume 等待者泄漏。此时按目标状态
    // 归位终态：全 canceled→canceled；曾取消的任务保持 canceled；其余沿用 #finishTaskIfTerminal 判定规则
    // （全败→failed，有成功→completed）；无 DB 目标行（全撞键/非法合成）→completed（与 submit 快路径同口径）。
    const hasInflight = [...this.inflight.values()].some(v => v.taskId === taskId);
    if (enqueued === 0 && !hasInflight) {
      let rows = null;
      try { rows = await store.listTargets(taskId); } catch { rows = null; }
      const judged = this.#judgeTerminalFromRows(rows, task.status);
      if (judged) {
        this._startedTasks.delete(taskId);
        await this.#touchProgress(taskId, true); // 重算 progress/summary 后落终态（§13.3 强制刷）
        await store.updateTask(taskId, { status: judged, finishedAt: Date.now(), error: null });
        await this.#writeTaskMirror(taskId);
        await this.#event(taskId, null, 'step', `↻ 任务续跑：无可跑目标，任务保持终态 ${judged}（入队 0 个目标，跳过 ${(plan.skipped || []).length} 个）`);
        if (!awaitSettle) { // HTTP 层：任务已是终态且无新入队，登记等待者无意义；fire-and-forget settle 释放既有等待者（submit 等）
          void this.#settle(taskId);
          return { ok: true, enqueued: 0, skipped: (plan.skipped || []).length };
        }
        const settled = this.#awaitTask(taskId); // 先登记等待者再 settle，避免快路径 resolve 落空
        await this.#settle(taskId);
        return settled;
      }
      // judged=null（对账降级且目标行含未终态/不可读）：无法安全判定 → 回退常规入队路径（宁可多唤醒一轮，不误判终态）
    }
    // T7-07（时间窗陈旧，同 refetchTarget）：resume 从终态翻回 queued 时同样清掉 finished_at——
    // 上一轮的 finished_at 会把 [5a] 时间窗上界停在过去，本轮重抓产物的 fetchedAt 落在窗外即误判失败。
    // started_at 不在此清（由 #executeTarget 防抖写刷新），保留「任务首次启动」语义。
    await store.updateTask(taskId, { status: 'queued', error: null, finishedAt: null }); // progress 保留（§4.3 refetch 同款语义）
    this._startedTasks.delete(taskId);
    await this.#writeTaskMirror(taskId);
    await this.#event(taskId, null, 'step', `↻ 任务续跑：入队 ${enqueued} 个目标，跳过 ${(plan.skipped || []).length} 个`);
    if (!awaitSettle) { // HTTP 层：接受即返回（入队已完成）；任务终态由引擎事件照常收敛，既有等待者（submit）不受影响
      this.queue.enqueue(taskId);
      return { ok: true, enqueued, skipped: (plan.skipped || []).length };
    }
    const pending = this.#awaitTask(taskId); // 先登记等待者（快速完成时不丢 resolve）
    this.queue.enqueue(taskId);
    return pending;
  }
  // resume 快速收敛的终态归属判定（缺陷①）：无可跑目标时任务应落哪个终态。
  // 返回 null = 无法安全判定（目标行缺失/不可读/含未终态行，调用方回退常规入队路径）。
  #judgeTerminalFromRows(rows, currentStatus) {
    if (!Array.isArray(rows)) return null;
    if (rows.length === 0) return 'completed'; // 无 DB 目标行（全撞键/非法合成）：无可跑，按完成收敛
    if (!rows.every(r => TARGET_TERMINAL.includes(r.status))) return null; // 含未终态行：不判定
    if (rows.every(r => r.status === 'canceled')) return 'canceled';       // 全部已取消：回到 canceled
    if (String(currentStatus || '') === 'canceled') return 'canceled';     // 曾被取消的任务：保持取消（混合 done+canceled 不翻转）
    const failed = rows.filter(r => r.status === 'failed').length;
    return failed === rows.length ? 'failed' : 'completed'; // 其余沿用 #finishTaskIfTerminal 判定规则
  }
  async refetchTarget({ targetId, taskId, urls, all, reason } = {}) { // 目标级补抓唯一执行体（§6.1 路由背后）
    const store = await this.#ensureReady();
    if (!taskId) throw new Error('refetchTarget 缺少 taskId（防跨任务写入，调用方必须声明任务归属）');
    const t = await store.getTarget(targetId);
    if (!t) throw new Error(`目标不存在：${targetId}`);
    if (String(pick(t, 'taskId', 'task_id')) !== String(taskId)) throw new Error(`目标 ${targetId} 不属于任务 ${taskId}`);
    // F-04：执行中的目标拒绝补抓——原实现无条件置 pending 会被立即领取，与在跑执行体互相覆盖状态行，
    // 补抓被静默吞掉且 params 残留 forceAll/forceUrls。拒绝并返回明确错误（路由层转 400）
    if (String(pick(t, 'status') || '') === 'running' || this.inflight.has(targetId)) {
      await this.#event(String(pick(t, 'taskId', 'task_id')), targetId, 'warn', `⏺ 目标补抓被拒绝：目标执行中（status=${pick(t, 'status')}），请等待其终态后再发起`);
      return { ok: false, error: '目标执行中，拒绝补抓：请等待其终态后再发起' };
    }
    // A-06①：canceled 任务名下的目标拒绝补抓——任务 canceled 不在终态复活条件（whereStatuses 白名单
    // 仅 completed/failed/interrupted），置 pending 后 claimTarget 要求父任务 queued/running、planResume
    // 亦跳过 canceled 任务（task_cancel_corstop）→ 永久僵尸行且占位 uq_targets_inflight 锁死同 URL。
    // 显式拒绝并提示先 resume 复活任务（resume 内 canceled 目标有「取消→反悔→继续」闭环，F-29）。
    const task = await store.getTask(String(pick(t, 'taskId', 'task_id') || ''));
    if (task && String(task.status) === 'canceled') {
      await this.#event(String(pick(t, 'taskId', 'task_id')), targetId, 'warn', '⏺ 目标补抓被拒绝：任务已取消（canceled），请先 resume 复活任务后再发起');
      return { ok: false, error: '任务已取消（canceled），拒绝补抓：请先 resume 复活任务后再发起' };
    }
    const pj = { ...(pick(t, 'params') || {}) };
    if (Array.isArray(urls) && urls.length) pj.forceUrls = urls.map(String);   // 系统保留键注入，不碰用户可配键（§9.4/§11.1）
    if (all === true || !Array.isArray(urls) || urls.length === 0) pj.forceAll = true; // 无明细 → 整目标强制重抓
    pj.forceReason = String(reason || (pj.forceAll ? '手动整目标重抓' : '手动补抓指定 URL'));
    // P2 修复（2026-10-15 收口三轮）：补 leaseOwner/leaseExpiresAt 清空。原实现只改 status/nextRunAt，
    // 而 claimTarget 的租约闸会把这行挡到 lease_expires_at（≤ leaseMs=120s）——刚完成的目标被手动
    // 补抓时「点了不动」最长 2 分钟。resume 与周期 sweep 早就清租约，唯独 refetch 漏了。
    const updated = await store.updateTarget(targetId, { params: pj, status: 'pending', nextRunAt: Date.now(), error: null, leaseOwner: null, leaseExpiresAt: null });
    if (task && TASK_TERMINAL.includes(task.status)) {
      // T7-07（时间窗陈旧）：复活终态任务时一并清掉 finished_at——refetch/resume 后本轮新产物的
      // fetchedAt 必然晚于上一轮的 finished_at，留着旧值会让完整性校验 [5a] 的时间窗上界停在过去，
      // 把刚抓好的内容判成「不在任务时间窗内」并触发无谓补抓。started_at 由 #executeTarget 的
      // 防抖写（_startedTasks.delete 后重入即刷新）覆盖，此处不清，保留「任务首次启动」语义。
      // P2 修复（2026-10-15 收口三轮）：带 whereStatuses 状态条件（同 sweep 复活路径）。原实现
      // 「读-判-写」非原子，与 cancel 并发时会把 canceled 任务翻回 queued 复活。
      const revived = await store.updateTask(task.id, {
        status: 'queued', finishedAt: null, error: null,
        whereStatuses: ['completed', 'failed', 'interrupted'],
      });
      if (revived) {
        this.taskCancelFlags.delete(String(task.id)); // 取消过的任务重新激活：清除协停标志（同 resume 语义）
        this._startedTasks.delete(task.id);
        await this.#writeTaskMirror(task.id);
      }
      // revived===null：状态已被他人改掉（并发 cancel 等）——目标行仍已置 pending 入队，任务状态不动
    }
    await this.#event(t.taskId, targetId, 'step', `↺ 目标补抓入队：${pj.forceAll ? 'forceAll' : `forceUrls×${pj.forceUrls.length}`}（${pj.forceReason}）`);
    this.queue.enqueue(t.taskId);
    return { ok: true, target: updated };
  }
  async cancel(taskId) { // queued 目标→canceled；running 目标发协停标志；任务→canceled
    const store = await this.#ensureReady();
    const task = await store.getTask(taskId);
    if (!task) return false;
    if (TASK_TERMINAL.includes(task.status)) return false;
    this._pausedTasks.delete(String(taskId)); // 取消即解除暂停语义（进程内登记同步摘除，防 #onClaimed 误拦截复活行）
    this.taskCancelFlags.add(String(taskId)); // 任务级协停标志（缺陷②）：执行体 cancelled 回调 + 领取竞态闸共用
    const rows = await store.listTargets(taskId);
    let canceledQueued = 0;
    const runningIds = [];
    for (const r of rows) {
      if (r.status === 'pending') {
        await store.updateTarget(r.id, { status: 'canceled', error: '任务被取消（协停）', leaseOwner: null, leaseExpiresAt: null });
        canceledQueued++;
      } else if (r.status === 'running') {
        this.cancelFlags.add(r.id); // 协停：执行体在检查点响应，跑完标 canceled（结果保留）
        runningIds.push(r.id);
      }
    }
    await store.updateTask(taskId, { status: 'canceled', finishedAt: Date.now() });
    await this.#writeTaskMirror(taskId);
    await this.#event(taskId, null, 'warn', `⏹ 任务已取消：排队目标 ${canceledQueued} 个置 canceled，在跑 ${runningIds.length} 个协停中`);
    // P3 修复（2026-10-15 收口三轮）：补一次收敛扫描。cancel 的扫描与领取循环存在竞态——「已领取
    // 未派发」的行由 #cancelClaimedTarget 单独落 canceled，但 cancel() 扫描之后才变 pending 的兄弟行
    // （或扫描与领取交叉的那些）会留在 pending。这些 stray 行在 UI 可见，且 planResume 会按
    // task_cancel_corstop 永远跳过它们（ canceled 任务名下不复活），没有任何路径能清掉。
    // #convergeAfterCancelSweep 内部循环直到全终态或不再变化，天然收敛。
    await this.#convergeAfterCancelSweep(taskId);
    await this.#settle(taskId); // 终态 → resolve 等待者
    return true;
  }

  // ===== pause（F-14/C-2）/ unfreeze（F-14/C-9）：任务级冻结/解冻唯一权威（引擎内聚，表现层只透传）=====
  // 冻结模型（DB 可见）：pause 把任务全部待领取（pending）目标的 next_run_at 推迟到超远期——
  // claimTarget 的 next_run_at 过滤天然不领取，#admission 领取闸再对超远期行双检拒绝；在跑目标不受影响
  //（自然收尾语义，与 cancel 的协停严格区分）。解冻：C-9 unfreeze 或 resume 对账 requeue（next_run_at=0）。
  // 冻结状态以 DB 行为准（无进程内标志位）：表现层直写/外部解冻不会留下「永远冻结」的幽灵状态
  async pause(taskId) { // C-2：返回 { deferred } = 冻结登记的待领取目标数
    const store = await this.#ensureReady();
    const task = await store.getTask(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (TASK_TERMINAL.includes(task.status)) return { deferred: 0 }; // 终态任务无可冻结（幂等 no-op，不 throw）
    const key = String(taskId);
    // 先登记后冻结：保证「登记集合已含本任务」严格早于「扫描目标行」——反向顺序会在两步之间留出窗口，
    // 期间被领取的行经 #onClaimed 看不到暂停态而照常执行（pause 穿透）。登记在前则最坏情况只是
    // 某行被 #pauseClaimedTarget 提前按哨兵冻结，随后本循环又幂等写一次同值哨兵，无行为差异。
    this._pausedTasks.add(key);
    const rows = await store.listTargets(taskId);
    let deferred = 0;
    for (const r of rows) {
      // P2（重复计数）：已处于暂停冻结态（超远期 next_run_at）的 pending 目标不再计入 deferred——
      // 重复 pause 会把同一批目标反复计数（deferred 随调用次数虚增）。判定口径与 unfreeze 的
      // PAUSE_DETECT_MS 完全一致，保证「pause→unfreeze→pause」的计数可对账。
      if (r.status === 'pending' && !isPauseFrozen(pick(r, 'nextRunAt', 'next_run_at'))) {
        await store.updateTarget(r.id, { nextRunAt: Date.now() + PAUSE_HORIZON_MS });
        deferred++;
      }
    }
    await this.#event(taskId, null, 'step', `⏸ 任务已暂停：待领取目标 ${deferred} 个冻结（在跑目标自然收尾；resume 恢复）`);
    return { deferred };
  }
  async unfreeze(taskId) { // C-9：清除本任务暂停冻结并返回解冻目标数；对 queued/running 暂停场景不 throw
    this._pausedTasks.delete(String(taskId)); // 进程内暂停登记同步摘除（解冻后 #onClaimed 不再拦截）
    let n = 0;
    try {
      const store = await this.#store();
      const rows = await store.listTargets(taskId);
      for (const r of rows) {
        if (r.status === 'pending' && isPauseFrozen(pick(r, 'nextRunAt', 'next_run_at'))) {
          await store.updateTarget(r.id, { nextRunAt: Date.now() - 1 });
          n++;
        }
      }
    } catch { /* DB 抖动：如实返回已解冻数 */ }
    return { unfrozen: n };
  }
  #stopPromise;
  stop() { // 面板停止标志与进程信号可能重叠，所有调用方都须等同一轮停机结束。
    return this.#stopPromise ??= this.#drain();
  }
  async #drain() { // 停轮询、等待 in-flight 完成或租约到期
    this.stopping = true;
    if (this._rearchiveTimer) { clearInterval(this._rearchiveTimer); this._rearchiveTimer = null; } // A5：停扫描
    this.queue.enqueue(); // 唤醒循环退出
    const timeout = (ms) => new Promise(r => { const t = setTimeout(r, ms); if (typeof t.unref === 'function') t.unref(); });
    // #boot 失败（降级为告警）时 loopPromise 恒为 null：此时无循环可等，直接跳过 race，
    // 否则 Promise.race([undefined, timeout(leaseMs)]) 会空等满整个租约期（构造失败即停机场景 120s 白等）
    if (!this.loopPromise) { await this.#closeEventBuffer(); return; }
    await Promise.race([this.loopPromise.catch(() => {}), timeout(this.leaseMs)]);
    const ps = [...this.inflight.values()].map(v => v.promise?.catch?.(() => {}));
    if (ps.length) await Promise.race([Promise.allSettled(ps), timeout(this.leaseMs)]);
    await this.#closeEventBuffer();
  }
  async #closeEventBuffer() {
    try { await getEventBuffer().close(); } catch { /* ignore */ }
    for (const [taskId, set] of [...this._waiters]) { // 兜底 resolve 全部等待者（避免外部 await 挂死）
      this._waiters.delete(taskId);
      let result;
      try {
        result = await this.#buildSubmitResult(taskId);
        const synthetic = this._syntheticTargets.get(taskId) || []; // 与 #settle 同口径：等待者快照含撞键/非法合成条目
        if (synthetic.length) result = { ...result, targets: [...(result.targets || []), ...synthetic] };
      } catch { result = { taskId, targetsDone: 0, targets: [...(this._syntheticTargets.get(taskId) || [])] }; }
      for (const res of set) { try { res(result); } catch { /* ignore */ } }
    }
  }

  // ===== 任务收敛：progress/summary/镜像/终态判定/等待者 =====
  async #touchProgress(taskId, force = false) { // §13.3：≥2s 或目标终态才 UPDATE
    const now = Date.now();
    const last = this._progressTouchAt.get(taskId) || 0;
    if (!force && now - last < 2000) return;
    this._progressTouchAt.set(taskId, now);
    try {
      const store = await this.#store();
      const rows = await store.listTargets(taskId);
      const synthetic = this._syntheticTargets.get(taskId) || [];
      const progress = { total: rows.length + synthetic.length, done: 0, failed: 0, skipped: synthetic.length, running: 0 };
      for (const r of rows) {
        if (r.status === 'done') progress.done++;
        else if (r.status === 'failed') progress.failed++;
        else if (r.status === 'skipped' || r.status === 'canceled') progress.skipped++;
        else if (r.status === 'running') progress.running++;
      }
      const patch = { progress };
      if (force) patch.summary = await this.#buildSummary(rows); // summary 只在目标终态重算
      await store.updateTask(taskId, patch);
    } catch { /* ignore */ }
  }
  #buildSummary(rows) { // §3.1 聚合公式（冻结）：五字段求和；channel 全体一致取该值否则 'mixed'
    // 纯同步聚合（无 IO）：finishTargetAndTask 的事务回调依赖同步返回——异步化会把 Promise 序列化成 summary={}
    let sections = 0, chapters = 0, files = 0, bytes = 0, failures = 0;
    const channels = [];
    for (const r of rows) {
      const m = asManifest(pick(r, 'result'));
      if (!m) continue;
      sections += Number(m.sections) || 0;
      chapters += Number(m.chapters) || 0;
      files += Number(m.files) || 0;
      bytes += Number(m.bytes) || 0;
      failures += Number(m.failures) || 0;
      if (m.channel) channels.push(m.channel);
    }
    const summary = { sections, chapters, files, bytes, failures };
    summary.channel = (rows.length > 0 && channels.length === rows.length && channels.every(c => c === channels[0])) ? channels[0] : 'mixed';
    return summary;
  }
  // 目标终态 + 任务收敛（原子事务 store.finishTargetAndTask）的统一入口。
  // 任务行已被外部删除时（数据维护 clearTaskData 与在跑目标竞态）：finishTargetAndTask 事务内
  // updateTask 会抛「tasks 行不存在」，把目标终态一起拖失败。此时退化为「只写目标」：
  // 先取任务行，行不存在则跳过任务级收敛写，只落目标 patch（返回 taskFinished=false）。
  async #convergeTargetAndTask({ targetId, taskId, targetPatch }) {
    try {
      const store = await this.#store();
      const task = await store.getTask(taskId);
      if (!task) { // 任务行已删除（维护清理竞态）：只写目标终态，不做任务级收敛
        try {
          const only = await store.updateTarget(targetId, targetPatch);
          if (only === null) return { target: null, taskFinished: false, total: 0, conditionFailed: true };
        } catch { /* 目标行同样被删：无可写 */ }
        return { target: null, taskFinished: false, total: 0, taskMissing: true };
      }
      return await store.finishTargetAndTask({
        targetId, taskId, targetPatch,
        buildSummary: (rows) => this.#buildSummary(rows),
      });
    } catch (e) { // 事务失败：尽力把目标终态单独落库（收敛交由后续 #finishTaskIfTerminal 幂等补做）
      let conditionFailed = false;
      try {
        const only = await (await this.#store()).updateTarget(targetId, targetPatch);
        if (only === null) conditionFailed = true;
      } catch { /* ignore */ }
      return { target: null, taskFinished: false, total: 0, error: e?.message || String(e), ...(conditionFailed ? { conditionFailed: true } : {}) };
    }
  }
  // 原子收敛（store.finishTargetAndTask）成功后的镜像+终态事件补发：终态写已在事务内完成，
  // 此处只补 §13.3 镜像终态写与任务级事件；settled.taskFinished=false（未收敛/幂等跳过/任务行缺失）时为 no-op。
  // #finishTaskIfTerminal 对已终态任务幂等早退（只 settle 不重写不重发），故两条路径不会双发。
  async #emitTaskSettled(taskId, settled) {
    if (!settled?.taskFinished) return;
    await this.#writeTaskMirror(taskId);
    await this.#event(taskId, null, settled.status === 'completed' ? 'ok' : 'err',
      `${settled.status === 'completed' ? '🏁 任务完成' : '❌ 任务失败'}（失败目标 ${settled.failed}/${settled.total}）`);
  }
  // 任务终态收敛（幂等）。@returns {Promise<boolean>} true = 本次已把任务收敛到终态或任务本已终态；
  // false = 仍有未终态目标行（或任务行缺失/DB 抖动），调用方可据此决定是否再扫一轮。
  async #finishTaskIfTerminal(taskId) {
    this._pausedTasks.delete(String(taskId)); // 终态任务不再有暂停语义（登记摘除，防进程内集合无界增长）
    try {
      const store = await this.#store();
      const task = await store.getTask(taskId);
      if (!task) return false; // 任务行已删除（维护清理/外部删行）：无任务可收敛，目标终态由各执行体自行落库
      // 幂等：终态不重写（防重复事件/状态翻转）；任务已随目标终态在 finishTargetAndTask 事务内收敛时走此早退
      if (TASK_TERMINAL.includes(task.status)) {
        if (task.status === 'completed') this.#hookAutoPublish(taskId); // 发布完成钩子（kv 幂等，见 #hookAutoPublish）
        await this.#settle(taskId);
        return true;
      }
      const rows = await store.listTargets(taskId);
      if (rows.length === 0) {
        if (task.status === 'queued') { // 全部目标撞键/非法：无行可跑，直接收敛
          await store.updateTask(taskId, { status: 'completed', finishedAt: Date.now(), summary: await this.#buildSummary(rows) });
          await this.#writeTaskMirror(taskId);
          this.#hookAutoPublish(taskId);
          await this.#settle(taskId);
          return true;
        }
        return false;
      }
      if (!rows.every(r => TARGET_TERMINAL.includes(r.status))) { await this.#touchProgress(taskId, false); return false; }
      // F-03：终态归属统一走 #judgeTerminalFromRows——全 canceled → canceled、曾取消的任务保持 canceled，
      // 不再把 canceled 目标计为「非 failed」而把取消任务收敛成 completed（rows 已全终态，判定不返回 null）
      // P3 修复（2026-10-15 收口三轮）：删掉 `|| (failed === rows.length ? ...)` 后备。上行已保证
      // rows 非空且全部终态，#judgeTerminalFromRows 在此必然返回 'canceled'/'failed'/'completed' 之一，
      // 永不返回 null——该后备不可达，留着会让读者误以为存在一条它覆盖的路径。
      const failed = rows.filter(r => r.status === 'failed').length;
      const status = this.#judgeTerminalFromRows(rows, task.status);
      await store.updateTask(taskId, { status, finishedAt: Date.now(), summary: await this.#buildSummary(rows) });
      await this.#writeTaskMirror(taskId); // 终态写（§13.3 镜像两次之二）
      await this.#event(taskId, null, status === 'completed' ? 'ok' : 'err', `${status === 'completed' ? '🏁 任务完成' : '❌ 任务失败'}（失败目标 ${failed}/${rows.length}）`);
      if (status === 'completed') this.#hookAutoPublish(taskId); // 发布完成钩子（fire-and-forget，不影响收敛）
      await this.#settle(taskId);
      return true;
    } catch { return false; /* 收敛失败不影响执行体 */ }
  }
  // 发布完成钩子（同族：A5 周期重归档 / autoTune 完成钩子之后的发布域钩子）。
  // 任务收敛 completed 时自动发布到 WordPress（开关：任务级 params.autoPublish > 全局 wpAutoPublish，
  // 默认关）。fire-and-forget：动态 import 防模块环（本文件纪律：外部域模块动态加载，缺席不炸）；
  // 幂等（kv wp:autoPublish:<taskId> + 进程内 in-flight）与全部异常吞吃在 publisher/autoPublish.mjs，
  // 绝不影响任务终态与引擎调度。
  #hookAutoPublish(taskId) {
    if (this.stopping) return;
    import('../publisher/autoPublish.mjs')
      .then(m => m.maybeAutoPublish(taskId, { getEngineStopping: () => this.stopping }))
      .catch(() => { /* 发布模块缺席（裁剪部署）：静默 */ });
  }
  async #buildSubmitResult(taskId) {
    const store = await this.#store();
    const rows = await store.listTargets(taskId);
    const targets = rows.map(r => ({ id: r.id, target: r.target, type: r.type, status: r.status }));
    const targetsDone = rows.filter(r => r.status === 'done').length;
    return { taskId, targetsDone, targets };
  }
  async #settle(taskId) { // 终态：解析 submit/resume 等待者（SubmitResult）
    this._progressTouchAt.delete(taskId); // F-40：progress 节流时间戳终态即清（防进程级 Map 只增不减）
    // F-40/P1（内存泄漏）：协停标志与 started 登记终态即清——原实现只在 resume/refetch 复活时清理，
    // 大量任务跑完后这两个进程级集合只增不减（cancel 过的任务标志永驻，还可能让同 id 复用时误协停）
    this.taskCancelFlags.delete(String(taskId));
    this._startedTasks.delete(String(taskId));
    const set = this._waiters.get(taskId);
    if (set) {
      this._waiters.delete(taskId);
      let result;
      try {
        result = await this.#buildSubmitResult(taskId);
        const synthetic = this._syntheticTargets.get(taskId) || [];
        // 修复（原 991 行）：此处曾引用 #buildSubmitResult 的局部变量 targets → ReferenceError；
        // 等待者集合已在上方删除，抛错即 submit()/resume() 永久挂死（全合成任务必触发）
        if (synthetic.length) result = { ...result, targets: [...(result.targets || []), ...synthetic] };
      } catch (e) { // 构建失败也必须 resolve 等待者（降级为合成条目快照，与成功路径同含 skipped 信息）
        try { log.warn(`settle 降级：SubmitResult 构建失败（taskId=${taskId}），仅返回合成条目：${e?.message || e}`); } catch { /* log 不可用不致命 */ }
        result = { taskId, targetsDone: 0, targets: [...(this._syntheticTargets.get(taskId) || [])] };
      }
      for (const res of set) { try { res(result); } catch { /* ignore */ } }
    }
    await this.#cleanupSyntheticTargets(taskId); // F-40：合成条目终态清理（等待者拿到快照后进行）
  }
  // F-40：有 DB 行的任务终态后删除内存合成条目（SubmitResult/镜像已消费，目标信息以 DB 行为准）；
  // 全合成任务（无 DB 行，目标信息仅存内存）保留——listSyntheticTargets 契约在终态后仍需可读
  //（/api/crawl skipped 探测、详情/列表归并依赖），其驻留由 #capSyntheticMap 容量上限约束
  async #cleanupSyntheticTargets(taskId) {
    try {
      const rows = await (await this.#store()).listTargets(taskId);
      if (rows.length > 0) this._syntheticTargets.delete(taskId);
    } catch { /* DB 不可用：保守保留 */ }
  }
  #capSyntheticMap() { // F-40：全合成条目 Map 容量上限（Map 保插入序，淘汰最旧任务条目）
    while (this._syntheticTargets.size > SYNTHETIC_MAP_CAP) {
      const oldest = this._syntheticTargets.keys().next().value;
      if (oldest === undefined) break;
      this._syntheticTargets.delete(oldest);
    }
  }
  #awaitTask(taskId) {
    return new Promise((res) => {
      let set = this._waiters.get(taskId);
      if (!set) { set = new Set(); this._waiters.set(taskId, set); }
      set.add(res);
    });
  }
  async #writeTaskMirror(taskId) { // _task.json 镜像（§13.3：消费方 D3 降级扫描/下载明文轨/老前端）
    try {
      const store = await this.#store();
      const task = await store.getTask(taskId);
      if (!task || !task.outputDir) return;
      const rows = await store.listTargets(taskId);
      const synthetic = this._syntheticTargets.get(taskId) || [];
      const base = {
        id: task.id,
        startedAt: pick(task, 'startedAt') ?? undefined,
        finishedAt: pick(task, 'finishedAt') ?? null,
        outputDir: task.outputDir,
        downloadToken: pick(task, 'downloadToken') || undefined,
        dbStatus: task.status, // additive：DB 原值（旧前端忽略未知字段）
      };
      if (task.error) base.error = task.error;
      if (rows.length === 1 && synthetic.length === 0) {
        // 单目标任务：完全沿用旧镜像形状（adminServer 单目标 normTask 口径）
        const r = rows[0];
        const result = asManifest(pick(r, 'result'));
        await saveTaskMeta(task.outputDir, { ...base, type: r.type, target: r.target, status: OLD_STATUS_MAP[task.status] || 'running', ...(result ? { result } : {}) });
      } else {
        // 多目标任务：{id, type, target:'<N> 个目标', status, summary, targets[], downloadToken, …}
        const types = new Set(rows.map(r => r.type));
        await saveTaskMeta(task.outputDir, {
          ...base,
          type: types.size === 1 ? [...types][0] : 'mixed',
          target: `${rows.length + synthetic.length} 个目标`,
          status: OLD_STATUS_MAP[task.status] || 'running',
          summary: pick(task, 'summary') || {},
          targets: [
            ...rows.map((r, i) => ({ id: r.id, seq: r.seq ?? i + 1, type: r.type, target: r.target, status: r.status })),
            // F-19：合成条目 seq 直接沿用 s.seq（submit 期已保证非空且不与 DB 行冲突），
            // 不再用 rows.length+i+1 位置重编号——那会与 DB 行 seq 碰撞（实测 targets seq=[2,2]）
            ...synthetic.map(s => ({ id: s.id, seq: s.seq, type: s.type, target: s.target, status: s.status, ...(s.conflictTaskId ? { conflictTaskId: s.conflictTaskId } : {}) })),
          ],
        });
      }
    } catch { /* 镜像失败不影响任务 */ }
  }
  async #event(taskId, targetId, level, msg, data) { // 引擎自身生命周期事件（目标执行期日志走 log.* + ALS 自动带上下文）
    try { getEventBuffer().push({ taskId, targetId: targetId ?? null, level, msg, ts: Date.now(), data }); } catch { /* ignore */ }
    try {
      const fn = { info: log.info, ok: log.ok, warn: log.warn, err: log.err, step: log.step, head: log.head, dim: log.dim }[level] || log.info;
      fn(msg);
    } catch { /* ignore */ }
  }
}

let _manager = null;
export function getManager(opts) { // 进程级单例（adminServer 与 smoke 共用；bench 自行 new 不受影响）
  if (!_manager) _manager = new TaskManager(opts);
  return _manager;
}
