// 续跑对账（模块③ reconcile）：启动对账 + resume 判定表
// 契约（原 upgrade-spec §4.10/§8 口径，该过程档已随 v0.1.0 基线重置归档）——
//   reconcileOnStartup：进程启动时 running/queued 任务 → interrupted、running/pending 目标 → interrupted、
//     僵尸租约回收、过期会话清理（§8.1），幂等（二次调用无副作用），全程记 task_events（level='warn'）；
//   planResume：resume 对账逐目标判定（§8.2 判定表），返回可入队目标 id 列表（manager.resume 消费）；
//     done 且 integrity 为 NULL 的目标现场补跑 checkTarget 并回写（消除 R3/R4 的未定义态），
//     已完成且校验通过的目标不重复执行，未过的只补缺失部分（forceUrls 精确清单 / forceAll，§9.4）。
// 全程走 ① 的类型化访问器，不写裸 SQL（§4.1）；store 未就绪/DB 不可用时降级不抛错（§15-R3 由 ⑤ 兜底）。
import { log } from '../core/log.mjs';
import { asObj, pick, buildRepairPlan, checkTarget, isMaxDepthTruncation, synthesizeProgress } from './integrity.mjs';
import { CODE_DEFAULTS, globalParams, PAUSE_DETECT_MS } from './queue.mjs';

// ===== store 动态加载：① 未就绪（并行开发期）或 DB 不可用时抛错，由调用处捕获降级 =====
let storeImpl = null;
async function loadStore() {
  if (storeImpl) return storeImpl;
  const mod = await import('../db/store.mjs');
  storeImpl = mod;
  return mod;
}

// 按状态分页拉全任务（store.listTasks 上限 500/页；offset 防御上限防异常数据死循环）
function listTasksByStatuses(store, statuses) {
  const out = [];
  for (const status of statuses) {
    let offset = 0;
    for (;;) {
      const page = store.listTasks({ status, limit: 500, offset }) || { tasks: [] };
      const rows = page.tasks || [];
      out.push(...rows);
      if (rows.length < 500) break;
      offset += 500;
      if (offset > 100000) break;
    }
  }
  return out;
}

/**
 * 启动对账（adminServer 启动序与 manager 构造时各调用一次；幂等，§8.1）。
 * @param {{ db?: object }} opts 契约形参 `{ db = getDb() }` 保留兼容；因 ① 的类型化访问器绑定进程级单例
 *   （无 db 句柄注入面），实际统一经 loadStore() 走单例（P2：原「测试注入用 __setStoreImpl」的缝隙已封）
 * @returns {Promise<{tasksMarked:number, targetsMarked:number, leasesCleared:number, sessionsCleared:number, error?:string}>}
 *   error 存在 = store 未就绪/DB 不可用，本函数未做任何标记（0 值如实返回，不阻塞启动）
 */
