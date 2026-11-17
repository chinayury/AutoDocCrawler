// T7-09（abnormal resume 非法/鉴权）/ T7-10（abnormal resume 进行中任务）
import {
  withScript, setup, teardown, runCase, failAs, evidence, submitTask, getTask,
  waitAllDone, cntStatus, assert, pollUntil, log, ADMIN_PORT,
} from './_lib.mjs';

await withScript('t09-t10-resume-guard', async (ctx) => {
  await setup(ctx);
  const sub = await submitTask(ctx, 'persist-resume守卫任务', [`${ctx.fixtureUrl}?guard=0`]);
  const taskId = sub.taskId;
  log(`守卫用例任务：${taskId}`);

  // ── T7-09：resume 非法/鉴权 ──
  failAs('T7-09', 'high', 'node tests/e2e/persist-resume/t09-t10-resume-guard.mjs');
  await runCase('T7-09', 'resume 边界与鉴权：不存在 404 / 无 token 401 / 伪造 token 401', 'abnormal', async () => {
    const r1 = await ctx.sb.api.post('/api/tasks/t_nosuchtask/resume', {}, { token: ctx.token });
    evidence('T7-09', `不存在任务 resume → ${r1.status} ${JSON.stringify(r1.json)}`);
    assert(r1.status === 404, `不存在任务应 404，实际 ${r1.status}`);
    // 真·无 Authorization 头（harness requestImpl 的 token:null 会回落 sandbox.token，须用裸 fetch）
    const r2res = await fetch(`http://127.0.0.1:${ADMIN_PORT}/api/tasks/${taskId}/resume`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15000),
    });
    let r2json = null; try { r2json = await r2res.json(); } catch {}
    evidence('T7-09', `无 token resume（裸 fetch 无 Authorization 头）→ ${r2res.status} ${JSON.stringify(r2json)}`);
    assert(r2res.status === 401, `无 token 应 401，实际 ${r2res.status}`);
    const r3 = await ctx.sb.api.post(`/api/tasks/${taskId}/resume`, {}, { token: 'f'.repeat(64) });
    evidence('T7-09', `伪造 token resume → ${r3.status} ${JSON.stringify(r3.json)}`);
    assert(r3.status === 401, `伪造 token 应 401，实际 ${r3.status}`);
    return '404 / 401 / 401 全部按预期拒绝';
  });

  // ── T7-10：resume 一个进行中任务 ──
  failAs('T7-10', 'low', 'node tests/e2e/persist-resume/t09-t10-resume-guard.mjs');
  const urls10 = [`${ctx.fixtureUrl}?live=0`, `${ctx.fixtureUrl}?live=1`];
  const sub10 = await submitTask(ctx, 'persist-进行中resume', urls10);
  const taskId10 = sub10.taskId;
  await runCase('T7-10', 'resume 进行中任务：HTTP 200 但内部拒绝，任务不受影响跑完', 'abnormal', async () => {
    // 等任务进入 running（有目标在跑）
    await pollUntil('任务进入 running', 60000, async () => {
      const d = await getTask(ctx, taskId10);
      return d.meta.dbStatus === 'running' ? d : null;
    }, { intervalMs: 300 });
    const before = await getTask(ctx, taskId10);
    evidence('T7-10', `resume 前：dbStatus=${before.meta.dbStatus} 目标态=[${before.targets.map(g => g.status).join(',')}]`);
    const r = await ctx.sb.api.post(`/api/tasks/${taskId10}/resume`, {}, { token: ctx.token });
    evidence('T7-10', `POST resume（进行中）→ ${r.status} ${JSON.stringify(r.json)}`);
    assert(r.status === 200 && r.json?.ok === true, `HTTP 层应 200 {ok:true}（实际实现口径），实际 ${r.status} ${JSON.stringify(r.json)}`);
    // 任务不受影响：目标继续推进至全部 done
    const fin = await waitAllDone(ctx, taskId10, 2);
    evidence('T7-10', `resume 后任务照常完成：dbStatus=${fin.meta.dbStatus} done=${cntStatus(fin, 'done')}`);
    assert(fin.meta.dbStatus === 'completed' && cntStatus(fin, 'done') === 2, '进行中任务 resume 后应不受影响并正常收敛');
    // 口径记录：HTTP 层不回传「任务仍在进行中」的内部拒绝（manager.resume 抛错仅落服务端日志）
    evidence('T7-10', '口径：manager.resume 对 queued/running 任务内部抛「任务仍在进行中，无需续跑」（manager.mjs:431），HTTP 层仍 200 {ok:true}，拒绝原因未透传给调用方');
    return 'HTTP 200 {ok:true}；任务不受影响 2/2 done completed（内部拒绝未透传，口径已记录）';
  });

  await teardown(ctx);
}, { watchdogMs: 7 * 60 * 1000 });
