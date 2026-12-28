// 租约丢失协停与条件写回归（P1：manager 心跳忽略 renewLease()===false）
//   - store：updateTarget 条件写（whereLeaseOwner/whereStatuses）不满足返回 null 且不改行；
//     finishTargetAndTask 条件写未生效 → conditionFailed 且任务不收敛；
//   - manager：心跳 renewLease()===false → 置租约丢失标志协停执行体；失去租约的 worker 的条件写
//     不覆盖新持有者的状态；正常（无租约丢失）执行对照仍完整落 done/任务 completed。
// 运行：node tests/unit-lease-loss.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  setDbPath, createTask, createTarget, updateTarget, updateTask, getTarget, getTask,
  listTargets, listEvents, renewLease, finishTargetAndTask,
} from '../src/db/store.mjs';
import { TaskManager, startLeaseHeartbeat } from '../src/engine/manager.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}
// 测试等待用 ref'd 定时器（manager 内部句柄均 unref；unref 的等待定时器会让 Node 提前退出）。
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function pollUntil(label, timeoutMs, fn, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e.message; }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时（${label}）${last ? '：' + (typeof last === 'string' ? last : JSON.stringify(last)) : ''}`);
}

setDbPath(':memory:'); // 必须在任何 getDb 之前（单测进程独占内存库）

// ===== 本地慢文档站（供 manager 端到端对照/租约丢失用例；零外网）=====
const PAGE_HTML = {
  '/': `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>Lease Docs - 首页</title></head><body>
<header class="site-header"><h1 class="logo">Lease 示例文档站</h1><p>租约回归测试用离线文档站。</p></header>
<nav class="toc"><div id="docs-main">
  <a href="1-overview.html">1 概述</a>
  <a href="2-install.html">2 安装</a>
  <a href="3-usage.html">3 使用</a>
</div></nav>
<footer class="site-footer"><small>离线测试</small></footer>
</body></html>`,
  '/1-overview.html': `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>1 概述 - Lease Docs</title></head><body>
<main><article id="content"><h1>1 概述</h1>
<p>这是离线文档站的概述页面，用于租约回归测试。</p>
<h2>目标</h2><ul><li>零外网</li><li>产生可抓取的章节</li></ul>
</article></main></body></html>`,
  '/2-install.html': `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>2 安装 - Lease Docs</title></head><body>
<main><article id="content"><h1>2 安装</h1>
<p>安装步骤说明：解压后运行即可。</p>
<pre><code>npm ci
npm start</code></pre>
</article></main></body></html>`,
  '/3-usage.html': `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>3 使用 - Lease Docs</title></head><body>
<main><article id="content"><h1>3 使用</h1>
<p>使用说明：提交任务后等待完成。</p>
</article></main></body></html>`,
};
async function startDocsServer(delayMs = 120) {
  const server = createServer((req, res) => {
    const p = decodeURIComponent((req.url || '/').split('?')[0]);
    const body = PAGE_HTML[p];
    const reply = () => {
      if (body === undefined) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not Found'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    if (delayMs > 0) setTimeout(reply, delayMs); else reply();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}/`,
      close: () => new Promise(r => server.close(() => r())),
    }));
  });
}

// ===== store：renewLease 语义 =====
await test('renewLease：仅租约持有者且 status=running 续约成功；租约被接管后返回 false', async () => {
  const task = createTask({ name: 'lease-renew', mode: 'url', outputDir: '/tmp/lease-renew' });
  const target = createTarget({ taskId: task.id, seq: 1, type: 'url', target: 'http://example.com/lease-renew', dedupKey: 'url|http://example.com/lease-renew' });
  await updateTarget(target.id, { status: 'running', leaseOwner: 'w1', leaseExpiresAt: Date.now() + 5000 });
  assert2(renewLease(target.id, 'w1', 60000) === true, '持有者续约应成功');
  assert2(renewLease(target.id, 'w2', 60000) === false, '非持有者续约应失败');
  await updateTarget(target.id, { leaseOwner: 'w2', leaseExpiresAt: Date.now() + 60000 }); // 另一 worker 接管
  assert2(renewLease(target.id, 'w1', 60000) === false, '租约被接管后原持有者续约应返回 false');
  await updateTarget(target.id, { status: 'canceled' });
  assert2(renewLease(target.id, 'w2', 60000) === false, '非 running 行续约应返回 false');
});

