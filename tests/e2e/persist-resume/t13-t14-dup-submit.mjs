// T7-13（interaction 同目标 in-flight 重复提交→撞键跳过）/ T7-14（interaction 同目标终态后重复提交→重抓）
import {
  withScript, setup, teardown, runCase, failAs, evidence, submitTask, getTask,
  waitAllDone, eventsOf, assert, pollUntil, log,
} from './_lib.mjs';

let ctx; // withScript 回调句柄
await withScript('t13-t14-dup-submit', async (c) => {
  ctx = c;
  await setup(ctx);
  const dupUrl = `${ctx.fixtureUrl}?dup=x`;

  // ── T7-13：A 运行中重复提交同 URL ──
  failAs('T7-13', 'medium', 'node tests/e2e/persist-resume/t13-t14-dup-submit.mjs');
  const subA = await submitTask(ctx, 'persist-撞键任务A', [dupUrl]);
  await pollUntil('任务 A 进入 running（目标在跑）', 60000, async () => {
    const d = await getTask(ctx, subA.taskId);
    return d.meta.dbStatus === 'running' ? d : null;
  }, { intervalMs: 300 });
  evidence('T7-13', `任务 A=${subA.taskId} 已 running，提交同 URL 任务 B`);
  const subB = await submitTask(ctx, 'persist-撞键任务B', [dupUrl]);
  await runCase('T7-13', '同一目标 in-flight 重复提交：B 撞键跳过 + conflictTaskId/原因在案，A/B 均收敛', 'interaction', async () => {
    // B 的创建响应（口径探测：synthetic skipped 目标不落 DB 行）
    evidence('T7-13', `任务 B=${subB.taskId} 创建响应 targets=${JSON.stringify(subB.targets)}（若为空数组=撞键 skipped 为合成条目不落库）`);
    const finB = await pollUntil('任务 B 收敛', 30000, async () => {
      const d = await getTask(ctx, subB.taskId);
      return d.meta.dbStatus === 'completed' || d.meta.dbStatus === 'failed' ? d : null;
    }, { intervalMs: 300 });
    evidence('T7-13', `任务 B 终态：dbStatus=${finB.meta.dbStatus} progress=${JSON.stringify(finB.meta.progress)} targets(${finB.targets.length} 行 DB)=[${finB.targets.map(g => g.status).join(',')}]`);
    assert(finB.meta.dbStatus === 'completed', `撞键任务 B 应收敛 completed（skipped 不致失败），实际 ${finB.meta.dbStatus}`);
    assert(finB.meta.progress?.skipped === 1, `B 的 progress.skipped 应=1（撞键合成条目计入），实际 ${JSON.stringify(finB.meta.progress)}`);
    // B 的目标行不得真实执行：DB 无行 或 无 done 目标
    assert(finB.targets.every(g => g.status !== 'done'), 'B 不得出现真实执行过的 done 目标');
    // 原因在案：B 事件含撞键跳过 + conflict 任务 id。
    // 事件走 EventBuffer 批量冲刷（500ms 定时器），创建即读可能还没落库——轮询等事件出现再断言。
    const dupEv = await pollUntil('B 撞键事件落库', 15000, async () => {
      const evs = await eventsOf(ctx, subB.taskId);
      return evs.find(e => /撞键跳过/.test(e.msg || '') || /未入队/.test(e.msg || ''));
    }, { intervalMs: 300 });
    evidence('T7-13', `B 撞键事件：${dupEv?.msg}`);
    assert(dupEv && dupEv.msg.includes(String(subA.taskId)), `撞键原因应指明冲突任务 ${subA.taskId}，实际 ${dupEv?.msg}`);
    // A 不受影响，正常完成
    const finA = await waitAllDone(ctx, subA.taskId, 1);
    assert(finA.meta.dbStatus === 'completed', `任务 A 应正常完成，实际 ${finA.meta.dbStatus}`);
    evidence('T7-13', `任务 A 正常 completed，目标 finishedAt=${finA.targets[0].finishedAt}`);
    return `B 撞键 skipped（progress.skipped=1、原因指明任务 ${subA.taskId}），A 正常 completed`;
  });

  // ── T7-14：A 完成后重复提交同 URL → 正常重抓 ──
  failAs('T7-14', 'medium', 'node tests/e2e/persist-resume/t13-t14-dup-submit.mjs');
  await runCase('T7-14', '同一目标终态后重复提交：不撞键，新任务正常重抓（fetchedAt 更新）', 'interaction', async () => {
    // 必须等 A 真正收敛终态：A 仍 in-flight 时 C 会被去重跳过（那正是 T7-13 的口径），
    // 先等 A 的 DB 状态落终态再重提，否则测的不是「终态后重提」
    const finA = await waitAllDone(ctx, subA.taskId, 1);
    const aFin = finA.targets[0].finishedAt;
    evidence('T7-14', `A 已收敛：dbStatus=${finA.meta.dbStatus} 目标0 finishedAt=${aFin}`);
    const subC = await submitTask(ctx, 'persist-终态后重提', [dupUrl]);
    evidence('T7-14', `终态后重提任务 C=${subC.taskId} 创建响应 targets=${JSON.stringify(subC.targets)}`);
    assert(subC.targets.length === 1 && subC.targets[0].id && subC.targets[0].status !== 'skipped',
      `终态后重提应正常建目标行（非 skipped），实际 ${JSON.stringify(subC.targets)}`);
    const finC = await waitAllDone(ctx, subC.taskId, 1);
    const cT = finC.targets[0];
    evidence('T7-14', `任务 C 重抓完成：dbStatus=${finC.meta.dbStatus} finishedAt=${cT.finishedAt}（A 的=${aFin}）`);
    assert(finC.meta.dbStatus === 'completed', `任务 C 应重抓完成，实际 ${finC.meta.dbStatus}`);
    assert(Date.parse(cT.finishedAt) > Date.parse(aFin), `C 目标 finishedAt(${cT.finishedAt}) 应晚于 A(${aFin})——确为重新抓取而非复用`);
    assert(cT.id !== finA.targets[0].id, 'C 与 A 应是不同目标行（独立重抓）');
    return `终态后同 URL 重提正常重抓：C finishedAt=${cT.finishedAt} > A finishedAt=${aFin}`;
  });

  await teardown(ctx);
}, { watchdogMs: 7 * 60 * 1000 });
