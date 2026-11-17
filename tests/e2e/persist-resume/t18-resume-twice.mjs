// T7-18（abnormal 同一 interrupted 任务连发两次 resume：无重复执行、无异常、最终一致）
import {
  withScript, setup, teardown, runCase, failAs, evidence, submitTask, getTask,
  targetSnap, crashAndRestart, waitAllDone, assert, pollUntil, log,
} from './_lib.mjs';

const N = 4;
await withScript('t18-resume-twice', async (ctx) => {
  await setup(ctx);
  const sub = await submitTask(ctx, 'persist-连发resume', Array.from({ length: N }, (_, i) => `${ctx.fixtureUrl}?twice=${i}`));
  const taskId = sub.taskId;
  await pollUntil('≥2 done', 120000, async () => {
    const d = await getTask(ctx, taskId);
    return targetSnap(d).filter(g => g.status === 'done').length >= 2 ? d : null;
  }, { intervalMs: 500 });
  await crashAndRestart(ctx, '强杀');
  const base = targetSnap(await getTask(ctx, taskId));
  const doneBase = base.filter(g => g.status === 'done');
  evidence('T7-18', `重启基线：[${base.map(g => g.status).join(',')}] done=${doneBase.length}`);
  if (doneBase.length < 1) throw new Error('基线无 done 目标，用例前提不成立');

  failAs('T7-18', 'medium', 'node tests/e2e/persist-resume/t18-resume-twice.mjs');
  const resumedAt = Date.now();
  await runCase('T7-18', '同一中断任务连发两次 resume：无重复入队/重复执行，最终一致', 'abnormal', async () => {
    const [r1, r2] = await Promise.all([
      ctx.sb.api.post(`/api/tasks/${taskId}/resume`, {}, { token: ctx.token }),
      ctx.sb.api.post(`/api/tasks/${taskId}/resume`, {}, { token: ctx.token }),
    ]);
    evidence('T7-18', `并发两次 resume → r1=${r1.status} ${JSON.stringify(r1.json)}；r2=${r2.status} ${JSON.stringify(r2.json)}`);
    assert(r1.status === 200 && r2.status === 200, `两次 resume 均应 200，实际 ${r1.status}/${r2.status}`);
    assert(r1.json?.ok === true && r2.json?.ok === true, '两次均应 ok:true');
    const fin = await waitAllDone(ctx, taskId, N, 240000);
    const finSnaps = targetSnap(fin);
    evidence('T7-18', `终态：dbStatus=${fin.meta.dbStatus} [${finSnaps.map(g => g.status).join(',')}]`);
    assert(fin.meta.dbStatus === 'completed' && finSnaps.every(g => g.status === 'done'), `应 4/4 done completed，实际 ${JSON.stringify(fin.meta.progress)}`);
    // 已完成目标不重复执行
    for (const b of doneBase) {
      const g = finSnaps.find(x => x.id === b.id);
      assert(g.finishedAt === b.finishedAt && g.attempt === b.attempt, `done 目标 ${b.id} 不得重跑`);
    }
    // 未完成目标各只执行一次：attempt 恰为基线+1（双 resume 不得叠加；attempt 由 #executeTarget 每次执行 +1）
    for (const b of base.filter(g => g.status !== 'done')) {
      const g = finSnaps.find(x => x.id === b.id);
      assert(g.attempt === b.attempt + 1, `目标 ${b.id} attempt 应=${b.attempt + 1}（双 resume 不得叠加多次执行），实际 ${g.attempt}`);
    }
    // 开始事件计数口径：kill 前已 done 的目标 post-resume 应为 0 次（被跳过）；
    // 未完成目标恰好 1 次（ts > resumedAt，kill 前在跑目标本就有 pre-kill 事件，不计入）
    const evs = (await ctx.sb.api.get(`/api/tasks/${taskId}/events?afterSeq=0&limit=1000`, { token: ctx.token })).json.events;
    const startsAll = evs.filter(e => e.targetId && /▶ 目标 .* 开始（attempt/.test(e.msg || ''));
    for (const b of base) {
      const preKill = startsAll.filter(e => e.targetId === b.id && e.ts <= resumedAt).length;
      const postResume = startsAll.filter(e => e.targetId === b.id && e.ts > resumedAt).length;
      evidence('T7-18', `目标 ${b.id}（基线 ${b.status}）开始事件：pre-kill=${preKill} post-resume=${postResume}`);
      if (b.status === 'done') {
        assert(postResume === 0, `已 done 目标 ${b.id} resume 后不得再执行（post-resume 开始事件 ${postResume} 次）`);
      } else {
        assert(postResume === 1, `未完成目标 ${b.id} resume 后应恰好执行 1 次（post-resume 开始事件 ${postResume} 次）`);
      }
    }
    return `双发 resume 均 200；done 目标 post-resume 执行 0 次、未完成目标恰好 1 次（attempt=基线+1），4/4 done completed`;
  });

  await teardown(ctx);
}, { watchdogMs: 8 * 60 * 1000 });