export async function reconcileOnStartup({ db } = {}) {
  const ret = { tasksMarked: 0, targetsMarked: 0, leasesCleared: 0, sessionsCleared: 0 };
  try {
    const store = await loadStore();
    const now = Date.now();
    // 1) 受影响任务先收集（markStaleRuns 只返回计数；§8.1-1 要求逐任务记事件，需要 id）
    const stale = listTasksByStatuses(store, ['running', 'queued']);
    // 2) 僵尸租约回收：running/queued/interrupted 任务名下仍持租约的目标一律清空（含二次崩溃残留；
    //    markStaleRuns 会再清一次被标记目标的租约，此处先行回收以便如实计数）。
    //    T09：原逐任务 listTargets 全量拉行改为 store.listLeasedTargets 单条带条件 SQL（JOIN 任务状态
    //    一次取齐，等价旧「父任务状态 ∈ running/queued/interrupted 且行持租约」过滤口径）——千任务级
    //    库的启动开销从 O(任务数×全行) 降为 O(持租约行数)。访问器缺席（旧 store 形态）时回落逐任务扫描。
    if (typeof store.listLeasedTargets === 'function') {
      let leased = [];
      try { leased = store.listLeasedTargets({ taskStatuses: ['running', 'queued', 'interrupted'] }) || []; } catch { leased = []; }
      for (const g of leased) {
        if (pick(g, 'leaseOwner', 'lease_owner') || pick(g, 'leaseExpiresAt', 'lease_expires_at')) {
          try { store.releaseLease(g.id); ret.leasesCleared++; } catch { /* 单条失败不阻断对账 */ }
        }
      }
    } else {
      for (const t of listTasksByStatuses(store, ['running', 'queued', 'interrupted'])) {
        let targets = [];
        try { targets = store.listTargets(t.id) || []; } catch { continue; }
        for (const g of targets) {
          if (pick(g, 'leaseOwner', 'lease_owner') || pick(g, 'leaseExpiresAt', 'lease_expires_at')) {
            try { store.releaseLease(g.id); ret.leasesCleared++; } catch { /* 单条失败不阻断对账 */ }
          }
        }
      }
    }
    // 3) 批量对账：running/queued 任务 + running/pending 目标 → interrupted（③ 只调 ① 的类型化入口，§4.1）
    const marked = await store.markStaleRuns({ now });
    ret.tasksMarked = Number(marked?.tasks || 0);
    ret.targetsMarked = Number(marked?.targets || 0);
    // 4) 逐受影响任务记事件（§8.1-1 固定话术）
    if (stale.length) {
      try {
        store.appendEvents(stale.map(t => ({ taskId: t.id, level: 'warn', msg: '进程重启，任务标记为 interrupted，可续跑', ts: now })));
      } catch { /* 事件失败不影响对账结果 */ }
    }
    // 5) 过期/吊销会话清理（§8.1-3；① 会话 API：deleteExpiredSessions）
    ret.sessionsCleared = Number(await store.deleteExpiredSessions({ now }) || 0);
    log.warn(`启动对账：任务→interrupted ${ret.tasksMarked}，目标→interrupted ${ret.targetsMarked}，清理僵尸租约 ${ret.leasesCleared}，清理过期会话 ${ret.sessionsCleared}`);
  } catch (e) {
    ret.error = e.message; // ① 未就绪 / DB 不可用：不阻塞启动，如实带 error 返回
    log.warn(`启动对账跳过（store 不可用）：${e.message}`);
  }
  return ret;
}

// ===== resume 对账内部件 =====

// task_events 结构化事件（level 与 log.mjs 词表同域）
const ev = (taskId, targetId, level, msg, data) =>
  ({ taskId, targetId, level, msg, ts: Date.now(), ...(data ? { data } : {}) });

// resume 跳过已完成目标：结构化原因落库（§9.3 resume_skip）
const skipDone = (events, taskId, g) =>
  events.push(ev(taskId, g.id, 'info', `续跑跳过目标「${g.target}」：完整性校验已通过`, { targetId: g.id, reason: 'integrity_passed' }));

// 截断自动加深事件（确定性自愈第一层）：plan.autoTuned 存在时记 info 级结构化事件
const autoTuneEv = (events, taskId, g, plan) => {
  const at = plan && plan.autoTuned;
  if (!at) return;
  events.push(ev(taskId, g.id, 'info',
    `autoTune：maxDepth ${at.maxDepthFrom}→${at.maxDepthTo}（截断自动加深）`,
    { targetId: g.id, maxDepthFrom: at.maxDepthFrom, maxDepthTo: at.maxDepthTo }));
};

// 重新入队：status→pending、next_run_at=0（退避重置为立即，§8.2；0 恒 <= now，规避 ① 对 NULL 比较语义的分歧）、
// 清租约；plan 存在时把 forceUrls/forceAll/forceReason 注入 params_json 系统保留键（不碰用户可配键，§11.1）；
// plan.params（引擎注入的保留键，如截断自愈加深后的 maxDepth）与 forceAll/forceUrls 同路径写入 params_json。
// A-04（resume 退避保留修复）：keepNextRunAt=true 时本函数【跳过 next_run_at 键】（不写 0 也不写立即），
// 行上原 next_run_at（失败重试的指数退避未到点时刻）原样保留；manager.resume 的 keep 分支再把 planResume
// 上交的原值显式写回（双保险：requeue 不碰键 + manager 显式写原值，任何一侧单独成立退避也不会被清成 0）。
// 修复前的缺陷链：planResume keepSchedule 判定了「退避未到点」，但 requeue 无条件写 next_run_at=0、
// manager.resume 对该行无条件写 nextRunAt=Date.now()——keep 分支保住的只是 0，退避保护整体失效。
async function requeue(store, g, plan, { keepNextRunAt = false } = {}) {
  const patch = { status: 'pending', leaseOwner: null, leaseExpiresAt: null };
  if (!keepNextRunAt) patch.nextRunAt = 0;
  if (plan) {
    const p = { ...asObj(pick(g, 'params', 'params_json')) };
    delete p.forceUrls;
    delete p.forceAll;
    if (plan.forceAll) p.forceAll = true;
    else if (Array.isArray(plan.urls) && plan.urls.length) p.forceUrls = [...new Set(plan.urls.map(String))];
    if (plan.reason) p.forceReason = plan.reason;
    if (plan.params && typeof plan.params === 'object') {
      for (const [k, v] of Object.entries(plan.params)) p[k] = v; // 保留键注入（maxDepth 属引擎写入键，不进用户白名单）
    }
    patch.params = p;
  }
  await store.updateTarget(g.id, patch);
}

