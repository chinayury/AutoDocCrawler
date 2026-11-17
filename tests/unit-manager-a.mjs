// manager/queue 引擎单测（A-05 create 不烘焙默认 + A-06 canceled 僵尸行治理）
//   A-05：create 仅落库 payload.params 用户显式键——任务行不再恒含 CODE_DEFAULTS 全键，
//     #resolveParams 合并序（CODE_DEFAULTS < globalParams < task.params）中 globalParams 层不再被
//     烘焙键遮蔽（管理台改全局限速/并发/重试对新建任务恢复生效）。
//   A-06①：canceled 任务的 refetchTarget 直接拒绝（不留 pending 僵尸行）。
//   A-06②：#sweepRearchive 复活失败（并发 cancel 竞态）目标回滚 done+原 next_run_at+原 attempt。
//   A-06③：TaskQueue #defer 前复查父任务状态——父任务 canceled 时落 canceled，不放回 pending。
// 运行：node tests/unit-manager-a.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  setDbPath, createTask, createTarget, updateTarget, updateTask, getTarget, getTask,
  listDueRearchiveTargets,
} from '../src/db/store.mjs';
import { TaskManager, sweepRearchiveTargets } from '../src/engine/manager.mjs';
import { deferClaimedTarget, globalParams, CODE_DEFAULTS } from '../src/engine/queue.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms)); // ref'd：见 unit-reconcile 同款说明

setDbPath(':memory:'); // 必须在任何 getDb 之前（单测进程独占内存库）

await test('A-05: create 不带 params——任务行不再烘焙 CODE_DEFAULTS 全键', async () => {
  const manager = new TaskManager({ dbPath: ':memory:', targetConcurrency: 2, pollIntervalMs: 50 });
  try {
    const created = await manager.create({ urls: ['http://example.com/a05-no-params'] });
    const task = getTask(created.taskId);
    const baked = Object.keys(CODE_DEFAULTS).filter(k => k in (task.params || {}));
    assert2(baked.length === 0, `任务行不应含烘焙默认键，实际残留：${JSON.stringify(baked)}`);
    // resolve 合成口径验证：task.params 为空 → ratePerMinute 由 globalParams/CODE_DEFAULTS 层现场合成，
    // globalParams 的键不再被烘焙值遮蔽（全局层若配置 rateLimitPerMin=60 即生效，而非恒 120）
    const resolved = { ...CODE_DEFAULTS, ...globalParams(), ...(task.params || {}) };
    const g = globalParams();
    assert2(resolved.ratePerMinute === (g.ratePerMinute ?? CODE_DEFAULTS.ratePerMinute),
      `ratePerMinute 应由 globalParams 层合成，实际 ${resolved.ratePerMinute}`);
    await manager.cancel(created.taskId).catch(() => {});
  } finally { await manager.stop().catch(() => {}); }
});

await test('A-05: create 显式 params 键逐字落库；noImages 顶层开关仍生效', async () => {
  const manager = new TaskManager({ dbPath: ':memory:', targetConcurrency: 2, pollIntervalMs: 50 });
  try {
    const created = await manager.create({
      urls: ['http://example.com/a05-params'],
      params: { ratePerMinute: 60, retries: 1 },
      noImages: true,
    });
    const task = getTask(created.taskId);
    assert2(task.params.ratePerMinute === 60 && task.params.retries === 1, `显式键应落库：${JSON.stringify(task.params)}`);
    assert2(task.params.noImages === true, 'noImages 顶层开关应生效');
    assert2(!('concurrency' in task.params) && !('requestTimeoutMs' in task.params),
      `未显式的默认键不应烘焙：${JSON.stringify(task.params)}`);
    await manager.cancel(created.taskId).catch(() => {});
  } finally { await manager.stop().catch(() => {}); }
});