// ===== store：updateTarget 条件写 =====
await test('updateTarget 条件写：whereLeaseOwner/whereStatuses 不满足返回 null 且不改行；满足时正常生效', async () => {
  const task = createTask({ name: 'lease-cond', mode: 'url', outputDir: '/tmp/lease-cond' });
  const target = createTarget({ taskId: task.id, seq: 1, type: 'url', target: 'http://example.com/lease-cond', dedupKey: 'url|http://example.com/lease-cond' });
  await updateTarget(target.id, { status: 'running', leaseOwner: 'w1', leaseExpiresAt: Date.now() + 5000 });

  // ① 租约归属不匹配 → null，行不变
  const wrongOwner = await updateTarget(target.id, { status: 'done', whereLeaseOwner: 'w2', whereStatuses: ['running'] });
  assert2(wrongOwner === null, `租约不匹配的条件写应返回 null：${JSON.stringify(wrongOwner)}`);
  assert2(getTarget(target.id).status === 'running', '租约不匹配时不得改写行状态');

  // ② 状态条件不匹配 → null，行不变
  const wrongStatus = await updateTarget(target.id, { status: 'done', whereLeaseOwner: 'w1', whereStatuses: ['failed'] });
  assert2(wrongStatus === null, `状态不匹配的条件写应返回 null：${JSON.stringify(wrongStatus)}`);
  assert2(getTarget(target.id).status === 'running', '状态不匹配时不得改写行状态');

  // ③ 条件满足 → 正常生效（结果写 + 终态写）
  const saved = await updateTarget(target.id, { result: { sections: 1 }, whereLeaseOwner: 'w1', whereStatuses: ['running'] });
  assert2(saved && saved.result && saved.result.sections === 1, `条件满足的结果写应生效：${JSON.stringify(saved)}`);
  const done = await updateTarget(target.id, { status: 'done', whereLeaseOwner: 'w1', whereStatuses: ['running'] });
  assert2(done && done.status === 'done', `条件满足的终态写应生效：${JSON.stringify(done)}`);

  // ④ 终态后再用 running 条件写 → null（不会把 done 改回别的状态）
  const afterDone = await updateTarget(target.id, { status: 'failed', whereLeaseOwner: 'w1', whereStatuses: ['running'] });
  assert2(afterDone === null, `终态后再按 running 条件写应返回 null：${JSON.stringify(afterDone)}`);
  assert2(getTarget(target.id).status === 'done', 'done 行不得被条件不满足的写覆盖');

  // ⑤ 无条件写行为不变：行不存在仍抛错
  let threw = false;
  try { await updateTarget('g-not-exist', { status: 'done' }); } catch { threw = true; }
  assert2(threw, '无条件写行不存在时应保持抛错');
  // 带条件写行不存在也抛错（区别于条件不满足返回 null）
  let threwCond = false;
  try { await updateTarget('g-not-exist', { status: 'done', whereLeaseOwner: 'w1' }); } catch { threwCond = true; }
  assert2(threwCond, '条件写行不存在时应抛错（与条件不满足的 null 区分）');
});

// ===== store：finishTargetAndTask 条件写未生效 =====
await test('finishTargetAndTask 条件写未生效：conditionFailed=true，目标不改、任务不收敛（对照：条件满足正常收敛）', async () => {
  const task = createTask({ name: 'lease-finish', mode: 'url', outputDir: '/tmp/lease-finish' });
  const target = createTarget({ taskId: task.id, seq: 1, type: 'url', target: 'http://example.com/lease-finish', dedupKey: 'url|http://example.com/lease-finish' });
  await updateTask(task.id, { status: 'running' });
  await updateTarget(target.id, { status: 'running', leaseOwner: 'w1', leaseExpiresAt: Date.now() + 5000 });

  // 租约已被 w2 接管：旧持有者 w1 的终态收敛必须不生效、任务不得被收敛
  const failedSettle = finishTargetAndTask({
    targetId: target.id, taskId: task.id,
    targetPatch: { status: 'done', whereLeaseOwner: 'w2', whereStatuses: ['running'] },
    buildSummary: () => ({}),
  });
  assert2(failedSettle && failedSettle.conditionFailed === true, `应回报 conditionFailed：${JSON.stringify(failedSettle)}`);
  assert2(failedSettle.taskFinished === false, '条件写未生效时不得收敛任务');
  assert2(getTarget(target.id).status === 'running', '条件写未生效时目标状态不得改变');
  assert2(getTask(task.id).status === 'running', `条件写未生效时任务不得收敛（仍 running），实际 ${getTask(task.id).status}`);

  // 对照：租约持有者自己写 → 正常收敛
  const okSettle = finishTargetAndTask({
    targetId: target.id, taskId: task.id,
    targetPatch: { status: 'done', whereLeaseOwner: 'w1', whereStatuses: ['running'] },
    buildSummary: () => ({}),
  });
  assert2(okSettle && okSettle.taskFinished === true && okSettle.status === 'completed', `条件满足时应正常收敛：${JSON.stringify(okSettle)}`);
  assert2(getTarget(target.id).status === 'done', '条件满足时目标应置 done');
  assert2(getTask(task.id).status === 'completed', '条件满足时任务应收敛 completed');
});