// 续跑补跑校验用的参数（单管理员模型）：代码默认 < 全局 tunables（globalParams）< task/target params 合并；
// 无租户模板链，配置缺席由 globalParams 静默退化（本模块不因配置缺位而抛错）
async function resolveResumeParams(task, g) {
  return {
    ...CODE_DEFAULTS,
    ...globalParams(),
    ...asObj(pick(task, 'params', 'params_json')),
    ...asObj(pick(g, 'params', 'params_json')),
  };
}

// done 且 integrity 为 NULL 的目标：现场补跑 checkTarget → 回写 integrity_json → 记 integrity/repair_plan 事件
// （§8.2 首分支 + §4.10 + §9.3，全量落库含通过项）
async function recheckTarget(store, { task, g, events }) {
  const manifest = asObj(pick(g, 'result', 'result_json'));
  const params = await resolveResumeParams(task, g);
  // F-18：[1c] 对照必须用现场合成视图（synthesizeProgress：total 只按 DB 行、canceled 计入 skipped），
  // 不得直接喂 DB progress_json——其 total 含合成 skipped 条目、skipped 含 canceled，与行计数口径不同必误判
  let rows = null;
  try { rows = (await store.listTargets(task.id)) || []; } catch { rows = null; }
  const taskView = rows
    ? { ...task, progress: synthesizeProgress(rows), targets: rows }
    : task; // 目标清单不可得：退回原行（[1c] 内部自行降级 not_available）
  const report = await checkTarget({ target: g, task: taskView, manifest, targetDir: pick(g, 'outputDir', 'output_dir'), params });
  try { await store.updateTarget(g.id, { integrity: report }); } catch { /* 回写失败不阻断判定 */ }
  const bad = report.checks.filter(c => !c.ok);
  events.push(ev(task.id, g.id, report.passed ? 'ok' : 'warn',
    `目标「${g.target}」完整性补跑${report.passed ? '通过' : `未通过（${bad.length}/${report.checks.length} 项）`}`,
    { targetId: g.id, passed: report.passed, reasons: report.reasons, missing: report.missing }));
  if (!report.passed && report.plan) {
    events.push(ev(task.id, g.id, 'warn',
      `生成补抓计划：${report.plan.forceAll ? '整目标强制重抓' : `精确补抓 ${report.plan.urls.length} 个 URL`}`,
      { targetId: g.id, urls: report.plan.urls, reason: report.plan.reason, forceAll: !!report.plan.forceAll }));
  }
  return report;
}

/**
 * resume 对账（§8.2 判定表逐目标执行；manager.resume 消费返回的 resumable 入队）：
 *   done + integrity NULL → 现场补跑校验回写后按结果分派（passed→跳过；failed→入队带补抓参数）
 *   done + integrity.passed===true  → 跳过（已完成目标不重复执行）
 *   done + integrity.passed===false → 入队，params 注入 plan 补抓参数（plan 缺失时现场构建）
 *   pending/running/interrupted → 入队（attempt>=max_attempts → 置 failed 并记事件）；
 *     其中被取消任务名下的 pending/running 属协停收尾行，不复活（F-03）
 *   failed 且 attempt<max_attempts → 入队（退避重置为立即；integrity.plan 存在时同样注入）
 *   skipped（撞键）→ 冲突已解除（无其他未终态同键实例）可重新入队
 *   canceled（F-29）→ attempt<max_attempts 且无未终态同键实例 → 重新入队（「取消→反悔→继续」闭环）；
 *     attempt 耗尽置 failed
 * 所有跳过/重新入队决定均记结构化 task_events（resume_skip/repair_refetch 等，§9.3）。
 * 注意：本函数把 resumable 目标统一置回 pending 以便 claimTarget 领取；任务级 status→queued 与唤醒由
 * manager.resume 负责（② 职责）。keepSchedule 命中行的 next_run_at 由 requeue 跳过（A-04，原值保留）。
 * keepSchedule：被 pend/running/interrupted 分支 requeue 的行中，「原 next_run_at 在未来」的条目集合，
 * 形如 [{ id, nextRunAt }]（A-04：原时刻随集合上交，manager.resume 的 keep 分支显式写回原值；旧实现
 * 的 keep 判定是死代码——requeue 无条件写 0、manager 无条件写立即，退避保护在续跑场景整体失效）。
 * 语义：这些行的下次执行时刻不应被 resume 提前——典型是失败重试的指数退避还没到点。
 * @param {string} taskId
 * @returns {Promise<{resumable:string[], skipped:Array<{id,reason}>, keepSchedule?:Array<{id:string,nextRunAt:number}>, error?:string}>}
 */