await test('A-06①: canceled 任务的 refetchTarget 直接拒绝且目标状态不变', async () => {
  const manager = new TaskManager({ dbPath: ':memory:', targetConcurrency: 2, pollIntervalMs: 50 });
  try {
    const task = createTask({ name: 'A06-refetch-canceled', mode: 'url', outputDir: '/tmp/a06-out' });
    const target = createTarget({ taskId: task.id, seq: 1, type: 'url', target: 'http://example.com/a06', dedupKey: 'url|http://example.com/a06' });
    await updateTarget(target.id, { status: 'done' });
    await updateTask(task.id, { status: 'canceled' });
    const r = await manager.refetchTarget({ targetId: target.id, taskId: task.id, all: true });
    assert2(r && r.ok === false, `应拒绝：${JSON.stringify(r)}`);
    assert2(/resume/.test(String(r.error || '')), `拒绝信息应提示先 resume：${r.error}`);
    const t = getTarget(target.id);
    assert2(t.status === 'done', `目标应保持 done 不变（不留 pending 僵尸行），实际 ${t.status}`);
  } finally { await manager.stop().catch(() => {}); }
});

await test('A-06②: 周期归档复活失败（并发竞态）目标回滚 done+原 next_run_at+原 attempt', async () => {
  const now = Date.now();
  const task = createTask({ name: 'A06-sweep-rollback', mode: 'url', outputDir: '/tmp/a06-out' });
  const target = createTarget({ taskId: task.id, seq: 1, type: 'url', target: 'http://example.com/a06s', dedupKey: 'url|http://example.com/a06s' });
  const origNext = now - 1000; // 已到期（触发 sweep）
  await updateTarget(target.id, { status: 'done', nextRunAt: origNext, attempt: 5 });
  await updateTask(task.id, { status: 'completed' });
  assert2(listDueRearchiveTargets(now).length === 1, '到期目标应被列出');

  // 竞态注入：updateTask(whereStatuses) 前先把任务并发置 canceled（模拟 cancel 恰在复活写之前落地），
  // 复活写返回 null——sweep 必须把目标回滚 done，不留 canceled 任务名下的 pending 僵尸行
  const storeMod = await import('../src/db/store.mjs');
  const fakeStore = {
    ...storeMod,
    updateTask: async (id, patch) => {
      if (patch && Array.isArray(patch.whereStatuses)) {
        await storeMod.updateTask(id, { status: 'canceled' }); // 并发 cancel 先写
        return null; // 复活失败（状态已被他人改掉）
      }
      return storeMod.updateTask(id, patch);
    },
  };
  const events = [];
  const { woke } = await sweepRearchiveTargets(fakeStore, {
    now, onEvent: (taskId, targetId, level, msg) => events.push({ level, msg }),
  });
  assert2(woke.length === 0, `复活失败不应唤醒任务：${JSON.stringify(woke)}`);
  const t = getTarget(target.id);
  assert2(t.status === 'done', `目标应回滚 done（不留 pending 僵尸行），实际 ${t.status}`);
  assert2(Number(t.nextRunAt) === origNext, `next_run_at 应回滚原值 ${origNext}，实际 ${t.nextRunAt}`);
  assert2(Number(t.attempt) === 5, `attempt 应回滚原值 5，实际 ${t.attempt}`);
  assert2(events.some(e => e.msg.includes('回滚 done')), `应留回滚留痕事件：${JSON.stringify(events.map(e => e.msg))}`);
});

await test('A-06②(对照): 复活成功路径目标置 pending 且唤醒对应任务', async () => {
  const now = Date.now();
  const task = createTask({ name: 'A06-sweep-ok', mode: 'url', outputDir: '/tmp/a06-out' });
  const target = createTarget({ taskId: task.id, seq: 1, type: 'url', target: 'http://example.com/a06o', dedupKey: 'url|http://example.com/a06o' });
  await updateTarget(target.id, { status: 'done', nextRunAt: now - 1000, attempt: 0 });
  await updateTask(task.id, { status: 'completed' });
  const storeMod = await import('../src/db/store.mjs');
  const { woke } = await sweepRearchiveTargets(storeMod, { now });
  assert2(woke.includes(task.id), `应唤醒任务：${JSON.stringify(woke)}`);
  const t = getTarget(target.id);
  assert2(t.status === 'pending' && Number(t.attempt) === 0, `目标应置 pending/attempt 0，实际 ${t.status}/${t.attempt}`);
});

