// T7-16（interaction 两轮崩溃 + 两轮 resume：仍正确收敛且历史 done 一律不重跑）
// 覆盖边界说明（如实记录，不虚构覆盖）：本用例锚定「两轮强杀 + 两轮 resume 后任务正确收敛、
// 已 done 目标 finishedAt/attempt 全不变、对账/续跑事件在案」。「kill 时任务恰为 interrupted」
// 这一竞态不在本用例的确定性范围内——fixture 静态站单请求亚秒级完成，resume 的 HTTP 往返
// （含新进程冷启动 + 对账）本身就让剩余目标跑完，实测 poll 命中到 kill 落地之间 3 个目标即跑完；
// interrupted 路径的完整闭环由 T7-15（pause → kill → 重启 → resume）确定性覆盖。故本用例对
// kill 时的任务状态做条件化断言（interrupted 或 completed 均为正确行为），核心断言是收敛性 +
// 历史成果不重跑。
import {
  withScript, setup, teardown, runCase, failAs, evidence, submitTask, getTask,
  targetSnap, crashAndRestart, waitAllDone, assert, pollUntil, log,
} from './_lib.mjs';

// 确定性时序设计（历史八轮失败的结论）：
// ① 无限流 + 轮询撞窗口：fixture 静态站亚秒级抓完目标，任何"事后干预"（pause/kill）都赶不上——
//    pause 返回 deferred:0（无对象可冻结）、kill 前剩余目标已被追完，测不到「恢复中途」。
// ② ratePerMinute=300/burst=2：单目标仅约 0.4s，100ms 轮询仍晚一步（命中即 12/12 全 done）。
// ③ ratePerMinute=60/burst=1 + N=12：单目标约 5s（限流生效），但总时长叠加看门狗被杀
//    （TimeoutError 实为看门狗杀进程，非轮询本身）。
// ④⑤⑥ N=4/6 + 限流 + 命中条件收紧到「未终态 ≥2」：仍不稳——crashAndRestart 约 800ms 的窗口内
//    剩余目标被追完，任务提前 completed，第二次 resume 返回 resumable:0 空转。
// ⑦ resume→pause 冻结（无限流）：resume 的 HTTP 往返（含新进程冷启动 + 对账 + 目标跑完）足够长，
//    返回时目标已全部 done，pause 冻结不到对象（deferred:0）。
// ⑧ 提交后立即 pause + resume 后立即 pause：第一轮 pause 完全确定性（done=1 冻结 5 个），
//    但 resume 的 HTTP 往返同样让目标全部跑完之后 pause 才生效。
// ⑨ 嵌套 params 才对：submitTask 的 extra 是顶层 spread——扁平传 targetConcurrency/ratePerMinute
//    会被服务层当未知键静默丢弃（实测 params_json 落库仍是 CODE_DEFAULTS 原值），必须传
//    { params: {...} } 走 body.params 嵌套契约（tasks.routes.mjs:142 sanitizeParams(body.params)）。
// 最终方案：第一轮 pause 冻结制造确定性基线（T7-15 同款手段，实测 done≥1/冻结 ≥1 个）；
// 任务级 targetConcurrency=1 让第一轮只剩 1 个目标在跑，pause 后冻结数稳定；
// 第二轮 resume 后「一见新增 done 即 pause + kill」——deferred 可能为 0（剩余目标已被
// claimTarget 批量领成 running，pause 只冻 pending 行），此时目标会在 kill 前跑完，
// 任务落 completed；两种收敛都接受，按 kill 前快照的未终态数条件化断言。
const N = 6;
await withScript('t16-double-crash', async (ctx) => {
  await setup(ctx);
  // 任务级限流必须走嵌套 body.params：submitTask 的 extra 是顶层 spread，扁平传
  // targetConcurrency/ratePerMinute 会被服务层当未知键丢弃（实测落库仍是 CODE_DEFAULTS）
  const sub = await submitTask(ctx, 'persist-二次崩溃恢复', Array.from({ length: N }, (_, i) => `${ctx.fixtureUrl}?dbl=${i}`),
    { params: { targetConcurrency: 1, ratePerMinute: 60, rateBurst: 1 } });
  const taskId = sub.taskId;

  // 第一轮：提交后立即 pause（冻结待跑目标，只放行已领取的 running），等 running 收尾后强杀
  const pa1 = await ctx.sb.api.post(`/api/tasks/${taskId}/pause`, {}, { token: ctx.token });
  const hold1 = await pollUntil('第一轮 pause 后无 running 目标', 120000, async () => {
    const d = await getTask(ctx, taskId);
    return targetSnap(d).filter(g => g.status === 'running').length === 0 ? d : null;
  }, { intervalMs: 200 });
  const hold1Snap = targetSnap(hold1);
  const hold1Done = hold1Snap.filter(g => g.status === 'done').length;
  const hold1Frozen = hold1Snap.filter(g => g.status !== 'done').length;
  evidence('T7-16', `第一轮暂停快照（pause=${pa1.status}）：done=${hold1Done} 冻结 ${hold1Frozen} 个`);
  if (hold1Done < 1 || hold1Frozen < 1) throw new Error(`第一轮暂停快照不合预期：done=${hold1Done} 冻结=${hold1Frozen}`);
  await crashAndRestart(ctx, '第一轮 kill');
  const base1 = targetSnap(await getTask(ctx, taskId));
  const done1 = base1.filter(g => g.status === 'done');
  const itpt1 = base1.filter(g => g.status === 'interrupted');
  evidence('T7-16', `第一轮重启基线：done=${done1.length} interrupted=${itpt1.length}，[${base1.map(g => g.status).join(',')}]`);
  if (done1.length < 1 || itpt1.length < 1) throw new Error(`第一轮基线不合预期：done=${done1.length} interrupted=${itpt1.length}`);

  // 第一次 resume：把冻结/中断目标全部翻回可跑并唤醒队列。轮询 Promise 先于 POST 启动，
  // 一见新增 done 立即 pause。注意 pause 只能冻结 pending 行：claimTarget 在 DB 层会把可领目标
  // 批量领成 running（#admission 只是拒绝执行并 releaseBack），故命中的窗口很窄——若 pause 时
  // 已无 pending 行（deferred=0），说明剩余目标都已被领取或在跑，此时退化为「直接 kill」，
  // 由重启对账把 running 行标为 interrupted，同样构成「恢复中途 + 未终态在案」现场。
  const midP = pollUntil('resume 后新增 ≥1 done', 180000, async () => {
    const d = await getTask(ctx, taskId);
    const s = targetSnap(d);
    const doneN = s.filter(g => g.status === 'done').length;
    return doneN > done1.length ? { s, doneN } : null;
  }, { intervalMs: 50 });
  await ctx.sb.api.post(`/api/tasks/${taskId}/resume`, {}, { token: ctx.token });
  const mid = await midP;
  evidence('T7-16', `resume 后新增 done：done=${mid.doneN}/${N}，立即 pause 冻结剩余待领取目标`);
  const pa2 = await ctx.sb.api.post(`/api/tasks/${taskId}/pause`, {}, { token: ctx.token });
  evidence('T7-16', `第二轮 pause → ${pa2.status} ${JSON.stringify(pa2.json)}`);
  assert(pa2.status === 200 && pa2.json?.ok === true, `第二轮 pause 应 200，实际 ${pa2.status}`);
  // 等在跑目标自然收尾（暂停语义：running 不被中断）；deferred=0 时无可冻结行，running 行
  // 会自行跑完——两种收敛都接受，未终态数以 kill 前快照为准
  const hold2 = await pollUntil('第二轮 pause 后无 running 目标', 120000, async () => {
    const d = await getTask(ctx, taskId);
    return targetSnap(d).filter(g => g.status === 'running').length === 0 ? d : null;
  }, { intervalMs: 200 });
  const hold2Snap = targetSnap(hold2);
  const holdDone = hold2Snap.filter(g => g.status === 'done').length;
  const holdFrozen = hold2Snap.filter(g => g.status !== 'done').length;
  evidence('T7-16', `第二轮 kill 时（恢复中途）：done=${holdDone}/${N}，未终态 ${holdFrozen} 个，dbStatus=${hold2.meta.dbStatus}`);
  assert(holdDone >= 1, `恢复中途至少应有 1 个新增 done，实际 ${holdDone}`);
  await crashAndRestart(ctx, '第二轮 kill');
  const base2 = targetSnap(await getTask(ctx, taskId));
  evidence('T7-16', `第二轮重启基线：[${base2.map(g => g.status).join(',')}]`);
  // 权威口径：重启对账把 kill 瞬间的未终态目标标为 interrupted（对账只标记不重跑），
  // 故 base2 的 interrupted 数即 kill 瞬间真实未终态数
  const done2 = base2.filter(g => g.status === 'done');
  const itpt2 = base2.filter(g => g.status === 'interrupted');

  failAs('T7-16', 'medium', 'node tests/e2e/persist-resume/t16-double-crash.mjs');
  await runCase('T7-16', '两轮强杀 + 两轮 resume：仍正确收敛且历史 done 一律不重跑', 'interaction', async () => {
    const d0 = await getTask(ctx, taskId);
    // 恢复中被强杀：对账把 running/queued 任务置 interrupted；若 kill 前目标已全部跑完则任务已是
    // completed 终态，对账不改写终态（终态任务不参与对账）——两者都是正确行为，按 holdFrozen 区分
    assert(['interrupted', 'completed'].includes(d0.meta.dbStatus),
      `二次重启后应为 interrupted 或 completed，实际 ${d0.meta.dbStatus}`);
    assert(done2.length + itpt2.length === N, `目标总数守恒，实际 done=${done2.length} interrupted=${itpt2.length}`);
    assert(done2.length >= done1.length, `第二轮基线 done 数不得少于第一轮（不重跑），实际 ${done1.length}→${done2.length}`);
    const r = await ctx.sb.api.post(`/api/tasks/${taskId}/resume`, {}, { token: ctx.token });
    evidence('T7-16', `第二次 POST resume → ${r.status} ${JSON.stringify(r.json)}`);
    assert(r.status === 200 && r.json?.ok === true, `第二次 resume 应 200，实际 ${r.status}`);
    // 语义锚点：kill 时确有未终态目标（holdFrozen>0）则第二次 resume 必真实入队；
    // 已被追完（holdFrozen=0，任务 completed）时 resume 走幂等早退返回 resumable=0，同样正确
    if (holdFrozen > 0) {
      assert(d0.meta.dbStatus === 'interrupted', `有未终态目标时应为 interrupted，实际 ${d0.meta.dbStatus}`);
      assert(r.json.resumable >= 1, `第二次 resume 应真实入队（中断目标 ${itpt2.length} 个），实际 resumable=${r.json.resumable}`);
    } else {
      assert(d0.meta.dbStatus === 'completed', `无未终态目标时应已 completed，实际 ${d0.meta.dbStatus}`);
    }
    const fin = await waitAllDone(ctx, taskId, N, 300000);
    const finSnaps = targetSnap(fin);
    evidence('T7-16', `终态：dbStatus=${fin.meta.dbStatus} [${finSnaps.map(g => g.status).join(',')}]`);
    assert(fin.meta.dbStatus === 'completed', `二次崩溃后应最终 completed，实际 ${fin.meta.dbStatus}`);
    // 两轮基线的 done 目标全部不得重跑
    for (const b of [...done1, ...done2]) {
      const g = finSnaps.find(x => x.id === b.id);
      assert(g.finishedAt === b.finishedAt && g.attempt === b.attempt,
        `已 done 目标 ${b.id} 不得重复执行：finishedAt ${b.finishedAt}→${g.finishedAt} attempt ${b.attempt}→${g.attempt}`);
    }
    const evs = (await ctx.sb.api.get(`/api/tasks/${taskId}/events?afterSeq=0&limit=1000`, { token: ctx.token })).json.events;
    const reconN = evs.filter(e => /进程重启，任务标记为 interrupted，可续跑/.test(e.msg || '')).length;
    const resumeN = evs.filter(e => /任务续跑：入队/.test(e.msg || '')).length;
    evidence('T7-16', `全程对账事件 ${reconN} 条、续跑事件 ${resumeN} 条`);
    // 对账事件只在「崩溃时任务仍 running/queued」时产生：第一轮 kill 前 pause 冻结目标在案，
    // 任务必未终态；第二轮按 holdFrozen 区分——有未终态目标则任务未终态（对账第 2 次），
    // 全 done 则任务已 completed（对账不标记终态，少 1 次属正确行为）
    const expectRecon = holdFrozen > 0 ? 2 : 1;
    assert(reconN >= expectRecon && resumeN >= 1,
      `应有 ≥${expectRecon} 次对账与 ≥1 次续跑事件（第二轮 kill 时未终态目标 ${holdFrozen} 个），实际 对账=${reconN} 续跑=${resumeN}`);
    return `两轮强杀两轮 resume：${N}/${N} done completed（第二轮 kill 时未终态 ${holdFrozen} 个，dbStatus=${d0.meta.dbStatus}），${done1.length + done2.length} 个历史 done 目标 finishedAt/attempt 全不变，对账 ${reconN}/续跑 ${resumeN} 事件在案`;
  });

  await teardown(ctx);
}, { watchdogMs: 9 * 60 * 1000 });