// ===== 心跳辅助函数（导出供单测）=====
await test('startLeaseHeartbeat：renewLease=false 仅回调一次 onLost；续约异常不误判丢失；stop 后停止续约', async () => {
  let renewResult = true;
  let throwOnRenew = false;
  let calls = 0;
  const store = { renewLease: () => { calls++; if (throwOnRenew) throw new Error('db transient'); return renewResult; } };
  let lost = 0;
  const hb = startLeaseHeartbeat({ store, targetId: 'g1', workerId: 'w1', leaseMs: 1000, intervalMs: 15, onLost: () => { lost++; } });
  try {
    // 正常续约：不触发 onLost
    await sleep(60);
    assert2(lost === 0, `续约成功不应触发 onLost，实际 ${lost}`);
    assert2(calls >= 2, `心跳应已运行多轮，实际 calls=${calls}`);
    // 续约抛错：不视为丢失
    throwOnRenew = true;
    await sleep(50);
    assert2(lost === 0, `续约异常不得误判丢失，实际 onLost=${lost}`);
    // renewLease 返回 false：onLost 仅触发一次
    throwOnRenew = false; renewResult = false;
    await sleep(80);
    assert2(lost === 1, `renewLease=false 应触发且仅触发一次 onLost，实际 ${lost}`);
    assert2(hb.isLost() === true, 'isLost() 应回报已丢失');
    // stop 后不再续约
    hb.stop();
    const atStop = calls;
    await sleep(60);
    assert2(calls === atStop, `stop 后不得再续约，实际 calls ${atStop}→${calls}`);
  } finally { hb.stop(); }
});

// ===== manager 端到端对照：无租约丢失时正常完成 =====
await test('manager 对照：无租约丢失时目标 done、任务 completed（条件写不影响正常链路）', async () => {
  const server = await startDocsServer(20);
  const outDir = await mkdtemp(join(tmpdir(), 'lease-control-'));
  const manager = new TaskManager({ dbPath: ':memory:', workerId: 'w-ctl', targetConcurrency: 1, pollIntervalMs: 30, leaseMs: 2000, heartbeatMs: 40 });
  try {
    await pollUntil('引擎启动', 5000, () => manager.started);
    const result = await manager.submit({ urls: [server.url], outputDir: outDir, name: 'lease-control' });
    const task = getTask(result.taskId);
    assert2(task && task.status === 'completed', `正常执行任务应收敛 completed，实际 ${task?.status}`);
    const rows = listTargets(result.taskId);
    assert2(rows.length === 1 && rows[0].status === 'done', `正常执行目标应为 done：${JSON.stringify(rows.map(r => r.status))}`);
    assert2(rows[0].leaseOwner === 'w-ctl', `正常完成后租约归属不应被改写，实际 ${rows[0].leaseOwner}`);
  } finally {
    await manager.stop().catch(() => {});
    await server.close();
    await rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ===== manager 租约丢失：心跳协停 + 条件写不覆盖新持有者 =====
await test('manager 租约丢失：心跳发现 renewLease=false → 协停执行体；不覆盖新持有者状态；任务不收敛且留痕', async () => {
  const server = await startDocsServer(120);
  const outDir = await mkdtemp(join(tmpdir(), 'lease-lost-'));
  const manager = new TaskManager({ dbPath: ':memory:', workerId: 'w-main', targetConcurrency: 1, pollIntervalMs: 30, leaseMs: 500, heartbeatMs: 40 });
  try {
    await pollUntil('引擎启动', 5000, () => manager.started);
    const created = await manager.create({ urls: [server.url], outputDir: outDir, name: 'lease-lost' });
    const target = listTargets(created.taskId)[0];
    assert2(target, '目标行应已创建');
    // 等待目标被 w-main 领取并开始执行
    await pollUntil('目标进入 running 且由 w-main 持有租约', 8000, () => {
      const g = getTarget(target.id);
      return g.status === 'running' && g.leaseOwner === 'w-main';
    });
    // 模拟租约被另一 worker 接管（租约过期后重新领取/外部接管的形态）
    const stolen = await updateTarget(target.id, { leaseOwner: 'w-thief', leaseExpiresAt: Date.now() + 60000 });
    assert2(stolen && stolen.leaseOwner === 'w-thief', '租约接管写应生效');
    // 等待心跳（40ms）发现 renewLease=false → 协停执行体 → 执行体退出（在途清空）
    await pollUntil('manager 执行体在租约丢失后退出（在途清空）', 20000, () => manager.inflight.size === 0);
    const g = getTarget(target.id);
    assert2(g.leaseOwner === 'w-thief', `失去租约的 worker 不得改写租约归属，实际 ${g.leaseOwner}`);
    assert2(g.status === 'running', `失去租约的 worker 不得改写目标状态（仍归新持有者为 running），实际 ${g.status}`);
    assert2(g.result == null, `失去租约的 worker 不得写入结果，实际 ${JSON.stringify(g.result)}`);
    const t = getTask(created.taskId);
    assert2(!['completed', 'failed', 'canceled'].includes(t.status), `失去租约的 worker 不得收敛任务，实际 ${t.status}`);
    // 租约丢失留痕事件落库（EventBuffer 批量冲刷，轮询等落库）
    const events = await pollUntil('租约丢失事件落库', 8000, () => {
      const list = listEvents(created.taskId).events;
      return list.some(e => String(e.msg || '').includes('租约丢失')) ? list : null;
    });
    assert2(events.some(e => e.msg.includes('租约丢失')), '应留租约丢失留痕事件');
  } finally {
    await manager.stop().catch(() => {});
    await server.close();
    await rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ===== 汇总 =====
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
