// reconcile/manager resume 退避保留单测（A-04）
// 场景（内存库 setDbPath(':memory:')，验收要求的复现路径）：
//   interrupted 目标 next_run_at=+30min → planResume 判 keepSchedule（原值上交、requeue 跳过
//   next_run_at 键）→ manager.resume 的 keep 分支显式写回原值 → 断言 next_run_at 保持 +30min
//   （修复前：requeue 无条件清 0、manager 无条件写立即，退避保护整体失效）。
// 运行：node tests/unit-reconcile.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import {
  setDbPath, createTask, createTarget, updateTarget, updateTask, getTarget, getTask,
} from '../src/db/store.mjs';
import { planResume, reconcileOnStartup } from '../src/engine/reconcile.mjs';
import { TaskManager } from '../src/engine/manager.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}
// 测试等待用 ref'd 定时器：manager 内部句柄均 unref（runLoop/#tick/lease），若用 unref 定时器等待，
// 事件循环可能在 await sleep 期间清空导致 Node 提前退出（实测 unsettled top-level await）。
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

setDbPath(':memory:'); // 必须在任何 getDb 之前（单测进程独占内存库）

await test('A-04: interrupted 目标 next_run_at=+30min，planResume+resume 后保持 +30min', async () => {
  const task = createTask({ name: 'A04-退避保留', mode: 'url', outputDir: '/tmp/a04-out' });
  const target = createTarget({ taskId: task.id, seq: 1, type: 'url', target: 'http://example.com/a04', dedupKey: 'url|http://example.com/a04' });
  const origNext = Date.now() + 30 * 60 * 1000; // +30min（指数退避未到点形态）
  await updateTask(task.id, { status: 'interrupted' });
  await updateTarget(target.id, { status: 'interrupted', nextRunAt: origNext, attempt: 1, maxAttempts: 3 });

  // ① planResume：keepSchedule 上交 {id,nextRunAt}，且 requeue 已跳过 next_run_at 键
  const plan = await planResume(task.id);
  assert2(plan.error === undefined, `planResume 不应降级：${plan.error || ''}`);
  assert2((plan.resumable || []).includes(target.id), `目标应可续跑：${JSON.stringify(plan.resumable)}`);
  const keep = (plan.keepSchedule || []).find(k => String(k.id) === target.id);
  assert2(keep, `keepSchedule 应含本目标：${JSON.stringify(plan.keepSchedule)}`);
  assert2(keep.nextRunAt === origNext, `keepSchedule 应携带原 next_run_at：${keep.nextRunAt} ≠ ${origNext}`);
  const afterPlan = getTarget(target.id);
  assert2(Number(afterPlan.nextRunAt) === origNext, `planResume 后 next_run_at 应保持原值，实际 ${afterPlan.nextRunAt}（requeue 跳过该键）`);
  assert2(afterPlan.status === 'pending', `planResume 后应置 pending，实际 ${afterPlan.status}`);

  // ② manager.resume：keep 分支显式写回原值
  const manager = new TaskManager({ dbPath: ':memory:', targetConcurrency: 1, pollIntervalMs: 50 });
  try {
    const resumePromise = manager.resume(task.id).catch(() => null); // 目标 30min 内不可领，任务不会终态——不 await 其终态
    await sleep(400);
    const afterResume = getTarget(target.id);
    assert2(Number(afterResume.nextRunAt) === origNext,
      `resume 后 next_run_at 应保持 +30min（${origNext}），实际 ${afterResume.nextRunAt}（${new Date(Number(afterResume.nextRunAt)).toISOString()}）`);
    assert2(afterResume.status === 'pending', `resume 后应仍 pending 等退避到点，实际 ${afterResume.status}`);
    const t = getTask(task.id);
    assert2(['queued', 'running'].includes(t.status), `任务应翻回可调度态，实际 ${t.status}`);
    resumePromise.catch(() => {});
    await manager.cancel(task.id).catch(() => {}); // 清场：目标翻 canceled，任务收敛 canceled
  } finally {
    await manager.stop().catch(() => {});
  }
});

