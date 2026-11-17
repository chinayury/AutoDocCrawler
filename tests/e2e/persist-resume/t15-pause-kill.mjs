// T7-15（interaction pause → kill → 重启 → resume 统一解冻）
import {
  withScript, setup, teardown, runCase, failAs, evidence, submitTask, getTask,
  cntStatus, eventsOf, targetSnap, crashAndRestart, waitAllDone, assert, pollUntil, log,
} from './_lib.mjs';

const N = 6;
await withScript('t15-pause-kill', async (ctx) => {
  await setup(ctx);
  const sub = await submitTask(ctx, 'persist-暂停后崩溃', Array.from({ length: N }, (_, i) => `${ctx.fixtureUrl}?pk=${i}`));
  const taskId = sub.taskId;
  const pa = await ctx.sb.api.post(`/api/tasks/${taskId}/pause`, {}, { token: ctx.token });
  evidence('T7-15', `POST pause → ${pa.status} ${JSON.stringify(pa.json)}`);
  assert(pa.status === 200 && pa.json?.ok, `pause 应 200，实际 ${pa.status}`);
  // 等 running 目标自然收尾（paused 的 pending 目标保持冻结）
  const hold = await pollUntil('pause 后无 running 目标', 120000, async () => {
    const d = await getTask(ctx, taskId);
    return cntStatus(d, 'running') === 0 ? d : null;
  }, { intervalMs: 500 });
  const holdSnap = targetSnap(hold);
  const doneCnt = holdSnap.filter(g => g.status === 'done').length;
  const pendCnt = holdSnap.filter(g => g.status === 'pending').length;
  evidence('T7-15', `暂停保持：目标态=[${holdSnap.map(g => g.status).join(',')}]（done=${doneCnt} 冻结 pending=${pendCnt}），dbStatus=${hold.meta.dbStatus}`);
  if (doneCnt < 1 || pendCnt < 1) throw new Error(`暂停快照不合预期：done=${doneCnt} pending=${pendCnt}`);

  await crashAndRestart(ctx, `暂停态 kill（done=${doneCnt} 冻结=${pendCnt}）`);
  const base = targetSnap(await getTask(ctx, taskId));
  evidence('T7-15', `重启后：目标态=[${base.map(g => g.status).join(',')}]`);

  failAs('T7-15', 'medium', 'node tests/e2e/persist-resume/t15-pause-kill.mjs');
  await runCase('T7-15', 'pause → kill → 重启 → resume：365 天远期 next_run_at 不阻塞续跑', 'interaction', async () => {
    const d0 = await getTask(ctx, taskId);
    assert(d0.meta.dbStatus === 'interrupted', `重启对账后应 interrupted，实际 ${d0.meta.dbStatus}`);
    const r = await ctx.sb.api.post(`/api/tasks/${taskId}/resume`, {}, { token: ctx.token });
    evidence('T7-15', `POST resume → ${r.status} ${JSON.stringify(r.json)}（unfrozen=暂停冻结目标经解冻路径计数；interrupted 目标走 planResume requeue）`);
    assert(r.status === 200 && r.json?.ok === true, `resume 应 200，实际 ${r.status}`);
    assert(r.json.resumable >= 1, `应有可续跑目标（冻结+中断目标合计 ${N - doneCnt}），实际 resumable=${r.json.resumable}`);
    const fin = await waitAllDone(ctx, taskId, N, 300000);
    const finSnaps = targetSnap(fin);
    evidence('T7-15', `resume 后终态：dbStatus=${fin.meta.dbStatus} 目标态=[${finSnaps.map(g => g.status).join(',')}]`);
    assert(fin.meta.dbStatus === 'completed' && cntStatus(fin, 'done') === N, `远期 next_run_at 不得阻塞续跑：应 ${N}/${N} done，实际 ${JSON.stringify(fin.meta.progress)}`);
    // 已完成目标不被重复执行（对比重启后基线）
    for (const b of base.filter(g => g.status === 'done')) {
      const g = finSnaps.find(x => x.id === b.id);
      assert(g.finishedAt === b.finishedAt && g.attempt === b.attempt, `已完成目标 ${b.id} 不得被重复执行（finishedAt/attempt 不变）`);
    }
    const evs = await eventsOf(ctx, taskId);
    const resumeEv = evs.find(e => /任务续跑：入队/.test(e.msg || ''));
    evidence('T7-15', `续跑事件：${resumeEv?.msg}`);
    return `resume 统一解冻：resumable=${r.json.resumable} unfrozen=${r.json.unfrozen}（重启后 pending 已被对账为 interrupted，经 planResume 重排 next_run_at=0），${N}/${N} done`;
  });

  await teardown(ctx);
}, { watchdogMs: 9 * 60 * 1000 });
