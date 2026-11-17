// A5 周期重新归档回归测试（真实沙箱端到端）
// 覆盖：① 目标完成即登记下次时刻（done 状态不变、next_run_at 在未来）；
//       ② 到期后 sweep 翻回 pending 并重新抓取（attempt+1、result 刷新）；
//       ③ 任务终态在两次归档间正常收敛（completed），到期后被翻回 queued；
//       ④ done 行带 next_run_at 不阻塞同 URL 重提（部分唯一索引只覆盖 pending/running/interrupted）；
//       ⑤ 间隔越界被 API 拒绝（400）。
// 运行：node tests/a5-rearchive.mjs   （约需 2.5 分钟：两轮归档各等一次 60s 扫描周期）
import {
  withScript, setup, teardown, runCase, failAs, evidence, submitTask, getTask,
  targetSnap, waitAllDone, assert, pollUntil,
} from './e2e/persist-resume/_lib.mjs';

const INTERVAL = 60 * 1000; // 1 分钟（允许下限；扫描周期 30s，故到期后最多 30s 内被领取）
const N = 2;

await withScript('a5-rearchive', async (ctx) => {
  await setup(ctx);
  const sub = await submitTask(ctx, 'a5-周期归档', Array.from({ length: N }, (_, i) => `${ctx.fixtureUrl}?arc=${i}`),
    { params: { targetConcurrency: 2, rearchiveIntervalMs: INTERVAL } });
  const taskId = sub.taskId;

  // 第一轮：等全部完成
  const first = await waitAllDone(ctx, taskId, N, 180000);
  const snap1 = targetSnap(first);
  evidence('A5', `第一轮完成：dbStatus=${first.meta.dbStatus} 目标态=[${snap1.map(g => g.status).join(',')}] attempt=${snap1.map(g => g.attempt).join(',')}`);
  assert(first.meta.dbStatus === 'completed', `第一轮后应 completed，实际 ${first.meta.dbStatus}`);

  // 断言①：done 状态不变（周期登记不得把目标挪离终态）；完成标记在案
  const d1 = await getTask(ctx, taskId);
  const g1 = targetSnap(d1);
  for (const g of g1) {
    assert(g.status === 'done', `周期登记后目标应仍为 done，实际 ${g.status}`);
    assert(!!g.finishedAt, `done 行应有完成标记（manifest.fetchedAt）`);
  }
  // next_run_at 不在 targetSnap 里，直读 DB
  const { DatabaseSync } = await import('node:sqlite');
  const { join: pjoin } = await import('node:path');
  const db = new DatabaseSync(pjoin(ctx.sb.root, 'data', 'app.db'), { readOnly: true });
  const rows1 = db.prepare('SELECT id, status, next_run_at FROM task_targets WHERE task_id = ? ORDER BY seq').all(taskId);
  db.close();
  const now1 = Date.now();
  for (const r of rows1) {
    assert(r.status === 'done', `DB 目标状态应 done，实际 ${r.status}`);
    assert(Number(r.next_run_at) > now1, `周期时刻应在未来（${r.next_run_at} > ${now1}）`);
  }
  evidence('A5', `周期时刻已登记：${rows1.map(r => new Date(Number(r.next_run_at)).toISOString()).join(', ')}（间隔 ${INTERVAL / 60000} 分钟）`);

  // 断言⑤：间隔越界被拒（0 合法=不周期；<60000 与 >365d 非法）
  const bad = await ctx.sb.api.post('/api/tasks', { name: 'a5-bad', targets: [`${ctx.fixtureUrl}?bad=0`], params: { rearchiveIntervalMs: 5000 } }, { token: ctx.token });
  assert(bad.status === 400, `间隔 5000ms 应 400，实际 ${bad.status}`);
  const bad2 = await ctx.sb.api.post('/api/tasks', { name: 'a5-bad2', targets: [`${ctx.fixtureUrl}?bad2=0`], params: { rearchiveIntervalMs: 400 * 24 * 3600 * 1000 } }, { token: ctx.token });
  assert(bad2.status === 400, `间隔 400 天应 400，实际 ${bad2.status}`);
  const okZero = await ctx.sb.api.post('/api/tasks', { name: 'a5-zero', targets: [`${ctx.fixtureUrl}?zero=0`], params: { rearchiveIntervalMs: 0 } }, { token: ctx.token });
  assert(okZero.status === 200, `间隔 0（不周期）应 200，实际 ${okZero.status}`);
  evidence('A5', `范围校验：5000ms→${bad.status}、400天→${bad2.status}、0→${okZero.status}`);

  // 断言②③：等到期后被重新抓取。判定口径——周期重跑会重置 attempt（P2 修复：不重置则 attempt 随轮次
  // 累计、达 maxAttempts 后周期调度静默停摆），故不能用 attempt>=2 判定。改用「第二次目标开始执行」
  // 的事件计数：每轮归档对每个目标产生一条 `▶ 目标 N. ... 开始` 事件，两轮即 2×N 条。
  const startEvCount = async () => {
    const r = await ctx.sb.api.get(`/api/tasks/${taskId}/events?afterSeq=0&limit=1000`, { token: ctx.token });
    return (r.json.events || []).filter(e => /^▶ 目标 \d+\./.test(e.msg || '')).length;
  };
  const startsFirst = await startEvCount();
  evidence('A5', `第一轮目标开始事件 ${startsFirst} 条（期望 ${N}）`);
  assert(startsFirst >= N, `第一轮应有 ≥${N} 条目标开始事件，实际 ${startsFirst}`);
  const rerun = await pollUntil('周期到期后目标被重新执行（开始事件翻倍）', 150000, async () => {
    const n = await startEvCount();
    return n >= startsFirst + N ? { n } : null;
  }, { intervalMs: 1000 });
  evidence('A5', `周期重跑命中：目标开始事件 ${startsFirst} → ${rerun.n}`);
  // attempt 已被重置并由重新执行 +1，故与第一轮同为 1 而非累加到 2——重置修复的观测点
  const dMid = await getTask(ctx, taskId);
  const snapMid = targetSnap(dMid);
  evidence('A5', `重跑时：dbStatus=${dMid.meta.dbStatus} 目标态=[${snapMid.map(g => g.status).join(',')}] attempt=${snapMid.map(g => g.attempt).join(',')}`);
  assert(snapMid.every(g => (Number(g.attempt) || 0) <= 1), `周期重跑应重置 attempt（不得累加），实际 ${snapMid.map(g => g.attempt).join(',')}`);

  // 断言③：任务在两轮之间曾收敛 completed，到期后被翻回 queued/running 再收敛
  const fin = await waitAllDone(ctx, taskId, N, 180000);
  const snapF = targetSnap(fin);
  evidence('A5', `第二轮完成：dbStatus=${fin.meta.dbStatus} 目标态=[${snapF.map(g => g.status).join(',')}] attempt=${snapF.map(g => g.attempt).join(',')}`);
  assert(fin.meta.dbStatus === 'completed', `第二轮后应再次 completed，实际 ${fin.meta.dbStatus}`);

  // 断言④：done 行带 next_run_at 不阻塞同 URL 重提（新任务应正常拿到目标而非 skipped）
  const dup = await submitTask(ctx, 'a5-dup', [`${ctx.fixtureUrl}?arc=0`]);
  assert(dup.taskId, '同 URL 重提应成功创建任务');
  evidence('A5', `同 URL 重提原始响应：${JSON.stringify(dup).slice(0, 400)}`);
  const dupDetail = await getTask(ctx, dup.taskId);
  const dupTargets = targetSnap(dupDetail);
  const anySkipped = dupTargets.some(g => g.status === 'skipped');
  evidence('A5', `同 URL 重提：详情目标态=[${dupTargets.map(g => g.status).join(',')}]`);
  assert(!anySkipped, `周期任务名下的 done 目标不得把同 URL 重提挡成 skipped（实测 ${dupTargets.map(g => g.status).join(',')}）`);

  failAs('A5', 'medium', 'node tests/a5-rearchive.mjs');
  await runCase('A5', '周期重新归档：完成即登记下次时刻 → 到期自动重跑 → 终态正确收敛 → 不阻塞同 URL 重提', 'interaction', async () => {
    const evs = (await ctx.sb.api.get(`/api/tasks/${taskId}/events?afterSeq=0&limit=1000`, { token: ctx.token })).json.events || [];
    const schedEv = evs.filter(e => /已登记周期归档/.test(e.msg || '')).length;
    const dueEv = evs.filter(e => /周期归档到期/.test(e.msg || '')).length;
    evidence('A5', `周期事件：登记=${schedEv} 到期=${dueEv}`);
    assert(schedEv >= N, `应有 ≥${N} 条登记事件，实际 ${schedEv}`);
    assert(dueEv >= N, `应有 ≥${N} 条到期事件，实际 ${dueEv}`);
    return `周期归档闭环：登记 ${schedEv} 次、到期重跑 ${dueEv} 次，两轮均收敛 completed，目标开始事件 ${startsFirst}→${rerun.n}（attempt 每轮重置，不累加），同 URL 重提未被挡`;
  });

  await teardown(ctx);
}, { watchdogMs: 9 * 60 * 1000 });