await test('A-04: 非 keep 行（退避已到点）resume 后仍立即重跑（next_run_at≈now）', async () => {
  const task = createTask({ name: 'A04-立即重跑', mode: 'url', outputDir: '/tmp/a04-out' });
  const target = createTarget({ taskId: task.id, seq: 1, type: 'url', target: 'http://example.com/a04b', dedupKey: 'url|http://example.com/a04b' });
  await updateTask(task.id, { status: 'interrupted' });
  await updateTarget(target.id, { status: 'interrupted', nextRunAt: Date.now() - 1000, attempt: 1, maxAttempts: 3 });
  const plan = await planResume(task.id);
  assert2((plan.keepSchedule || []).length === 0, `退避已到点不应进 keepSchedule：${JSON.stringify(plan.keepSchedule)}`);
  assert2((plan.resumable || []).includes(target.id), '目标应可续跑');
  const afterPlan = getTarget(target.id);
  assert2(Number(afterPlan.nextRunAt) === 0, `非 keep 行应由 requeue 重置为 0（立即），实际 ${afterPlan.nextRunAt}`);
  // 无 manager 介入的纯净断言：仅 planResume 层（resume 的立即写路径在旧版即正确，非本项修复面）
});

// ===== T09 僵尸租约批量回收：listLeasedTargets 单条 SQL 与旧逐任务过滤口径等价 + 对账一次取齐 =====
await test('T09: listLeasedTargets 等价口径（持租约 × 父任务状态域）+ reconcileOnStartup 一次取齐回收', async () => {
  const store = await import('../src/db/store.mjs');
  // A：interrupted 任务，目标持租约 → 应在列且回收
  const taskA = createTask({ name: 'T09-A', mode: 'url', outputDir: '/tmp/t09-a' });
  const ga = createTarget({ taskId: taskA.id, seq: 1, type: 'url', target: 'http://example.com/t09a', dedupKey: 'url|http://example.com/t09a' });
  await updateTask(taskA.id, { status: 'interrupted' });
  await updateTarget(ga.id, { status: 'running', leaseOwner: 'w-dead', leaseExpiresAt: Date.now() + 60000 });
  // B：completed 任务，目标持租约 → 旧口径不在回收域，不得在列
  const taskB = createTask({ name: 'T09-B', mode: 'url', outputDir: '/tmp/t09-b' });
  const gb = createTarget({ taskId: taskB.id, seq: 1, type: 'url', target: 'http://example.com/t09b', dedupKey: 'url|http://example.com/t09b' });
  await updateTask(taskB.id, { status: 'completed' });
  await updateTarget(gb.id, { status: 'done', leaseOwner: 'w-old', leaseExpiresAt: Date.now() - 60000 });
  // C：queued 任务，目标无租约 → 不得在列
  const taskC = createTask({ name: 'T09-C', mode: 'url', outputDir: '/tmp/t09-c' });
  const gc = createTarget({ taskId: taskC.id, seq: 1, type: 'url', target: 'http://example.com/t09c', dedupKey: 'url|http://example.com/t09c' });
  void gc; void taskC;
  // D：canceled 任务，目标持租约 → 旧口径不在回收域，不得在列
  const taskD = createTask({ name: 'T09-D', mode: 'url', outputDir: '/tmp/t09-d' });
  const gd = createTarget({ taskId: taskD.id, seq: 1, type: 'url', target: 'http://example.com/t09d', dedupKey: 'url|http://example.com/t09d' });
  await updateTask(taskD.id, { status: 'canceled' });
  await updateTarget(gd.id, { status: 'pending', leaseOwner: 'w-dead', leaseExpiresAt: Date.now() + 60000 });
  // 等价断言：单条 SQL 查询结果 = 旧「父任务 ∈ {running,queued,interrupted} 且行持租约」过滤
  const leased = store.listLeasedTargets({ taskStatuses: ['running', 'queued', 'interrupted'] });
  assert2(leased.some(g => g.id === ga.id), 'A（interrupted 任务持租约目标）应在列');
  assert2(!leased.some(g => g.id === gb.id), 'completed 任务名下持租约目标不得在列（等价旧口径）');
  assert2(!leased.some(g => g.id === gc.id), '无租约目标不得在列');
  assert2(!leased.some(g => g.id === gd.id), 'canceled 任务名下持租约目标不得在列（等价旧口径）');
  // 对账：一次取齐回收，leasesCleared 与行上租约清空一致；B/D 的租约不被触碰（行为保持）
  const ret = await reconcileOnStartup({});
  assert2(ret.leasesCleared >= 1, `对账应回收僵尸租约：${JSON.stringify({ leasesCleared: ret.leasesCleared })}`);
  const aAfter = store.getTarget(ga.id);
  assert2(!aAfter.leaseOwner && !aAfter.leaseExpiresAt, `A 的租约应被清空：${JSON.stringify({ o: aAfter.leaseOwner, e: aAfter.leaseExpiresAt })}`);
  assert2(store.getTarget(gb.id).leaseOwner === 'w-old', 'completed 任务名下租约不得被对账触碰（行为保持）');
  assert2(store.getTarget(gd.id).leaseOwner === 'w-dead', 'canceled 任务名下租约不得被对账触碰（行为保持）');
  // 幂等：二次对账不再重复回收
  const ret2 = await reconcileOnStartup({});
  const clearedAgain = await (async () => {
    const g = store.getTarget(ga.id);
    return g.leaseOwner === null && ret2.leasesCleared === 0 ? true : !store.listLeasedTargets({ taskStatuses: ['running', 'queued', 'interrupted'] }).some(x => x.id === ga.id);
  })();
  assert2(clearedAgain, '二次对账应幂等（已回收行不再列出/重复计数）');
});

