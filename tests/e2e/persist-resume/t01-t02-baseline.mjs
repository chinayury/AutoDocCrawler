// T7-01（normal 干净库启动对账零标记）/ T7-02（normal 任务/目标/完整性全量落库）
import {
  withScript, setup, teardown, runCase, failAs, evidence, submitTask, getTask,
  waitAllDone, eventsOf, assert, dirListing, pollUntil,
} from './_lib.mjs';

await withScript('t01-t02-baseline', async (ctx) => {
  await setup(ctx);

  // ── T7-01：全新 app.db 启动：无任务、无 interrupted 误标、对账 0 标记 ──
  failAs('T7-01', 'medium', 'node tests/e2e/persist-resume/t01-t02-baseline.mjs');
  await runCase('T7-01', '干净库启动：无历史任务、启动对账零标记', 'normal', async () => {
    const r = await ctx.sb.api.get('/api/tasks?limit=50', { token: ctx.token });
    assert(r.status === 200 && Array.isArray(r.json?.tasks), `GET /api/tasks 应 200 含 tasks，实际 ${r.status}`);
    evidence('T7-01', `GET /api/tasks → ${r.status}，tasks.length=${r.json.tasks.length}`);
    assert(r.json.tasks.length === 0, `全新库任务列表应为空，实际 ${r.json.tasks.length} 条`);
    const bootLog = ctx.sb.tail(200);
    const reconciles = bootLog.split('\n').filter(l => l.includes('启动对账'));
    evidence('T7-01', `启动对账日志行：${reconciles.join(' | ').trim() || '（未出现在尾部 200 行内）'}`);
    assert(!/启动对账：任务→interrupted [1-9]/.test(bootLog), '启动对账不得在干净库上标记 interrupted 任务');
    return '空库 0 任务、对账零标记';
  });

  // ── T7-02：2 目标任务完整落库：任务行/目标行/integrity/summary/镜像 ──
  failAs('T7-02', 'medium', 'node tests/e2e/persist-resume/t01-t02-baseline.mjs');
  await runCase('T7-02', '任务与目标全量落库（含 integrity 五类校验与 summary 聚合）', 'normal', async () => {
    const sub = await submitTask(ctx, 'persist-基线2目标', [
      `${ctx.fixtureUrl}?base=0`, `${ctx.fixtureUrl}?base=1`,
    ]);
    const taskId = sub.taskId;
    evidence('T7-02', `POST /api/tasks → taskId=${taskId}，创建响应 targets=${JSON.stringify(sub.targets)}`);
    assert(sub.targets.length === 2 && sub.targets.every(g => g.id && g.status !== 'skipped'), '2 目标应全部创建成功');
    const fin = await waitAllDone(ctx, taskId, 2);
    evidence('T7-02', `waitAllDone 命中时刻：meta.dbStatus=${fin.meta.dbStatus} progress=${JSON.stringify(fin.meta.progress)} summary=${JSON.stringify(fin.meta.summary)}`);
    assert(fin.meta.dbStatus === 'completed', `任务应 completed，实际 ${fin.meta.dbStatus}`);
    // progress 落库存在并发写窗口（两目标并发收尾）——给 6s 沉淀窗口，判定「最终持久值」而非瞬时读
    const settled = await pollUntil('progress_json 沉淀（或确认终态后仍不一致）', 6000, async () => {
      const d = await getTask(ctx, taskId);
      if (d.meta.progress?.done === 2 && d.meta.progress?.running === 0) return d;
      return null;
    }, { intervalMs: 500 }).catch(() => null);
    const finalView = settled || await getTask(ctx, taskId);
    evidence('T7-02', `终态沉淀后：progress=${JSON.stringify(finalView.meta.progress)} targets=[${finalView.targets.map(g => `${g.seq}:${g.status}`).join(',')}]`);
    assert(finalView.meta.progress?.total === 2 && finalView.meta.progress?.done === 2 && finalView.meta.progress?.running === 0,
      `任务终态后 progress_json 应与目标一致（done=2 running=0），实际持久值 ${JSON.stringify(finalView.meta.progress)}（goals 全 done=${finalView.targets.every(g => g.status === 'done')}）`);
    // 目标级完整性字段
    for (const g of fin.targets) {
      evidence('T7-02', `目标 ${g.seq} ${g.target} status=${g.status} attempt=${g.attempt} channel=${g.channel} integrity.passed=${g.integrity?.passed} finishedAt=${g.finishedAt}`);
      assert(g.status === 'done' && g.attempt === 1, `目标应 done 且 attempt=1，实际 ${g.status}/${g.attempt}`);
      assert(g.channel, `目标 channel 应回填，实际 ${g.channel}`);
      const ig = g.integrity;
      assert(ig && ig.passed === true, `目标 integrity 应通过，实际 ${JSON.stringify(ig)?.slice(0, 200)}`);
      const types = (ig.checks || []).map(c => c.type).sort().join(',');
      evidence('T7-02', `目标 ${g.seq} integrity.checks=[${types}] reasons=${JSON.stringify(ig.reasons)}`);
      assert(types === 'content_truncation,pagination,record_count,required_fields,time_range',
        `integrity.checks 应含五类校验，实际 [${types}]`);
      assert(g.finishedAt, `目标 finishedAt（manifest.fetchedAt）应存在，实际 ${g.finishedAt}`);
    }
    // summary 汇总 = 各目标 manifest 之和
    const sumFiles = fin.targets.reduce((a, g) => a + (g.result?.files || 0), 0);
    assert(fin.meta.summary?.files === sumFiles, `summary.files(${fin.meta.summary?.files}) 应等于各目标 files 之和(${sumFiles})`);
    // DB 持久实据：目标产物目录真实落盘（读沙箱 fs）+ 任务镜像 _task.json 存在性探测（不作为失败断言，口径如实记录）
    const { readFile, stat } = await import('node:fs/promises');
    for (const g of fin.targets) {
      const files = await dirListing(g.outputDir);
      const md = files.filter(f => f.toLowerCase().endsWith('.md'));
      evidence('T7-02', `目标 ${g.seq} 产物目录 ${files.length} 个文件（.md ${md.length} 个）：${md.slice(0, 4).join(',')}…`);
      assert(md.length > 0, `目标 ${g.seq} 产物目录应含章节 .md，实际 ${JSON.stringify(files.slice(0, 10))}`);
      const manifest = JSON.parse(await readFile((await import('node:path')).join(g.outputDir, '_manifest.json'), 'utf8'));
      evidence('T7-02', `目标 ${g.seq} _manifest.json：channel=${manifest.channel} chapters=${manifest.chapters} files=${manifest.files} fetchedAt=${manifest.fetchedAt}`);
      assert(manifest.channel === g.channel && manifest.fetchedAt === g.finishedAt, `目标 ${g.seq} 落盘 manifest 与 DB result 应一致`);
    }
    let mirrorNote = '_task.json 不存在（任务级镜像未落盘）';
    try {
      const mirror = JSON.parse(await readFile((await import('node:path')).join(fin.meta.outputDir, '_task.json'), 'utf8'));
      mirrorNote = `_task.json 存在：dbStatus=${mirror.dbStatus} status=${mirror.status}`;
    } catch { /* 不存在 */ }
    evidence('T7-02', `任务镜像探测（outputDir=${fin.meta.outputDir}）：${mirrorNote}`);
    // 旧路由 /api/jobs 亦可见
    const jobs = await ctx.sb.api.get('/api/jobs', { token: ctx.token });
    assert((jobs.json?.jobs || []).some(j => j.id === taskId && j.status === 'done'), '旧 /api/jobs 应含该任务且 status=done');
    const evs = await eventsOf(ctx, taskId);
    evidence('T7-02', `task_events 共 ${evs.length} 条，首条=${evs[0]?.msg?.slice(0, 60)}`);
    assert(evs.length > 0, 'task_events 应非空');
    return `taskId=${taskId}，2 目标 done，integrity 五类全过，summary.files=${fin.meta.summary?.files}`;
  });

  await teardown(ctx);
}, { watchdogMs: 6 * 60 * 1000 });
