// T7-11（abnormal resume 已全部成功任务）/ T7-12（abnormal resume 无可跑目标任务）
// 边界关注点：resumable=0 时任务被置回 queued 是否永久卡死（不收敛、不报错），如实记录。
import {
  withScript, setup, teardown, runCase, failAs, evidence, submitTask, getTask,
  waitAllDone, eventsOf, assert, delay, pollUntil, log,
} from './_lib.mjs';

async function probeStuckQueued(ctx, taskId, label) {
  // 终态判定：连续观察 12s，状态若收敛（completed/failed/interrupted/canceled）则返回；否则确认卡 queued
  const states = [];
  let final = null;
  for (let i = 0; i < 12; i++) {
    await delay(1000);
    const d = await getTask(ctx, taskId);
    states.push(d.meta.dbStatus);
    if (['completed', 'failed', 'interrupted', 'canceled'].includes(d.meta.dbStatus)) { final = d; break; }
  }
  const last = await getTask(ctx, taskId);
  evidence('T7-11', `${label} 12s 状态轨迹：${states.join('→')}${states.length < 12 ? '（提前收敛）' : '（12s 无收敛）'}`);
  return { states, last, stuck: !['completed', 'failed', 'interrupted', 'canceled'].includes(last.meta.dbStatus) };
}

