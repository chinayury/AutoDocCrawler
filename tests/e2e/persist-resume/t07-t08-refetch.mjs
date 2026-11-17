// T7-07（normal 目标级 refetch 重抓）/ T7-08（abnormal refetch 边界与鉴权）
import {
  withScript, setup, teardown, runCase, failAs, evidence, submitTask, getTask,
  waitAllDone, eventsOf, assert, pollUntil, log, ADMIN_PORT,
} from './_lib.mjs';

await withScript('t07-t08-refetch', async (ctx) => {
  await setup(ctx);

  const sub = await submitTask(ctx, 'persist-refetch2目标', [`${ctx.fixtureUrl}?rf=0`, `${ctx.fixtureUrl}?rf=1`]);
  const taskId = sub.taskId;
  const fin = await waitAllDone(ctx, taskId, 2);
  const t0 = fin.targets.find(g => g.seq === 1), t1 = fin.targets.find(g => g.seq === 2);
  evidence('T7-07', `基线：任务 completed，目标0 finishedAt=${t0.finishedAt} attempt=${t0.attempt}；目标1 attempt=${t1.attempt}`);

  // ── T7-07：done 目标指定 URL 补抓 ──
  failAs('T7-07', 'medium', 'node tests/e2e/persist-resume/t07-t08-refetch.mjs');
  const rfAt = Date.now();
  await runCase('T7-07', '目标级补抓 refetch：forceUrls 注入 → 单目标重抓 → attempt+1 + 原因事件', 'normal', async () => {
    const r = await ctx.sb.api.post(`/api/tasks/${taskId}/targets/${t0.id}/refetch`,
      { urls: [`${ctx.fixtureUrl}3-usage.html`], reason: 'e2e-指定URL补抓' }, { token: ctx.token });
    evidence('T7-07', `POST refetch → ${r.status} ${JSON.stringify(r.json)?.slice(0, 260)}`);
    assert(r.status === 200 && r.json?.ok === true, `refetch 应 200 {ok:true}，实际 ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
    assert(r.json.target?.status === 'pending', `refetch 后目标应立即回 pending，实际 ${r.json.target?.status}`);
    const fin2 = await waitAllDone(ctx, taskId, 2, 240000);
    const t0b = fin2.targets.find(g => g.id === t0.id), t1b = fin2.targets.find(g => g.id === t1.id);
    evidence('T7-07', `重抓后：目标0 attempt=${t0b.attempt} finishedAt=${t0b.finishedAt} integrity.passed=${t0b.integrity?.passed}；目标1 finishedAt=${t1b.finishedAt}（未动）`);
    assert(t0b.attempt === t0.attempt + 1, `目标0 attempt 应 ${t0.attempt + 1}，实际 ${t0b.attempt}`);
    assert(Date.parse(t0b.finishedAt) > rfAt, `目标0 finishedAt(${t0b.finishedAt}) 应晚于补抓时刻（确为重抓）`);
    assert(t1b.finishedAt === t1.finishedAt, '未补抓目标1 不得被重抓（finishedAt 不变）');
    assert(t0b.integrity?.passed === true, `补抓后 integrity 应重新回填且通过，实际 ${JSON.stringify(t0b.integrity)?.slice(0, 160)}`);
    assert(fin2.meta.dbStatus === 'completed', `任务应再次收敛 completed，实际 ${fin2.meta.dbStatus}`);
    const evs = await eventsOf(ctx, taskId);
    const rfEv = evs.find(e => /目标补抓入队/.test(e.msg || ''));
    evidence('T7-07', `补抓事件：${rfEv?.msg}`);
    assert(rfEv && rfEv.msg.includes('forceUrls×1') && rfEv.msg.includes('e2e-指定URL补抓'),
      `应存在「↺ 目标补抓入队：forceUrls×1（e2e-指定URL补抓）」事件，实际 ${rfEv?.msg}`);
    // 口径记录：refetch 响应/目标行不回显 params（forceUrls 系统保留键不外露），原因经 task_events 展示
    evidence('T7-07', `口径：refetch 响应 target 字段=${JSON.stringify(Object.keys(r.json.target || {}))}（无 params，forceUrls/forceReason 经 task_events 展示）`);
    return `目标0 重抓 attempt ${t0.attempt}→${t0b.attempt}，forceUrls×1 原因事件在案，任务重新 completed`;
  });

  // ── T7-08：refetch 边界与鉴权 ──
  failAs('T7-08', 'medium', 'node tests/e2e/persist-resume/t07-t08-refetch.mjs');
  await runCase('T7-08', 'refetch 边界：他任务目标 404 / 不存在目标 404 / 无 token 401 / 空 body→forceAll', 'abnormal', async () => {
    const tgtNow = async () => {
      const d = await getTask(ctx, taskId);
      return d.targets.find(g => g.id === t1.id);
    };
    const t1Before = await tgtNow();
    // 他任务的目标（建第二个任务取其目标 id）
    const sub2 = await submitTask(ctx, 'persist-refetch他任务', [`${ctx.fixtureUrl}?rf=other`]);
    const fin3 = await waitAllDone(ctx, sub2.taskId, 1);
    const otherTid = fin3.targets[0].id;
    const r1 = await ctx.sb.api.post(`/api/tasks/${taskId}/targets/${otherTid}/refetch`, { all: true }, { token: ctx.token });
    evidence('T7-08', `他任务目标 tid=${otherTid} refetch → ${r1.status} ${JSON.stringify(r1.json)}`);
    assert(r1.status === 404, `跨任务目标 refetch 应 404（防跨任务写入），实际 ${r1.status}`);
    const r2 = await ctx.sb.api.post(`/api/tasks/${taskId}/targets/g_nonexistent/refetch`, { all: true }, { token: ctx.token });
    evidence('T7-08', `不存在目标 refetch → ${r2.status} ${JSON.stringify(r2.json)}`);
    assert(r2.status === 404, `不存在目标应 404，实际 ${r2.status}`);
    // 无 token（裸 fetch 无 Authorization 头）→ 401
    const r3res = await fetch(`http://127.0.0.1:${ADMIN_PORT}/api/tasks/${taskId}/targets/${t1.id}/refetch`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15000),
    });
    let r3json = null; try { r3json = await r3res.json(); } catch {}
    evidence('T7-08', `无 token refetch（裸 fetch 无 Authorization 头）→ ${r3res.status} ${JSON.stringify(r3json)}`);
    assert(r3res.status === 401, `无 token refetch 应 401，实际 ${r3res.status}`);
    // 空 body（无 urls 无 all）→ forceAll 整目标重抓
    const r5At = Date.now();
    const r5 = await ctx.sb.api.post(`/api/tasks/${taskId}/targets/${t1.id}/refetch`, {}, { token: ctx.token });
    assert(r5.status === 200 && r5.json?.ok === true, `空 body refetch 应 200，实际 ${r5.status}`);
    const t1c = await pollUntil('forceAll 补抓后目标1 重新 done', 120000, async () => {
      const g = await tgtNow();
      return g.status === 'done' && g.attempt === t1Before.attempt + 1 ? g : null;
    }, { intervalMs: 500 });
    evidence('T7-08', `空 body 补抓后：目标1 attempt=${t1c.attempt} finishedAt=${t1c.finishedAt}（基线 attempt=${t1Before.attempt}）`);
    assert(Date.parse(t1c.finishedAt) > r5At, '空 body 应触发整目标重抓（finishedAt 晚于补抓时刻）');
    const fin4 = await getTask(ctx, taskId);
    assert(fin4.meta.dbStatus === 'completed', `任务应重新收敛 completed，实际 ${fin4.meta.dbStatus}`);
    const evs = await eventsOf(ctx, taskId);
    const fa = evs.filter(e => /目标补抓入队：forceAll/.test(e.msg || ''));
    evidence('T7-08', `forceAll 事件：${fa.map(e => e.msg).join(' | ')}`);
    assert(fa.length >= 1 && fa.some(e => e.msg.includes('手动整目标重抓')), '无明细 URL 应按 forceAll（手动整目标重抓）语义入队');
    return '404/404/无 token 401/空 body→forceAll 全部按预期';
  });

  await teardown(ctx);
}, { watchdogMs: 9 * 60 * 1000 });