await test('A-06③: #defer 前复查父任务状态——canceled 时落 canceled 不放回 pending', async () => {
  const calls = { update: [], lease: 0 };
  const fakeStore = {
    getTask: async () => ({ status: 'canceled' }),
    updateTarget: async (id, patch) => { calls.update.push(patch); return {}; },
    releaseLease: async () => { calls.lease++; },
  };
  await deferClaimedTarget({ id: 'g1', taskId: 't1', nextRunAt: Date.now() }, fakeStore);
  assert2(calls.update.length === 1, `应恰好一次目标写：${JSON.stringify(calls.update)}`);
  assert2(calls.update[0].status === 'canceled', `父任务 canceled 时目标应落 canceled，实际 ${JSON.stringify(calls.update[0])}`);
  assert2(calls.lease === 1, '应清租约');
  // 对照：父任务正常（queued）→ 普通 defer 放回 pending+1s
  const calls2 = { update: [], lease: 0 };
  const fakeStore2 = {
    getTask: async () => ({ status: 'queued' }),
    updateTarget: async (id, patch) => { calls2.update.push(patch); return {}; },
    releaseLease: async () => { calls2.lease++; },
  };
  await deferClaimedTarget({ id: 'g2', taskId: 't2', nextRunAt: Date.now() }, fakeStore2);
  assert2(calls2.update[0].status === 'pending' && Number(calls2.update[0].nextRunAt) > Date.now(),
    `普通拒绝行应放回 pending+1s，实际 ${JSON.stringify(calls2.update[0])}`);
});

await test('T3-08 根因回归：done 行的 next_run_at 必须随完成清空（周期扫描不再自发重抓已完成任务）', async () => {
  // 根因（实测 data/tmp-e2e-results/taskEngine/t3-result.json T3-08：completed 任务 resume 后
  // dbStatus 闪现 running 且 15s 不收敛）：领取期被并发闸放回（#releaseBack/deferClaimedTarget 写
  // now+1000）或失败退避（scheduleRetry）写过 next_run_at 的目标，最终成功时 done 补丁不清该键，
  // 残留的近期待点被 listDueRearchiveTargets（status='done' AND next_run_at 已到期）当成「周期归档到期」，
  // 把已 completed 的任务翻回 queued→running 自发重抓，且每 30s 一轮无限重复。
  // 修复：manager 完成路径的 done 补丁带 nextRunAt:null（约定收窄为「done 行 next_run_at 只由
  // #scheduleRearchive 写入」）。此处用新旧两种补丁形状对照锁定该不变量。
  const now = Date.now();
  const storeMod = await import('../src/db/store.mjs');
  const mk = async (name, dedup) => {
    const task = createTask({ name, mode: 'url', outputDir: '/tmp/t308-out' });
    const target = createTarget({ taskId: task.id, seq: 1, type: 'url', target: `http://example.com/${dedup}`, dedupKey: `url|http://example.com/${dedup}` });
    await updateTask(task.id, { status: 'running' });
    await updateTarget(target.id, { status: 'running', nextRunAt: now - 500, attempt: 1 }); // 领取期残留的近期待点
    return { task, target };
  };
  // ① 旧补丁形状（缺陷）：done 不带 nextRunAt → 残留时刻留在行上，周期扫描误判「到期该重跑」
  const old = await mk('T308-old-patch', 't308old');
  const settledOld = storeMod.finishTargetAndTask({
    targetId: old.target.id, taskId: old.task.id, targetPatch: { status: 'done' }, buildSummary: () => ({}),
  });
  assert2(settledOld && settledOld.taskFinished === true, '旧形状补丁也应正常收敛任务（对照前提）');
  assert2(getTarget(old.target.id).nextRunAt != null, '旧形状：残留 next_run_at 不清（缺陷复现）');
  assert2(listDueRearchiveTargets(now).some(g => g.id === old.target.id),
    '旧形状：done 行的残留近期待点会被周期扫描列出（缺陷复现）');
  // ② 新补丁形状（修复）：done 带 nextRunAt:null → 行上无调度时刻，扫描不再误唤醒
  const nu = await mk('T308-new-patch', 't308new');
  const settledNew = storeMod.finishTargetAndTask({
    targetId: nu.target.id, taskId: nu.task.id, targetPatch: { status: 'done', nextRunAt: null }, buildSummary: () => ({}),
  });
  assert2(settledNew && settledNew.taskFinished === true, '新形状补丁应正常收敛任务');
  assert2(getTarget(nu.target.id).nextRunAt == null, `done 行 next_run_at 应被清空，实际 ${getTarget(nu.target.id).nextRunAt}`);
  assert2(!listDueRearchiveTargets(now).some(g => g.id === nu.target.id), '清空后周期扫描不得再列出该目标');
  assert2(getTask(nu.task.id).status === 'completed', '任务应收敛 completed 且不被自发重抓翻态');
});