await withScript('t11-t12-resume-stuck', async (ctx) => {
  await setup(ctx);

  // ── T7-11：resume 一个已全部成功的任务 ──
  failAs('T7-11', 'medium', 'node tests/e2e/persist-resume/t11-t12-resume-stuck.mjs');
  const subA = await submitTask(ctx, 'persist-全成功再resume', [`${ctx.fixtureUrl}?alldone=0`]);
  const finA = await waitAllDone(ctx, subA.taskId, 1);
  const doneFin = finA.targets[0].finishedAt;
  evidence('T7-11', `任务 ${subA.taskId} 首轮 completed，目标 finishedAt=${doneFin}`);
  await runCase('T7-11', 'resume 已全部成功任务：resumable=0，任务被置 queued 后是否收敛', 'abnormal', async () => {
    const r = await ctx.sb.api.post(`/api/tasks/${subA.taskId}/resume`, {}, { token: ctx.token });
    evidence('T7-11', `POST resume（已 completed 任务）→ ${r.status} ${JSON.stringify(r.json)}`);
    assert(r.status === 200 && r.json?.ok === true, `HTTP 应 200 {ok:true}，实际 ${r.status}`);
    assert(r.json.resumable === 0 && r.json.skipped === 1, `resumable 应 0 skipped 应 1（done 目标按 integrity_passed 跳过），实际 ${JSON.stringify(r.json)}`);
    const probe = await probeStuckQueued(ctx, subA.taskId, '全成功任务 resume 后');
    const evs = await eventsOf(ctx, subA.taskId);
    const skipEv = evs.filter(e => /续跑跳过目标/.test(e.msg || ''));
    const resumeEv = evs.filter(e => /任务续跑：入队/.test(e.msg || ''));
    evidence('T7-11', `跳过事件=${skipEv.length} 条（${skipEv.map(e => e.data?.reason).join(',')}）；续跑事件=${resumeEv.map(e => e.msg).join(' | ')}`);
    if (probe.stuck) {
      // 卡死实据：任务停留 queued（旧口径映射显示 running），目标保持 done 不重跑
      const list = await ctx.sb.api.get('/api/tasks?limit=50', { token: ctx.token });
      const row = list.json.tasks.find(t => t.id === subA.taskId);
      evidence('T7-11', `卡死实据：dbStatus=${probe.last.meta.dbStatus}（列表 status 映射=${row?.status}），目标仍 done=${probe.last.targets.every(g => g.status === 'done')} finishedAt 不变=${probe.last.targets[0].finishedAt === doneFin}`);
      assert(probe.last.meta.dbStatus === 'queued', `应停留 queued，实际 ${probe.last.meta.dbStatus}`);
      assert(row?.status === 'running', `旧口径映射应显示 running（误导性展示），实际 ${row?.status}`);
      // 恢复路径验证：cancel 可解锁
      const c = await ctx.sb.api.post(`/api/tasks/${subA.taskId}/cancel`, {}, { token: ctx.token });
      evidence('T7-11', `cancel 解锁卡死任务 → ${c.status} ${JSON.stringify(c.json)}`);
      const after = await getTask(ctx, subA.taskId);
      evidence('T7-11', `解锁后 dbStatus=${after.meta.dbStatus}`);
      throw new Error(`缺陷：completed 任务 resume 后（resumable=0）被置 queued 且 12s 无任何收敛（轨迹 ${probe.states.join('→')}），任务永久停留 queued/映射 running；仅能靠 cancel/refetch 解锁`);
    }
    return `resume 后 12s 内自行收敛至 ${probe.last.meta.dbStatus}（未卡死）`;
  });

  // ── T7-12：resume 一个无可跑目标的任务（全部目标 canceled）──
  failAs('T7-12', 'medium', 'node tests/e2e/persist-resume/t11-t12-resume-stuck.mjs');
  const subB = await submitTask(ctx, 'persist-取消后resume', [`${ctx.fixtureUrl}?cxl=0`, `${ctx.fixtureUrl}?cxl=1`]);
  await delay(1500); // 让部分目标开始
  const c = await ctx.sb.api.post(`/api/tasks/${subB.taskId}/cancel`, {}, { token: ctx.token });
  evidence('T7-12', `POST cancel → ${c.status} ${JSON.stringify(c.json)}`);
  // cancel 是异步协停：任务行立即落 canceled，在跑目标要等执行体检查点响应后才落 canceled——
  // 先等目标全部终态（done 也算终态：先跑完的目标不会被取消影响），避免把「协停窗口」误读成目标被复活
  await pollUntil('任务 B 目标全部终态（协停落定）', 120000, async () => {
    const d = await getTask(ctx, subB.taskId);
    return d.targets.every(g => ['canceled', 'failed', 'interrupted', 'done', 'skipped'].includes(g.status)) ? d : null;
  }, { intervalMs: 300 });
  const finB = await getTask(ctx, subB.taskId);
  evidence('T7-12', `取消后：dbStatus=${finB.meta.dbStatus} 目标态=[${finB.targets.map(g => g.status).join(',')}]`);
  await runCase('T7-12', 'resume 已取消任务：无 force 409 拒绝 / force:true 经 F-29 闭环复活且不卡 queued', 'abnormal', async () => {
    // finding #23 口径（tasks.routes.mjs:185）：canceled 是用户显式终止意图，默认拒绝 resume（409），
    // 须显式 force:true 才进入对账——防止误触 resume 把取消意图静默撤销。原冻结断言 200 已随修复过期。
    const r = await ctx.sb.api.post(`/api/tasks/${subB.taskId}/resume`, {}, { token: ctx.token });
    evidence('T7-12', `POST resume（canceled 任务，无 force）→ ${r.status} ${JSON.stringify(r.json)}`);
    assert(r.status === 409, `canceled 任务无 force resume 应 409（finding #23 安全口径），实际 ${r.status} ${JSON.stringify(r.json)}`);
    assert(!r.json?.ok, `被拒绝时不应返回 {ok:true}，实际 ${JSON.stringify(r.json)}`);
    // 拒绝后任务必须保持 canceled 终态，目标不得复活
    const after0 = await getTask(ctx, subB.taskId);
    evidence('T7-12', `拒绝后：dbStatus=${after0.meta.dbStatus} 目标态=[${after0.targets.map(g => g.status).join(',')}]`);
    assert(after0.meta.dbStatus === 'canceled', `拒绝后任务应保持 canceled，实际 ${after0.meta.dbStatus}`);
    // done 是合法终态（取消前已跑完的目标），此处只断言「无目标被复活执行」（pending/running）
    assert(after0.targets.every(g => ['canceled', 'failed', 'interrupted', 'done', 'skipped'].includes(g.status)),
      `canceled 目标不得被 resume 复活执行，实际 [${after0.targets.map(g => g.status).join(',')}]`);
    // force:true 才进入对账。F-29 口径（reconcile.mjs:169）：canceled 目标 attempt<max_attempts
    // 会被重新入队（「取消→反悔→继续」闭环）——显式 force 即用户确认要复活，这是设计行为而非缺陷。
    const rF = await ctx.sb.api.post(`/api/tasks/${subB.taskId}/resume`, { force: true }, { token: ctx.token });
    evidence('T7-12', `POST resume（canceled 任务，force:true）→ ${rF.status} ${JSON.stringify(rF.json)}`);
    assert(rF.status === 200 && rF.json?.ok === true, `force:true resume 应 200 {ok:true}，实际 ${rF.status} ${JSON.stringify(rF.json)}`);
    const probe = await probeStuckQueued(ctx, subB.taskId, '取消后任务 force resume');
    const after = probe.last;
    evidence('T7-12', `force resume 后目标态=[${after.targets.map(g => g.status).join(',')}] dbStatus=${after.meta.dbStatus}`);
    // 断言「全部目标终态且任务不卡 queued」——force 下的复活是显式授权，不在此拦
    assert(after.targets.every(g => ['canceled', 'done', 'failed', 'interrupted', 'skipped'].includes(g.status)),
      `force resume 后目标应全部终态，实际 [${after.targets.map(g => g.status).join(',')}]`);
    const evs = await eventsOf(ctx, subB.taskId);
    evidence('T7-12', `复活相关事件：${evs.filter(e => /续跑重新入队|任务续跑/.test(e.msg || '')).map(e => e.msg.slice(0, 60)).join(' | ')}`);
    if (probe.stuck) {
      throw new Error(`缺陷：canceled 任务 force resume 后被置 queued 且 12s 无收敛（轨迹 ${probe.states.join('→')}）`);
    }
    // 补充场景：cancel 完全落定（目标全部 canceled 终态）后再 resume —— 真·无可跑目标任务
    const subD = await submitTask(ctx, 'persist-全canceled再resume', [`${ctx.fixtureUrl}?cxl2=0`]);
    await pollUntil('任务 D 目标开始执行', 60000, async () => {
      const d = await getTask(ctx, subD.taskId);
      return d.targets.some(g => g.status === 'running') ? d : null;
    }, { intervalMs: 300 });
    await ctx.sb.api.post(`/api/tasks/${subD.taskId}/cancel`, {}, { token: ctx.token });
    const finD = await pollUntil('任务 D 完全取消（任务+目标均终态）', 60000, async () => {
      const d = await getTask(ctx, subD.taskId);
      return d.meta.dbStatus === 'canceled' && d.targets.every(g => g.status === 'canceled') ? d : null;
    }, { intervalMs: 300 });
    evidence('T7-12', `全 canceled 基线：dbStatus=${finD.meta.dbStatus} 目标态=[${finD.targets.map(g => g.status).join(',')}]`);
    // 无 force 先确认仍被 409 挡住（finding #23 口径在补充场景同样成立）
    const rD0 = await ctx.sb.api.post(`/api/tasks/${subD.taskId}/resume`, {}, { token: ctx.token });
    evidence('T7-12', `POST resume（全 canceled，无 force）→ ${rD0.status} ${JSON.stringify(rD0.json)}`);
    assert(rD0.status === 409, `全 canceled 任务无 force resume 应 409，实际 ${rD0.status}`);
    const rD = await ctx.sb.api.post(`/api/tasks/${subD.taskId}/resume`, { force: true }, { token: ctx.token });
    evidence('T7-12', `POST resume（全 canceled，force:true）→ ${rD.status} ${JSON.stringify(rD.json)}`);
    const probeD = await probeStuckQueued(ctx, subD.taskId, '全 canceled 任务 force resume 后');
    const afterD = probeD.last;
    evidence('T7-12', `全 canceled force resume 后：dbStatus=${afterD.meta.dbStatus} 目标态=[${afterD.targets.map(g => g.status).join(',')}]`);
    // F-29 口径（reconcile.mjs:169）：force:true 下 canceled 目标 attempt<max_attempts 即重新入队
    //（「取消→反悔→继续」闭环）——这是显式授权的复活，不是缺陷。此处只验证不卡 queued 且终态收敛。
    assert(afterD.targets.every(g => ['canceled', 'done', 'failed', 'interrupted', 'skipped'].includes(g.status)),
      `force resume 后目标应全部终态，实际 [${afterD.targets.map(g => g.status).join(',')}]`);
    if (probeD.stuck) {
      throw new Error(`缺陷：全 canceled 任务 force resume 后被置 queued 且 12s 无收敛（轨迹 ${probeD.states.join('→')}）`);
    }
    return `无 force 被 409 挡下；force resume 后自行收敛至 ${after.meta.dbStatus}；全 canceled 场景收敛至 ${afterD.meta.dbStatus}（F-29 显式复活后正常跑完）`;
  });

  await teardown(ctx);
}, { watchdogMs: 7 * 60 * 1000 });