export async function planResume(taskId) {
  const resumable = [];
  const skipped = [];
  const keepSchedule = [];
  const events = [];
  try {
    const store = await loadStore();
    const task = await store.getTask(taskId);
    if (!task) return { resumable, skipped: [{ id: taskId, reason: 'task_not_found' }] };
    let targets = [];
    try { targets = (await store.listTargets(taskId)) || []; } catch { targets = []; }
    for (const g of targets) {
      const status = g.status || '';
      const attempt = Number(g.attempt || 0);
      const maxAttempts = Number(pick(g, 'maxAttempts', 'max_attempts') ?? 3);
      const integ = asObj(pick(g, 'integrity', 'integrity_json'));
      try {
        if (status === 'done') {
          if (!integ) {
            const report = await recheckTarget(store, { task, g, events });
            if (report.passed) {
              skipDone(events, task.id, g);
              skipped.push({ id: g.id, reason: 'integrity_passed' });
            } else {
              const plan = report.plan || buildRepairPlan(report, g);
              await requeue(store, g, plan);
              autoTuneEv(events, task.id, g, plan); // 截断自动加深（maxDepth 5→7 等）结构化事件
              events.push(ev(task.id, g.id, 'warn', `目标「${g.target}」完整性未通过，按补抓计划重新入队`,
                { targetId: g.id, urls: plan.urls, forceAll: !!plan.forceAll, reason: plan.reason }));
              resumable.push(g.id);
            }
          } else if (integ.passed === true) {
            skipDone(events, task.id, g);
            skipped.push({ id: g.id, reason: 'integrity_passed' });
          } else {
            // 历史完整性失败：优先复用已存 plan；但升级前落库的 plan 不含截断自动加深（无 autoTuned 标记），
            // 直接复用会以原 maxDepth 重抓、再次截断（截断修复循环的存量数据主入口）——此时现场重建注入加深参数
            const params = await resolveResumeParams(task, g);
            let plan = integ.plan;
            if (plan && !plan.autoTuned && isMaxDepthTruncation(integ.reasons)) plan = null;
            if (!plan) plan = buildRepairPlan({ passed: false, reasons: integ.reasons || [] }, g, undefined, { maxDepth: params.maxDepth });
            await requeue(store, g, plan);
            autoTuneEv(events, task.id, g, plan); // 截断自动加深（maxDepth 5→7 等）结构化事件
            events.push(ev(task.id, g.id, 'warn', `目标「${g.target}」历史完整性校验未通过，按补抓计划重新入队`,
              { targetId: g.id, urls: plan.urls, forceAll: !!plan.forceAll, reason: plan.reason }));
            resumable.push(g.id);
          }
        } else if (status === 'pending' || status === 'running' || status === 'interrupted') {
          // F-03：被取消任务名下仍处 pending/running 的目标是协停收尾中的行（cancel 置 canceled / 执行体跑完标
          // canceled），不得在此复活入队——manager.resume 已先等待在跑目标排空，此处为防御性双保险
          if ((status === 'pending' || status === 'running') && String(task.status || '') === 'canceled') {
            skipped.push({ id: g.id, reason: `task_cancel_corstop:${status}` });
          } else if (attempt >= maxAttempts) {
            await store.updateTarget(g.id, { status: 'failed', error: `attempt=${attempt} 已达 maxAttempts=${maxAttempts}，续跑不再入队` });
            events.push(ev(task.id, g.id, 'warn', `目标「${g.target}」重试已达上限（${attempt}/${maxAttempts}），置为 failed`,
              { targetId: g.id, reason: 'attempt_exhausted' }));
            skipped.push({ id: g.id, reason: 'attempt_exhausted' });
          } else {
            const curNext = Number(pick(g, 'nextRunAt', 'next_run_at')) || 0;
            // A-04 保留的只是「失败重试指数退避未到点」的行；pause 冻结哨兵（超远期 next_run_at）绝不保留。
            // 根因（T7-15/T7-16 续跑挂起族）：pause 冻结的 pending 行在崩溃重启后被 markStaleRuns 一并标记为
            // interrupted，而 unfreeze 只认 status==='pending' 的冻结行、漏掉它；若本分支又把 +365 天当作
            // 「退避未到点」keep 下来，该行永远不到点 → 任务永不收敛 → manager.resume 的 #awaitTask 永挂
            // （HTTP 响应永不到达）。合法退避上限 retryBaseMs*2^10 远小于 30 天阈值，误判面为零。
            const keep = curNext > Date.now() + 1000 && curNext <= Date.now() + PAUSE_DETECT_MS;
            if (keep) keepSchedule.push({ id: g.id, nextRunAt: curNext });
            await requeue(store, g, null, { keepNextRunAt: keep });
            events.push(ev(task.id, g.id, 'info', `目标「${g.target}」（${status}）重新入队（续跑）`,
              { targetId: g.id, reason: `status:${status}`, ...(keep ? { nextRunAtKept: curNext } : {}) }));
            resumable.push(g.id);
          }
        } else if (status === 'failed') {
          if (attempt >= maxAttempts) {
            skipped.push({ id: g.id, reason: 'attempt_exhausted' });
          } else {
            const plan = integ && integ.plan ? integ.plan : null; // integrity_json.plan 存在时同样注入（§8.2）
            await requeue(store, g, plan);
            autoTuneEv(events, task.id, g, plan); // plan 含截断自动加深标记时补记事件（failed 目标带修复计划的少数路径）
            events.push(ev(task.id, g.id, 'info', `目标「${g.target}」（failed，attempt=${attempt}）重新入队（续跑，退避重置为立即）`,
              { targetId: g.id, reason: plan ? 'status:failed+repair_plan' : 'status:failed' }));
            resumable.push(g.id);
          }
        } else if (status === 'skipped') {
          // 撞键跳过的目标：冲突任务已终态（全局无其他未终态同键实例）→ 重新入队（§8.2；单管理员全局键）
          let inflight = null;
          try { inflight = await store.findInFlightDedup(pick(g, 'dedupKey', 'dedup_key')); } catch { inflight = null; }
          if (inflight && inflight.id !== g.id) {
            skipped.push({ id: g.id, reason: `inflight_conflict:${pick(inflight, 'taskId', 'task_id') || inflight.id}` });
          } else {
            await requeue(store, g, null);
            events.push(ev(task.id, g.id, 'info', `目标「${g.target}」撞键冲突已解除，重新入队`,
              { targetId: g.id, reason: 'conflict_cleared' }));
            resumable.push(g.id);
          }
        } else if (status === 'canceled') {
          // F-29：取消的目标纳入续跑（「取消→反悔→继续」闭环，与 F-03 终态判定语义配套）：
          // attempt 耗尽置 failed；同键已存在其他未终态实例（用户取消后重提了同键任务）则继续跳过
          if (attempt >= maxAttempts) {
            await store.updateTarget(g.id, { status: 'failed', error: `attempt=${attempt} 已达 maxAttempts=${maxAttempts}，续跑不再入队` });
            events.push(ev(task.id, g.id, 'warn', `目标「${g.target}」已取消且重试已达上限（${attempt}/${maxAttempts}），置为 failed`,
              { targetId: g.id, reason: 'attempt_exhausted' }));
            skipped.push({ id: g.id, reason: 'attempt_exhausted' });
          } else {
            let inflight = null;
            try { inflight = await store.findInFlightDedup(pick(g, 'dedupKey', 'dedup_key')); } catch { inflight = null; }
            if (inflight && inflight.id !== g.id) {
              skipped.push({ id: g.id, reason: `inflight_conflict:${pick(inflight, 'taskId', 'task_id') || inflight.id}` });
            } else {
              await requeue(store, g, null);
              events.push(ev(task.id, g.id, 'info', `目标「${g.target}」已取消，续跑重新入队`,
                { targetId: g.id, reason: 'canceled_resume' }));
              resumable.push(g.id);
            }
          }
        } else {
          skipped.push({ id: g.id, reason: `unhandled_status:${status || 'unknown'}` }); // 未知状态不入队
        }
      } catch (e) {
        skipped.push({ id: g.id, reason: `error:${e.message}` }); // 单目标失败不阻断其余目标判定
      }
    }
    if (events.length) { try { await store.appendEvents(events); } catch { /* 事件失败不影响返回 */ } }
  } catch (e) {
    // store 未就绪/DB 不可用：如实返回空计划（不抛错），manager 侧 D3 降级兜底
    log.warn(`resume 对账跳过（store 不可用）：${e.message}`);
    return { resumable, skipped, keepSchedule, error: e.message };
  }
  return { resumable, skipped, keepSchedule };
}