// ===== T02（审计 manager.mjs:61/:295）=====
await test('T02-a: 周期归档复活链 updateTask 抛错（DB 瞬时故障）→ 目标回滚 done+原值，不留 pending 僵尸行', async () => {
  const now = Date.now();
  const task = createTask({ name: 'T02-sweep-throw', mode: 'url', outputDir: '/tmp/t02-out' });
  const target = createTarget({ taskId: task.id, seq: 1, type: 'url', target: 'http://example.com/t02s', dedupKey: 'url|http://example.com/t02s' });
  const origNext = now - 1000; // 已到期（触发 sweep）
  await updateTarget(target.id, { status: 'done', nextRunAt: origNext, attempt: 2 });
  await updateTask(task.id, { status: 'completed' });
  // 竞态注入：复活写 updateTask(whereStatuses) 抛错（区别于 A-06② 的返回 null——DB 瞬时故障形态），
  // sweep 的 catch 必须回滚目标行，否则 pending 僵尸行锁死 uq_targets_inflight 去重键
  const storeMod = await import('../src/db/store.mjs');
  const fakeStore = {
    ...storeMod,
    updateTask: async (id, patch) => {
      if (patch && Array.isArray(patch.whereStatuses)) throw new Error('DB 瞬时故障（模拟）');
      return storeMod.updateTask(id, patch);
    },
  };
  const events = [];
  const { woke } = await sweepRearchiveTargets(fakeStore, {
    now, onEvent: (taskId, targetId, level, msg) => events.push({ level, msg }),
  });
  assert2(woke.length === 0, `复活失败不应唤醒任务：${JSON.stringify(woke)}`);
  const t = getTarget(target.id);
  assert2(t.status === 'done', `目标应回滚 done（不留 pending 僵尸行锁死去重键），实际 ${t.status}`);
  assert2(Number(t.nextRunAt) === origNext, `next_run_at 应回滚原值 ${origNext}，实际 ${t.nextRunAt}`);
  assert2(Number(t.attempt) === 2, `attempt 应回滚原值 2，实际 ${t.attempt}`);
  assert2(events.some(e => e.msg.includes('回滚')), `应留回滚留痕事件：${JSON.stringify(events.map(e => e.msg))}`);
});

await test('T02-b: create() 后续步骤失败（outputDir 不可创建）→ 任务行收敛 failed，不留 queued 孤儿', async () => {
  const { writeFileSync } = await import('node:fs');
  const { mkdtemp } = await import('node:fs/promises');
  const { listTasks } = await import('../src/db/store.mjs');
  const { reload } = await import('../src/config/config.mjs');
  const configStore = await import('../src/config/configStore.mjs');
  const dir = await mkdtemp(join(tmpdir(), 't02-orphan-'));
  const blockFile = join(dir, 'block'); // 以同名文件占位制造 mkdir 必败路径（父级组件是文件）
  writeFileSync(blockFile, 'x');
  const cfg = configStore.getConfigRaw();
  const prevOut = cfg.outputDir;
  cfg.outputDir = join(blockFile, 'sub');
  reload();
  const manager = new TaskManager({ dbPath: ':memory:', targetConcurrency: 2, pollIntervalMs: 50 });
  try {
    let threw = null;
    let created = null;
    try { created = await manager.create({ urls: ['http://example.com/t02-orphan'], name: 'T02-orphan' }); }
    catch (e) { threw = e; }
    assert2(threw, `create 应把初始化失败作为业务错误抛出，实际 ${JSON.stringify(created)}`);
    const orphan = listTasks({ name: 'T02-orphan', limit: 10 }).tasks.find(t => t.name === 'T02-orphan');
    assert2(orphan, '任务行应已落库（createTask 先行）');
    assert2(orphan.status === 'failed', `后续步骤失败应收敛 failed（不留 queued 孤儿等重启对账），实际 ${orphan.status}`);
    assert2(String(orphan.error || '').includes('任务创建失败'), `error 应留痕，实际 ${JSON.stringify(orphan.error)}`);
  } finally {
    await manager.stop().catch(() => {});
    cfg.outputDir = prevOut;
    reload();
  }
});

// ===== 汇总 =====
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
