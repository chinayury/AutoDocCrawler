// T7-03（interaction 强杀→重启→interrupted 对账）/ T7-04（normal resume 补跑收敛）
// T7-05（normal 已完成目标不重复执行多重证据）/ T7-06（interaction 重启后历史可见+会话存活）
// T7-17（normal 任务级时间戳/汇总一致性）
// 快照口径：强杀是异步过程（stopAdmin→端口确认→startAdmin），kill 前快照与实际死亡点之间存在
// 「最后一批目标仍可能完成落库」的窗口 → 以【重启后首次快照】为对比基线（这才是 kill 时刻的持久化真值）。
import {
  withScript, setup, teardown, runCase, failAs, evidence, submitTask, getTask,
  waitDoneAtLeast, waitAllDone, eventsOf, targetSnap, dirListing, crashAndRestart,
  assert, log,
} from './_lib.mjs';

const N = 6; // 目标数：targetConcurrency 默认 2 → 串批执行，保证 kill 时仍有未完成目标

await withScript('t03-t06-crash-resume', async (ctx) => {
  await setup(ctx);
  const urls = Array.from({ length: N }, (_, i) => `${ctx.fixtureUrl}?crash=${i}`);
  const sub = await submitTask(ctx, 'persist-崩溃恢复6目标', urls);
  const taskId = sub.taskId;
  log(`任务 ${taskId} 已提交：${N} 目标 ${JSON.stringify(sub.targets.map(g => g.id))}`);

  // 等 ≥3 done（此时必有未完成目标在跑/排队），快照后立刻强杀
  const snapTask = await waitDoneAtLeast(ctx, taskId, 3);
  const snap = targetSnap(snapTask);
  const startedAtBefore = snapTask.meta.startedAt;
  evidence('T7-03', `kill 前快照：目标态=[${snap.map(g => g.status).join(',')}]（快照与进程实际死亡点之间存在完成窗口，以重启后快照为准）`);

  // ── 强杀（taskkill /T /F 硬杀 = 模拟进程崩溃）→ 重启 → 重启后基线快照 ──
  await crashAndRestart(ctx, `kill 前快照 done=${snap.filter(g => g.status === 'done').length}`);
  const base = targetSnap(await getTask(ctx, taskId));
  const doneBase = base.filter(g => g.status === 'done');
  const itptBase = base.filter(g => g.status === 'interrupted');
  evidence('T7-03', `重启后基线：目标态=[${base.map(g => g.status).join(',')}]（done=${doneBase.length} interrupted=${itptBase.length}）`);
  if (doneBase.length < 1 || itptBase.length < 1) throw new Error(`重启后基线不合预期：done=${doneBase.length} interrupted=${itptBase.length}`);
  const baseFiles0 = await dirListing((await getTask(ctx, taskId)).targets.find(g => g.id === doneBase[0].id).outputDir);
  evidence('T7-05', `重启后已完成目标 0 产物清单：${baseFiles0.length} 个文件`);

  // ── T7-06：重启后历史可见 + 会话存活 ──
  failAs('T7-06', 'high', 'node tests/e2e/persist-resume/t03-t06-crash-resume.mjs');
  await runCase('T7-06', '重启后历史任务可见 + 旧会话存活 + 重新登录', 'interaction', async () => {
    const cfg = await ctx.sb.api.get('/api/config', { token: ctx.token });
    evidence('T7-06', `重启后旧 token GET /api/config → ${cfg.status}`);
    assert(cfg.status === 200, `重启后旧 token 应仍有效（sessions 表持久），实际 ${cfg.status}`);
    const detail = await ctx.sb.api.get(`/api/tasks/${taskId}`, { token: ctx.token });
    assert(detail.status === 200, `重启后历史任务详情应 200，实际 ${detail.status}`);
    const list = await ctx.sb.api.get('/api/tasks?limit=50', { token: ctx.token });
    assert((list.json?.tasks || []).some(t => t.id === taskId), '重启后任务列表应含历史任务');
    const jobs = await ctx.sb.api.get('/api/jobs', { token: ctx.token });
    assert((jobs.json?.jobs || []).some(j => j.id === taskId), '重启后旧路由 /api/jobs 应含历史任务');
    evidence('T7-06', `列表含历史任务：tasks=${list.json.tasks.length} 条，jobs=${jobs.json.jobs.length} 条`);
    const relogin = await ctx.sb.request('POST', '/api/login', { password: 'admin123' }, { token: '' });
    assert(relogin.status === 200 && relogin.json?.token, `重新登录应 200，实际 ${relogin.status}`);
    const againCfg = await ctx.sb.api.get('/api/config', { token: relogin.json.token });
    assert(againCfg.status === 200, '重新登录后的新 token 重启后亦应可用');
    return '旧 token（DB session）重启后免登录可用；重新登录正常；列表/详情/旧路由历史任务可见';
  });

  // ── T7-03：重启对账 interrupted ──
  failAs('T7-03', 'high', 'node tests/e2e/persist-resume/t03-t06-crash-resume.mjs');
  await runCase('T7-03', '运行中强杀 admin → 重启对账：任务/未完成目标标记 interrupted', 'interaction', async () => {
    const d = await getTask(ctx, taskId);
    evidence('T7-03', `重启后 meta.dbStatus=${d.meta.dbStatus} resumeHint=${JSON.stringify(d.resumeHint)} progress=${JSON.stringify(d.meta.progress)}`);
    assert(d.meta.dbStatus === 'interrupted', `任务应被对账为 interrupted，实际 ${d.meta.dbStatus}`);
    assert(typeof d.resumeHint === 'string' && d.resumeHint.includes('resume'), `interrupted 任务应带 resumeHint，实际 ${JSON.stringify(d.resumeHint)}`);
    const now = targetSnap(d);
    // 不变量①：kill 前已 done 的目标，重启后必须仍 done（不丢不退）
    for (const b of snap.filter(g => g.status === 'done')) {
      const g = now.find(x => x.id === b.id);
      assert(g?.status === 'done' && g.finishedAt === b.finishedAt, `kill 前已完成目标 ${b.id} 重启后应保持 done 且 finishedAt 不变`);
    }
    // 不变量②：重启后每个目标非 done 即 interrupted（running/pending 必须被对账收编，不允许残留）
    const stale = now.filter(g => !['done', 'interrupted'].includes(g.status));
    assert(stale.length === 0, `未完成目标应全部被对账为 interrupted（不得残留 running/pending），实际 ${JSON.stringify(stale.map(g => `${g.id}:${g.status}`))}`);
    // 不变量③：总数守恒
    assert(doneBase.length + itptBase.length === N, `目标总数应守恒 ${N}，实际 done=${doneBase.length} interrupted=${itptBase.length}`);
    // 对账事件
    const evs = await eventsOf(ctx, taskId);
    const reconEv = evs.filter(e => /进程重启，任务标记为 interrupted，可续跑/.test(e.msg || ''));
    evidence('T7-03', `对账事件 ${reconEv.length} 条：${reconEv.map(e => `[${e.level}]${(e.msg || '').slice(0, 40)}`).join(' | ')}`);
    assert(reconEv.length >= 1 && reconEv.every(e => e.level === 'warn'), '应存在 level=warn 的「进程重启，任务标记为 interrupted，可续跑」事件');
    return `dbStatus=interrupted，done ${doneBase.length} 保持，未完成 ${itptBase.length} → interrupted（无残留 running/pending），对账事件 ${reconEv.length} 条`;
  });

  // ── resume ──
  failAs('T7-04', 'medium', 'node tests/e2e/persist-resume/t03-t06-crash-resume.mjs');
  const resumedAt = Date.now();
  const rs = await ctx.sb.api.post(`/api/tasks/${taskId}/resume`, {}, { token: ctx.token });
  evidence('T7-04', `POST resume → ${rs.status} ${JSON.stringify(rs.json)}（期望 resumable=${itptBase.length} skipped=${doneBase.length}）`);

  // ── T7-04：resume 补跑收敛 ──
  await runCase('T7-04', 'resume 补跑：未完成目标补齐 → 任务重新收敛 completed', 'normal', async () => {
    assert(rs.status === 200 && rs.json?.ok === true, `resume 应 200 {ok:true}，实际 ${rs.status} ${JSON.stringify(rs.json)}`);
    assert(rs.json.resumable === itptBase.length, `resumable 应 ${itptBase.length}，实际 ${rs.json.resumable}`);
    assert(rs.json.skipped === doneBase.length, `skipped 应 ${doneBase.length}，实际 ${rs.json.skipped}`);
    const fin = await waitAllDone(ctx, taskId, N);
    const finSnaps = targetSnap(fin);
    evidence('T7-04', `resume 后终态：dbStatus=${fin.meta.dbStatus}，目标态=[${finSnaps.map(g => g.status).join(',')}]`);
    assert(fin.meta.dbStatus === 'completed', `任务应重新收敛 completed，实际 ${fin.meta.dbStatus}`);
    for (const b of itptBase) {
      const g = finSnaps.find(x => x.id === b.id);
      assert(g.status === 'done', `中断目标 ${b.id} 应补齐 done，实际 ${g.status}`);
      const finMs = Date.parse(g.finishedAt); // finishedAt 为 ISO 串，统一转 ms 再与 resume 时刻比较
      assert(Number.isFinite(finMs) && finMs > resumedAt, `中断目标 ${b.id} finishedAt(${g.finishedAt}) 应晚于 resume 时刻(${new Date(resumedAt).toISOString()}，确为新执行)`);
      assert(g.attempt === b.attempt + 1, `目标 ${b.id} attempt 应=${b.attempt + 1}（重启后基线 ${b.attempt}），实际 ${g.attempt}`);
    }
    const evs = await eventsOf(ctx, taskId);
    const resumeEv = evs.find(e => /任务续跑：入队/.test(e.msg || ''));
    evidence('T7-04', `续跑事件：${resumeEv?.msg}`);
    assert(resumeEv, '应存在「↻ 任务续跑：入队 N 个目标，跳过 M 个」事件');
    return `resumable=${rs.json.resumable} skipped=${rs.json.skipped}，补齐后 ${N}/${N} done，任务 completed`;
  });

  // ── T7-05：已完成目标不重复执行 ──
  failAs('T7-05', 'high', 'node tests/e2e/persist-resume/t03-t06-crash-resume.mjs');
  await runCase('T7-05', '已完成目标不重复执行（finishedAt/attempt/integrity/产物不变 + resume_skip 事件）', 'normal', async () => {
    const fin = await getTask(ctx, taskId);
    const finSnaps = targetSnap(fin);
    for (const b of doneBase) {
      const g = finSnaps.find(x => x.id === b.id);
      assert(g, `已完成目标 ${b.id} 应仍在列表`);
      assert(g.status === 'done', `目标 ${b.id} 应保持 done，实际 ${g.status}`);
      assert(g.finishedAt === b.finishedAt, `目标 ${b.id} finishedAt ${b.finishedAt} → ${g.finishedAt}（manifest 重写=被重跑）`);
      assert(g.attempt === b.attempt, `目标 ${b.id} attempt ${b.attempt} → ${g.attempt}（应不变）`);
      assert(g.fetchedAt === b.fetchedAt, `目标 ${b.id} result.fetchedAt ${b.fetchedAt} → ${g.fetchedAt}（应不变）`);
      assert(g.integrityJson === b.integrityJson, `目标 ${b.id} integrity_json 应逐字节不变（不得重新校验重写）`);
    }
    const firstDone = fin.targets.find(g => g.id === doneBase[0].id);
    const filesNow = await dirListing(firstDone.outputDir);
    evidence('T7-05', `目标 0 产物目录 resume 后 ${filesNow.length} 个文件（重启后基线 ${baseFiles0.length} 个）`);
    assert(filesNow.join('|') === baseFiles0.join('|'), '已完成目标产物文件清单应完全不变');
    const evs = await eventsOf(ctx, taskId);
    const skips = evs.filter(e => /续跑跳过目标/.test(e.msg || '') && /完整性校验已通过/.test(e.msg || ''));
    evidence('T7-05', `resume_skip 事件 ${skips.length} 条：${skips.map(e => `${(e.msg || '').slice(0, 46)}(reason=${e.data?.reason})`).join(' | ')}`);
    assert(skips.length === doneBase.length, `每条已完成目标应有一条跳过事件，实际 ${skips.length}/${doneBase.length}`);
    const starts = evs.filter(e => e.targetId && /▶ 目标 .* 开始（attempt/.test(e.msg || ''));
    for (const b of doneBase) {
      const n = starts.filter(e => e.targetId === b.id).length;
      assert(n === 1, `已完成目标 ${b.id} 全程应只执行 1 次（开始事件 ${n} 次）`);
    }
    return `${doneBase.length} 个已完成目标 finishedAt/attempt/integrity/产物清单全部不变，resume_skip=${skips.length}`;
  });

  // ── T7-17：任务级时间戳/汇总一致性 ──
  failAs('T7-17', 'low', 'node tests/e2e/persist-resume/t03-t06-crash-resume.mjs');
  await runCase('T7-17', 'resume 后任务级时间戳与 summary/progress 一致性', 'normal', async () => {
    const fin = await getTask(ctx, taskId);
    const m = fin.meta;
    evidence('T7-17', `startedAt kill前=${startedAtBefore} → 终态=${m.startedAt}；finishedAt=${m.finishedAt}（resume 时刻=${resumedAt}）`);
    assert(m.finishedAt > resumedAt, `finishedAt(${m.finishedAt}) 应晚于 resume 时刻`);
    assert(m.finishedAt > (m.startedAt || 0), 'finishedAt 应晚于 startedAt');
    const sumFiles = fin.targets.reduce((a, g) => a + (g.result?.files || 0), 0);
    const sumBytes = fin.targets.reduce((a, g) => a + (g.result?.bytes || 0), 0);
    evidence('T7-17', `summary=${JSON.stringify(m.summary)}；各目标 files 之和=${sumFiles} bytes 之和=${sumBytes}`);
    assert(m.summary?.files === sumFiles && m.summary?.bytes === sumBytes, `summary 应等于各目标之和（files ${m.summary?.files}vs${sumFiles}，bytes ${m.summary?.bytes}vs${sumBytes}）`);
    assert(m.progress?.done === N && m.progress?.total === N, `progress 应 ${N}/${N}，实际 ${JSON.stringify(m.progress)}`);
    const startedOverwritten = m.startedAt !== startedAtBefore;
    evidence('T7-17', `startedAt ${startedOverwritten ? '被 resume 后的新执行覆盖（口径：续跑重置任务开始时间）' : '保持 kill 前原值'}；finishedAt 单调递增 ✓`);
    return `finishedAt=${m.finishedAt}(>resume) summary.files=${m.summary?.files} progress=${m.progress.done}/${m.progress.total}；startedAt${startedOverwritten ? '已重置' : '保持'}`;
  });

  await teardown(ctx);
}, { watchdogMs: 9 * 60 * 1000 });