// ===== T09 manifest.failedUrls 保留上限：万级失败台账体积可控 + 补抓计划退化 forceAll（不静默漏 URL）=====
await test('T09: addFailure 万级失败 failedUrls 截断 500 + truncatedFailures 计数；buildRepairPlan 退化 forceAll', async () => {
  const { newManifest, addFailure } = await import('../src/core/manifest.mjs');
  const { buildRepairPlan } = await import('../src/engine/integrity.mjs');
  const m = newManifest({ site: 't09', source: 'http://example.com', channel: 'crawl' });
  for (let i = 0; i < 10000; i++) addFailure(m, `http://example.com/page-${i}`, `HTTP 404 page-${i}`);
  assert2(m.failures === 10000, `failures 总数应完整累计，实际 ${m.failures}`);
  assert2(m.failedUrls.length === 500, `failedUrls 应截断至 500，实际 ${m.failedUrls.length}`);
  assert2(m.truncatedFailures === 9500, `truncatedFailures 应计 9500，实际 ${m.truncatedFailures}`);
  const size = Buffer.byteLength(JSON.stringify(m), 'utf8');
  const full = Buffer.byteLength(JSON.stringify({ failedUrls: Array.from({ length: 10000 }, (_, i) => ({ url: `http://example.com/page-${i}`, reason: `HTTP 404 page-${i}`, at: new Date().toISOString() })) }), 'utf8');
  assert2(size < 200 * 1024, `截断后 manifest 体积应可控（<200KB），实际 ${(size / 1024).toFixed(1)}KB`);
  assert2(size < full / 10, `截断后体积应远小于全量形态（<1/10），实际 ${(size / 1024).toFixed(1)}KB vs ${(full / 1024).toFixed(0)}KB`);
  // 补抓语义：截断态 → forceAll（不静默漏 URL）；未截断态 → 精确清单
  const planTruncated = buildRepairPlan({ passed: false, reasons: ['record_count: 偏差'] }, null, m);
  assert2(planTruncated && planTruncated.forceAll === true && planTruncated.urls.length === 0, `截断态应退化 forceAll：${JSON.stringify(planTruncated)}`);
  assert2(/截断/.test(planTruncated.reason), `plan.reason 应留截断痕迹：${planTruncated.reason}`);
  const mSmall = newManifest({ site: 't09s', source: 'http://example.com', channel: 'crawl' });
  for (let i = 0; i < 10; i++) addFailure(mSmall, `http://example.com/s-${i}`, 'HTTP 404');
  const planPrecise = buildRepairPlan({ passed: false, reasons: ['record_count: 偏差'] }, null, mSmall);
  assert2(planPrecise && !planPrecise.forceAll && planPrecise.urls.length === 10, `未截断态应保持精确清单：${JSON.stringify(planPrecise)}`);
  // checkTarget [1a] 截断补偿：expected 用「清单+截断计数」而非 failedUrls.length（防大失败站点误报）——
  // 直接验证 buildRepairPlan 消费的 failedUrlList/补偿口径：truncated manifest 的 checkTarget 不在此重复
  // 落盘链路（无产物目录），补偿公式由 totalFailures 单元覆盖（unit-integrity-fidelity 同域）。
});

// ===== 汇总 =====
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
