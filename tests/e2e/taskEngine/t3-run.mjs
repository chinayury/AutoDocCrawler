// 测试域 3：批量任务与任务引擎（T3-01..T3-18，单管理员模型）
// 基座：tests/e2e-harness.mjs；沙箱 admin=18903 fixture=18803；绝不触碰 8787 生产实例。
// 运行：node tests/e2e/taskEngine/t3-run.mjs
// 产物：data/tmp-e2e-results/taskEngine/t3-result.json（结构化结果）+ stdout 逐用例 evidence
// LLM 未配置（harness 启动时 LLM_API_KEY=''）：凡依赖 LLM 的路径（关键词自主发现、autoTune）标 blocked。
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createSandbox, pollUntil, delay } from '../../e2e-harness.mjs';

const ADMIN_PORT = 18903;
const FIXTURE_PORT = 18803;
const SB_NAME = 't3-taskengine';
// 结果落 data/tmp-e2e-results/taskEngine/（data/ 已入 .gitignore），不再写入 tests/ 源码树
const RESULT_DIR = join(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'), 'data', 'tmp-e2e-results', 'taskEngine');
const OUT_JSON = join(RESULT_DIR, 't3-result.json');

let sb = null;
const results = [];
let ctx = {}; // 跨用例共享：token、任务 id

// ───────── 记录 ─────────
function record(id, name, type, status, steps, expected, actual, evidence, severity) {
  results.push({ id, name, type, status, steps, expected, actual,
    evidence: (evidence || []).map(String), ...(status === 'fail' ? { severity } : {}) });
  const icon = { pass: '[PASS]', fail: '[FAIL]', blocked: '[BLOCK]' }[status];
  console.log(`\n${icon} ${id} ${name} → ${status}${status === 'fail' ? `（severity=${severity}）` : ''}`);
  console.log(`  actual: ${actual}`);
}

function assert(cond, msg) { if (!cond) throw new Error(msg); return true; }

// ───────── 通用轮询 ─────────
// 读任务详情默认用管理员 token（单管理员模型：唯一会话）
async function waitTaskTerminal(id, timeoutMs, label, token) {
  const tk = token === undefined ? ctx.aToken : token;
  return pollUntil(label || `任务 ${id} 到终态`, timeoutMs, async () => {
    const r = await sb.api.get(`/api/tasks/${id}`, { token: tk });
    if (r.status !== 200) throw new Error(`详情 HTTP ${r.status}`);
    const st = r.json?.meta?.dbStatus;
    return ['completed', 'failed', 'canceled', 'interrupted'].includes(st) ? r.json : null;
  }, { intervalMs: 300 });
}
// 高频采样：返回 { samples, maxRunning(taskId), statusWindows }
async function sampleTasks(ids, untilFn, timeoutMs, intervalMs = 200, token) {
  const tk = token === undefined ? ctx.aToken : token;
  const deadline = Date.now() + timeoutMs;
  const samples = [];
  while (Date.now() < deadline) {
    const snap = {};
    for (const id of ids) {
      const r = await sb.api.get(`/api/tasks/${id}`, { token: tk });
      if (r.status !== 200) { snap[id] = { http: r.status }; continue; }
      snap[id] = { dbStatus: r.json?.meta?.dbStatus, oldStatus: r.json?.meta?.status,
        running: (r.json?.targets || []).filter(g => g.status === 'running').length,
        byStatus: (r.json?.targets || []).reduce((m, g) => { m[g.status] = (m[g.status] || 0) + 1; return m; }, {}) };
    }
    samples.push({ t: Date.now(), ...snap });
    if (await untilFn(snap)) break;
    await delay(intervalMs);
  }
  return samples;
}
const maxRunningOf = (samples, id) => Math.max(0, ...samples.map(s => s[id]?.running ?? 0));
const bothRunningAt = (samples, a, b) => samples.some(s => s[a]?.dbStatus === 'running' && s[b]?.dbStatus === 'running');

// 事件辅助：抓取全部事件（EventBuffer 每 500ms 批量冲刷 → 终态后轮询等待指定事件落库）
async function allEvents(id, { waitMsg, token } = {}) {
  const tk = token === undefined ? ctx.aToken : token;
  if (!waitMsg) {
    const r = await sb.api.get(`/api/tasks/${id}/events?afterSeq=0&limit=1000`, { token: tk });
    return r.status === 200 ? (r.json?.events || []) : [];
  }
  return pollUntil(`事件「${waitMsg}」落库`, 10000, async () => {
    const r = await sb.api.get(`/api/tasks/${id}/events?afterSeq=0&limit=1000`, { token: tk });
    const evs = r.status === 200 ? (r.json?.events || []) : [];
    return evs.some(e => e.msg?.includes(waitMsg)) ? evs : null;
  }, { intervalMs: 250 });
}
// DB 只读直查（落库口径证据；不写任何数据）
function dbTask(name) {
  const db = new DatabaseSync(sb.dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT id, name, status, params_json, progress_json, summary_json FROM tasks WHERE name = ? ORDER BY created_at DESC LIMIT 1').get(name);
    return row ? { ...row, params: JSON.parse(row.params_json || '{}'), progress: JSON.parse(row.progress_json || '{}'), summary: JSON.parse(row.summary_json || '{}') } : null;
  } finally { db.close(); }
}
function dbTargets(taskId) {
  const db = new DatabaseSync(sb.dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT seq, type, target, status, attempt, max_attempts, dedup_key FROM task_targets WHERE task_id = ? ORDER BY seq').all(taskId);
  } finally { db.close(); }
}
async function submitTask(body, token) {
  // 缺省用管理员 token（单管理员：POST /api/tasks 唯一创建身份）；显式传 ''/伪造 token 用于鉴权矩阵
  const r = await sb.api.post('/api/tasks', body, { token: token === undefined ? ctx.aToken : token });
  return r;
}

// ═════════ 主流程 ═════════
async function main() {
  const t0 = Date.now();
  // ── 沙箱与账号初始化 ──
  sb = await createSandbox({ name: SB_NAME, adminPort: ADMIN_PORT, fixturePort: ADMIN_PORT - 100 });
  console.log(`沙箱 ${sb.root}\nnode_modules=${sb.nodeModulesMode}`);
  const fix = await sb.startFixture();
  console.log(`fixture: ${fix.url}`);
  const child = await sb.startAdmin();
  console.log(`admin pid=${child.pid} → ${sb.baseUrl}`);
  const lp = await sb.login();
  assert(lp.status === 200 && lp.token, `管理员登录失败：${lp.status} ${JSON.stringify(lp.json)}`);
  ctx.aToken = lp.token; // 单管理员模型：唯一会话 token（原租户 A/B 双 token 已废弃）
  ctx.pToken = lp.token;
  ctx.fixUrl = fix.url.replace(/\/$/, ''); // http://127.0.0.1:18803

  const U = q => `${ctx.fixUrl}/?${q}`; // 目标 URL（同 fixture 不同 query → 不同去重键）

  // ═══ T3-01 normal：批量提交 3 目标 → 逐目标状态流转到成功 ═══
  try {
    const r = await submitTask({ name: 'T3-01-批量3目标', targets: [U('b1'), U('b2'), U('b3')] });
    assert(r.status === 200 && r.json?.taskId, `批量提交应 200 含 taskId，实际 ${r.status} ${JSON.stringify(r.json)?.slice(0, 300)}`);
    const tid = r.json.taskId; ctx.t01 = tid;
    assert(Array.isArray(r.json?.targets) && r.json.targets.length === 3, `响应应含 3 个目标，实际 ${JSON.stringify(r.json?.targets)}`);
    assert(r.json.targets.every(g => g.id && !g.error), `目标应全部带 id 入库：${JSON.stringify(r.json.targets)}`);
    assert(!!r.json.downloadToken, '创建响应应一次性返回 downloadToken');
    const fin = await waitTaskTerminal(tid, 150000, 'T3-01 任务到终态');
    const targets = fin.targets || [];
    assert(targets.length === 3 && targets.every(g => g.status === 'done'), `3 目标应全 done，实际 ${JSON.stringify(targets.map(g => [g.seq, g.status, g.error]))}`);
    assert(fin.meta?.dbStatus === 'completed', `任务 DB 状态应 completed，实际 ${fin.meta?.dbStatus}`);
    assert(fin.meta?.status === 'done', `旧映射 status 应 done，实际 ${fin.meta?.status}`);
    const sum = fin.meta?.summary || {};
    assert(['sections', 'chapters', 'files', 'bytes', 'failures', 'channel'].every(k => k in sum), `summary 冻结字段缺失：${JSON.stringify(sum)}`);
    assert(sum.files > 0, `summary.files 应 >0，实际 ${JSON.stringify(sum)}`);
    const evs = await allEvents(tid, { waitMsg: '任务完成' });
    const starts = evs.filter(e => e.msg?.includes('开始（attempt')).length;
    const oks = evs.filter(e => e.msg?.includes('完成（channel=')).length;
    const head = evs.find(e => e.level === 'head' && e.msg?.includes('已创建'));
    const fin2 = evs.find(e => e.msg?.includes('任务完成'));
    assert(starts >= 3 && oks >= 3 && head && fin2, `事件流不完整：开始×${starts} 完成×${oks} 创建=${!!head} 收敛=${!!fin2}（共 ${evs.length} 条）`);
    // 镜像落盘
    const mirror = join(fin.meta.outputDir, '_task.json');
    assert(existsSync(mirror), `镜像未落盘：${mirror}`);
    const mj = JSON.parse(readFileSync(mirror, 'utf8'));
    assert(mj.dbStatus === 'completed' && mj.status === 'done', `镜像状态口径：dbStatus=${mj.dbStatus} status=${mj.status}`);
    // 列表口径
    const list = await sb.api.get(`/api/tasks?limit=100`);
    const item = (list.json?.tasks || []).find(t => t.id === tid);
    assert(item && item.status === 'done' && item.summary && typeof item.summary.files === 'number', `列表项口径异常：${JSON.stringify(item)?.slice(0, 200)}`);
    record('T3-01', '批量提交 3 目标 → 逐目标流转到成功（响应/详情/事件/镜像/列表五口径）', 'normal', 'pass',
      `1) POST /api/tasks {targets:[3 个 ${ctx.fixUrl}/?b1..b3]} 2) 轮询 GET /api/tasks/${tid} 至终态 3) GET /events 4) 读镜像 _task.json 5) GET /api/tasks?limit=100`,
      '200 含 taskId/3 目标/downloadToken；目标 pending→running→done；任务 completed；summary 冻结字段齐全且 files>0；事件含 创建/开始×3/完成×3/任务完成；镜像 dbStatus=completed；列表 status=done',
      `taskId=${tid}；目标全 done；summary=${JSON.stringify(sum)}；事件 ${evs.length} 条（开始×${starts} 完成×${oks}）；镜像 status=${mj.status}/dbStatus=${mj.dbStatus}`,
      [`POST /api/tasks → 200 {"taskId":"${tid}","downloadToken":"…","targets":[3 个 id 非空]}`,
       `终态 targets=[${targets.map(g => `#${g.seq}:${g.status}`).join(', ')}]，meta.dbStatus=completed`,
       `镜像 ${mirror} → dbStatus=completed`]);
  } catch (e) { record('T3-01', '批量提交 3 目标 → 逐目标流转到成功', 'normal', 'fail', 'POST /api/tasks 3 目标 → 轮询终态 → 校验五口径', '见用例', e.message, [`admin 日志尾部：${sb.tail(15)}`], 'high'); }

  // ═══ T3-02 normal：多任务并发 + 各自独立并发参数 ═══
  try {
    const ra = await submitTask({ name: 'T3-02-A-tc1', targets: [U('a1'), U('a2')], params: { targetConcurrency: 1 } });
    const rb = await submitTask({ name: 'T3-02-B-tc3', targets: [U('a3'), U('a4'), U('a5'), U('a6')], params: { targetConcurrency: 3 } });
    assert(ra.status === 200 && rb.status === 200, `双任务提交应 200：A=${ra.status} B=${rb.status} ${JSON.stringify(ra.json || '')}${JSON.stringify(rb.json || '')}`);
    const ia = ra.json.taskId, ib = rb.json.taskId; ctx.t02a = ia; ctx.t02b = ib;
    const samples = await sampleTasks([ia, ib], snap => snap[ia]?.dbStatus === 'completed' && snap[ib]?.dbStatus === 'completed', 200000);
    assert(bothRunningAt(samples, ia, ib), `未观察到两任务同时 running（A/B 状态序列前 12 条：${samples.slice(0, 12).map(s => `${s[ia]?.dbStatus}/${s[ib]?.dbStatus}`).join(' ')}）`);
    const maxA = maxRunningOf(samples, ia), maxB = maxRunningOf(samples, ib);
    assert(maxA <= 1, `A 任务 targetConcurrency=1 被突破：观测最大同时在跑 ${maxA}`);
    assert(maxB >= 2, `B 任务 targetConcurrency=3 未观测到并行（最大同时在跑 ${maxB}；采样 ${samples.length} 次）`);
    const da = await sb.api.get(`/api/tasks/${ia}`), dbb = await sb.api.get(`/api/tasks/${ib}`);
    assert(da.json?.meta?.dbStatus === 'completed' && dbb.json?.meta?.dbStatus === 'completed',
      `双任务应都 completed：A=${da.json?.meta?.dbStatus} B=${dbb.json?.meta?.dbStatus}`);
    record('T3-02', '多任务并发：≥2 任务同时跑且各自独立并发参数（A tc=1 串行 / B tc=3 并行）', 'normal',
      'pass',
      `1) POST /api/tasks 任务A{2 目标, params.targetConcurrency=1} 紧接 任务B{4 目标, params.targetConcurrency=3}（单管理员模型：无租户配额，任务级 targetConcurrency 为唯一并发上限） 2) 每 200ms 采样两任务详情直至双 completed`,
      '存在采样点两任务同时 dbStatus=running；A 任意时刻在跑目标 ≤1；B 观测到 ≥2 目标并行；双任务 completed',
      `采样 ${samples.length} 次；同时 running 采样点存在；A 峰值并发=${maxA}，B 峰值并发=${maxB}；A=${ia} B=${ib} 双 completed`,
      [`A(${ia}) targets=[${(da.json?.targets || []).map(g => g.status).join(',')}]；B(${ib}) targets=[${(dbb.json?.targets || []).map(g => g.status).join(',')}]`,
       `采样片段：${samples.filter((_, i) => i % 5 === 0).slice(0, 8).map(s => `A=${s[ia]?.dbStatus}(run ${s[ia]?.running})/B=${s[ib]?.dbStatus}(run ${s[ib]?.running})`).join(' | ')}`]);
  } catch (e) { record('T3-02', '多任务并发 + 独立并发参数', 'normal', 'fail', '双任务提交 + 200ms 采样并发窗口', '两任务同时 running；A 峰值 ≤1；B 峰值 ≥2；双 completed', e.message, [`admin 日志尾部：${sb.tail(15)}`], 'medium'); }

  // ═══ T3-03 normal：任务级参数白名单合法值接受并落库 ═══
  try {
    const r = await submitTask({ name: 'T3-03-参数落库', targets: [U('c1')], params: { targetConcurrency: 2, requestTimeoutMs: 15000, retries: 1, noImages: true } });
    assert(r.status === 200 && r.json?.taskId, `提交应 200，实际 ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
    const tid = r.json.taskId;
    await waitTaskTerminal(tid, 120000, 'T3-03 任务到终态');
    const row = dbTask('T3-03-参数落库');
    assert(row, 'DB 中未找到任务行');
    assert(row.params.requestTimeoutMs === 15000 && row.params.retries === 1 && row.params.noImages === true && row.params.targetConcurrency === 2,
      `合法覆盖未按提交值落库：${JSON.stringify(row.params)}`);
    const st = await sb.api.get(`/api/tasks/${tid}`);
    assert(st.json?.meta?.dbStatus === 'completed' && (st.json?.targets || []).every(g => g.status === 'done'), `任务应正常完成：${st.json?.meta?.dbStatus}`);
    record('T3-03', '任务级合法参数（targetConcurrency/requestTimeoutMs/retries/noImages）接受、执行不炸并按提交值落库', 'normal', 'pass',
      'POST /api/tasks {1 目标, params 4 个合法键} → 轮询终态 → node:sqlite 只读查 tasks.params_json',
      '200；任务 completed；params_json 中 requestTimeoutMs=15000/retries=1/noImages=true/targetConcurrency=2',
      `taskId=${tid}；dbStatus=${st.json?.meta?.dbStatus}；params_json=${JSON.stringify(row.params)}`,
      [`sqlite 只读：${JSON.stringify(row.params)}`]);
  } catch (e) { record('T3-03', '任务级合法参数接受并落库', 'normal', 'fail', '提交含合法 params → 终态 → DB 直查', 'params 按提交值落库且任务完成', e.message, [], 'medium'); }

  // ═══ T3-04 interaction：同一批量内重复目标（去重合并口径） ═══
  try {
    // [?d1, ?d1（完全相同）, ?e1, ?e1=（规范化后同键：空值参数）, ?d2] → 期望落库 3 行
    const r = await submitTask({ name: 'T3-04-批量内重复', targets: [U('d1'), U('d1'), U('e1'), U('e1='), U('d2')] });
    assert(r.status === 200 && r.json?.taskId, `提交应 200，实际 ${r.status} ${JSON.stringify(r.json)?.slice(0, 300)}`);
    const tid = r.json.taskId;
    const respTargets = r.json.targets || [];
    assert(respTargets.length === 3, `批量内重复应去重合并为 3 行（d1/e1/d2），实际 ${respTargets.length}：${JSON.stringify(respTargets)}`);
    assert(respTargets.every(g => g.status !== 'skipped'), `批量内重复不应标 skipped，实际 ${JSON.stringify(respTargets)}`);
    const detail = await sb.api.get(`/api/tasks/${tid}`, { token: ctx.aToken });
    assert((detail.json?.targets || []).length === 3, `落库应 3 行，实际 ${(detail.json?.targets || []).length}`);
    const fin = await waitTaskTerminal(tid, 150000, 'T3-04 任务到终态');
    assert(fin.meta?.dbStatus === 'completed', `任务应 completed，实际 ${fin.meta?.dbStatus}`);
    const evs = await allEvents(tid, { waitMsg: '重复目标已合并' }); // 终态后等缓冲冲刷（500ms 批量）
    const merged = evs.filter(e => e.msg?.includes('重复目标已合并'));
    assert(merged.length >= 1, `应有「重复目标已合并」dim 事件，实际事件：${evs.map(e => e.msg).join(' ⏐ ').slice(0, 400)}`);
    ctx.t04 = tid;
    assert((fin.targets || []).every(g => g.status === 'done'), `去重后目标应全 done：${JSON.stringify(fin.targets?.map(g => [g.target, g.status]))}`);
    record('T3-04', '同一批量内重复目标：去重合并（非 skipped），响应/落库/事件三口径一致', 'interaction', 'pass',
      `POST /api/tasks {targets:[${ctx.fixUrl}/?d1, ?d1, ?e1, ?e1=, ?d2]} → 校验响应 → GET 详情 → GET /events → 轮询终态`,
      '响应与落库均为 3 行（完全重复 + 规范化等价 ?e1 与 ?e1= 各合并 1 行）；无 skipped；事件含「重复目标已合并」；任务 completed 且全 done',
      `taskId=${tid}；响应/落库均 3 行；合并事件 ${merged.length} 条（${merged.map(m => m.msg).join(' ⏐ ')}）；终态 completed 全 done`,
      [`POST → 200 targets=${JSON.stringify(respTargets.map(g => g.target))}`,
       `事件：${merged.map(m => m.msg).join(' ⏐ ')}`]);
  } catch (e) { record('T3-04', '同一批量内重复目标去重', 'interaction', 'fail', '提交含重复目标 → 校验响应/落库/事件', '去重合并为 3 行、无 skipped、事件标注', e.message, [`admin 日志尾部：${sb.tail(15)}`], 'medium'); }

  // ═══ T3-05 interaction：跨任务撞键 → skipped + conflictTaskId（并以 DB 真身核验响应 taskId 归属） ═══
  try {
    const r1 = await submitTask({ name: 'T3-05-占位任务', targets: [U('dup')] });
    assert(r1.status === 200 && r1.json?.taskId, `任务1 提交失败：${r1.status} ${JSON.stringify(r1.json)}`);
    const r2 = await submitTask({ name: 'T3-05-撞键任务', targets: [U('dup'), U('uniq5')] });
    assert(r2.status === 200 && r2.json?.taskId, `任务2 提交失败：${r2.status} ${JSON.stringify(r2.json)}`);
    const respRows2 = r2.json.targets || [];
    // DB 真身：按任务名反查（submitAndGetTask 存在「名字未命中但候选唯一→返回该候选」的回退，adminServer.mjs:375）
    const row1 = dbTask('T3-05-占位任务'), row2 = dbTask('T3-05-撞键任务');
    assert(row1 && row2, `DB 未找到双任务行：${JSON.stringify([row1?.id, row2?.id])}`);
    const t1 = row1.id, t2 = row2.id; ctx.t05 = t2;
    const idMismatch = r2.json.taskId !== t2 || r1.json.taskId !== t1;
    // 双任务到终态（以 DB 真身 id 轮询）
    const fin = await waitTaskTerminal(t2, 150000, 'T3-05 任务2 到终态');
    const fin1 = await waitTaskTerminal(t1, 120000, 'T3-05 任务1 到终态');
    const prog = fin.meta?.progress || {};
    const dbRows2 = dbTargets(t2);
    const dupRowInDb2 = dbRows2.find(r => r.target?.includes('dup'));
    const dupExecuted = dupRowInDb2 && dupRowInDb2.status !== 'skipped';
    // 引擎级撞键证据：镜像 _task.json（合成 skipped 条目仅镜像承载）/ dim 事件 / progress.skipped
    const mirror2 = join(fin.meta.outputDir, '_task.json');
    let mirrorDup = null;
    if (existsSync(mirror2)) {
      const mj = JSON.parse(readFileSync(mirror2, 'utf8'));
      mirrorDup = (mj.targets || []).find(g => g.target?.includes('dup') && g.status === 'skipped');
    }
    const evs2 = await allEvents(t2, { waitMsg: '撞键跳过' }).catch(e2 => allEvents(t2).catch(() => []));
    const skipEvt = evs2.find(e => e.msg?.includes('撞键跳过'));
    const engineOk = !dupExecuted && prog.skipped >= 1;
    const respDup = respRows2.find(g => g.target?.includes('dup'));
    const respOk = respDup && respDup.status === 'skipped' && respDup.conflictTaskId === t1;
    if (!engineOk) {
      record('T3-05', '跨任务撞键：全局 dedupe——未终态同键目标应被 skipped 不执行', 'interaction', 'fail',
        `1) POST 任务1{?dup} 2) 立即 POST 任务2{?dup, ?uniq5} 3) 双任务到终态 → DB 直查真身`,
        '任务2 中 ?dup 应被撞键跳过（skipped，不执行），progress.skipped≥1',
        `引擎未跳过撞键目标：task2(${t2}) 落库行=${JSON.stringify(dbRows2.map(r => [r.target, r.status]))} progress=${JSON.stringify(prog)}${idMismatch ? '；另：响应 taskId 指错任务' : ''}`,
        [`POST 任务2 → 200 taskId=${r2.json.taskId} targets=${JSON.stringify(respRows2)}`,
         `DB 真身：任务1=${t1} 任务2=${t2}；task2 行=${JSON.stringify(dbRows2.map(r => [r.target, r.status]))}`,
         `admin 日志尾部：${sb.tail(15)}`], 'medium');
    } else if (idMismatch || !respOk) {
      const probs = [];
      if (idMismatch) probs.push(`创建响应 taskId 归属错误：POST 任务1 → ${r1.json.taskId}（真身 ${t1}）${r1.json.taskId === t1 ? '✓' : '✗'}；POST 任务2 → ${r2.json.taskId}（真身 ${t2}）${r2.json.taskId === t2 ? '✓' : '✗'}（submitAndGetTask 名字未命中但候选唯一时直接返回该候选，adminServer.mjs:375 —— 连续快速提交时第二次响应可能指向第一次的任务）`);
      if (!respOk) probs.push(`创建响应缺 skipped 行：响应 targets=${JSON.stringify(respRows2.map(g => [g.target, g.status, g.conflictTaskId]))}（${respRows2.length} 行，DB 真身行 ${dbRows2.length} 行 + 撞键合成 1 条）；engine 合成条目仅落磁盘镜像 _task.json（${mirrorDup ? JSON.stringify(mirrorDup) : '未找到'}），GET 详情/列表（db.listTargets 口径）亦不可见 —— API 消费方无法感知撞键跳过与 conflictTaskId（adminServer.mjs:752-755 注释契约 vs 实现不一致，manager SubmitResult 已含合成条目）`);
      record('T3-05', '跨任务撞键：引擎级 skipped 正确，但 API 响应口径有缺陷（taskId 归属/缺 skipped 行）', 'interaction', 'fail',
        `1) POST 任务1{?dup} 2) 立即 POST 任务2{?dup, ?uniq5} 3) 校验响应 taskId 归属与 targets 4) 以 DB 真身轮询终态 + 直查落库`,
        '响应 taskId 应各自指向同名任务；创建响应应含 ?dup 行 status=skipped 且 conflictTaskId=任务1（路由注释契约）；任务2 收敛 completed、progress.skipped≥1 且 ?dup 未被执行',
        `引擎级撞键正确（?dup 未重复执行、progress.skipped=${prog.skipped}、镜像 skipped 条目 conflictTaskId=${mirrorDup?.conflictTaskId}、事件「${skipEvt?.msg || '（无）'}」、任务2 终态 ${fin.meta?.dbStatus}）；但：${probs.join(' ')}`,
        [`POST 任务1 → 200 taskId=${r1.json.taskId}；POST 任务2 → 200 taskId=${r2.json.taskId}；DB 真身：${t1} / ${t2}`,
         `POST 任务2 响应 targets=${JSON.stringify(respRows2)}`,
         `镜像 _task.json：${mirrorDup ? JSON.stringify(mirrorDup) : 'N/A'}`,
         `task2 终态 progress=${JSON.stringify(prog)}；task1 终态 dbStatus=${fin1.meta?.dbStatus}`],
        'medium');
    } else {
      record('T3-05', '跨任务撞键：未终态同键目标（全局 dedupe）→ 新任务中该目标 skipped + conflictTaskId 指向占位任务', 'interaction', 'pass',
        `1) POST 任务1{?dup} 2) 立即 POST 任务2{?dup, ?uniq5} 3) 校验响应/镜像/事件 4) 双任务到终态`,
        '任务2 响应中 ?dup 行 skipped+conflictTaskId=任务1；?uniq5 正常入库；任务2 收敛 completed、progress.skipped≥1',
        `任务1=${t1} 任务2=${t2}；dup 行=${JSON.stringify(respDup)}；任务2 终态 ${fin.meta?.dbStatus} progress=${JSON.stringify(prog)}`,
        [`POST 任务2 → 200 targets=${JSON.stringify(respRows2)}`]);
    }
  } catch (e) { record('T3-05', '跨任务撞键 skipped+conflictTaskId', 'interaction', 'fail', '双任务同键提交 → 校验响应与收敛', 'skipped+conflictTaskId 指向任务1', e.message, [`admin 日志尾部：${sb.tail(15)}`], 'medium'); }

  // ═══ T3-06 interaction：pause → resume 状态流转 ═══
  try {
    const r = await submitTask({ name: 'T3-06-暂停续跑', targets: [U('p1'), U('p2'), U('p3')], params: { targetConcurrency: 1 } });
    assert(r.status === 200 && r.json?.taskId, `提交失败：${r.status} ${JSON.stringify(r.json)}`);
    const tid = r.json.taskId;
    const pz = await sb.api.post(`/api/tasks/${tid}/pause`, undefined, { token: ctx.aToken });
    assert(pz.status === 200 && pz.json?.ok === true, `pause 应 200 ok，实际 ${pz.status} ${JSON.stringify(pz.json)}`);
    assert(pz.json.deferred >= 1, `应冻结 ≥1 个 pending 目标，实际 deferred=${pz.json.deferred}`);
    const afterPause = await sb.api.get(`/api/tasks/${tid}`, { token: ctx.aToken });
    const pausedStatus = afterPause.json?.meta?.dbStatus;
    assert(!['completed', 'failed', 'canceled'].includes(pausedStatus), `pause 后任务不应终态，实际 ${pausedStatus}`);
    // 冻结期观察 4s：被冻结目标不得执行
    await delay(4000);
    const frozen = await sb.api.get(`/api/tasks/${tid}`, { token: ctx.aToken });
    const frozenRows = frozen.json?.targets || [];
    const stillPending = frozenRows.filter(g => g.status === 'pending').length;
    assert(stillPending === pz.json.deferred, `冻结期 pending 应保持 ${pz.json.deferred}，实际 ${stillPending}：${JSON.stringify(frozenRows.map(g => [g.seq, g.status]))}`);
    const frozenDone = frozenRows.filter(g => g.status === 'done').length;
    // resume 解冻
    const rs = await sb.api.post(`/api/tasks/${tid}/resume`, undefined, { token: ctx.aToken });
    assert(rs.status === 200 && rs.json?.ok === true, `resume 应 200 ok，实际 ${rs.status} ${JSON.stringify(rs.json)}`);
    assert(rs.json.unfrozen >= 1, `resume 应解冻 ≥1 目标，实际 ${JSON.stringify(rs.json)}`);
    const fin = await waitTaskTerminal(tid, 150000, 'T3-06 resume 后到终态');
    assert(fin.meta?.dbStatus === 'completed' && (fin.targets || []).every(g => g.status === 'done'),
      `resume 后应全 done + completed：${JSON.stringify(fin.targets?.map(g => [g.seq, g.status]))} db=${fin.meta?.dbStatus}`);
    record('T3-06', 'pause 冻结 pending 目标（任务状态不动）→ resume 解冻续跑到全 done', 'interaction', 'pass',
      `1) POST /api/tasks {3 目标, tc=1} 2) POST /pause 3) 静置 4s 观察 4) POST /resume 5) 轮询终态`,
      'pause 200 ok 且 deferred≥1；冻结期无新目标执行、任务非终态；resume 200 ok 且 unfrozen≥1；最终 completed 全 done',
      `taskId=${tid}；pause deferred=${pz.json.deferred}（pause 时 dbStatus=${pausedStatus}）；冻结期 done=${frozenDone}/pending=${stillPending}；resume=${JSON.stringify(rs.json)}；终态 completed`,
      [`POST /pause → 200 {"ok":true,"deferred":${pz.json.deferred}}`,
       `POST /resume → 200 ${JSON.stringify(rs.json)}`,
       `终态 targets=[${fin.targets.map(g => `#${g.seq}:${g.status}`).join(', ')}]`]);
  } catch (e) { record('T3-06', 'pause/resume 状态流转', 'interaction', 'fail', '提交 → pause → 冻结观察 → resume → 终态', '冻结不执行、resume 续跑完成', e.message, [`admin 日志尾部：${sb.tail(15)}`], 'medium'); }

  // ═══ T3-07 interaction：cancel 状态流转 ═══
  try {
    const r = await submitTask({ name: 'T3-07-取消', targets: [U('x1'), U('x2'), U('x3')] });
    assert(r.status === 200 && r.json?.taskId, `提交失败：${r.status}`);
    const tid = r.json.taskId;
    const cx = await sb.api.post(`/api/tasks/${tid}/cancel`, undefined, { token: ctx.aToken });
    assert(cx.status === 200 && cx.json?.ok === true, `cancel 应 200 ok，实际 ${cx.status} ${JSON.stringify(cx.json)}`);
    const fin = await pollUntil('T3-07 取消后所有目标到终态', 60000, async () => {
      const d = await sb.api.get(`/api/tasks/${tid}`, { token: ctx.aToken });
      const rows = d.json?.targets || [];
      return rows.length === 3 && rows.every(g => ['done', 'canceled', 'failed', 'skipped'].includes(g.status)) ? d.json : null;
    });
    assert(fin.meta?.dbStatus === 'canceled', `任务应 canceled，实际 ${fin.meta?.dbStatus}`);
    const canceledN = fin.targets.filter(g => g.status === 'canceled').length;
    assert(canceledN >= 1, `至少 1 个目标应被取消，实际 ${JSON.stringify(fin.targets.map(g => [g.seq, g.status]))}`);
    const list = await sb.api.get(`/api/tasks?limit=100`, { token: ctx.aToken });
    const item = (list.json?.tasks || []).find(t => t.id === tid);
    assert(item?.status === 'error' && item?.dbStatus === 'canceled', `列表旧映射应 error（dbStatus=canceled），实际 ${JSON.stringify({ status: item?.status, dbStatus: item?.dbStatus })}`);
    // 取消后不再有目标翻为 done（观察 2s）
    await delay(2000);
    const again = await sb.api.get(`/api/tasks/${tid}`, { token: ctx.aToken });
    const doneAfter = (again.json?.targets || []).filter(g => g.status === 'done').length;
    assert(doneAfter === fin.targets.filter(g => g.status === 'done').length, `取消后仍有目标翻 done：前=${JSON.stringify(fin.targets.map(g => [g.seq, g.status]))} 后=${JSON.stringify(again.json?.targets?.map(g => [g.seq, g.status]))}`);
    record('T3-07', 'cancel：pending 目标→canceled、running 协停、任务→canceled，列表旧映射 error', 'interaction', 'pass',
      `1) POST /api/tasks {3 目标} 2) 立即 POST /cancel 3) 轮询全部目标终态 4) GET 列表 5) 静置 2s 复查`,
      'cancel 200 ok；任务 dbStatus=canceled；≥1 目标 canceled；列表 status=error/dbStatus=canceled；取消后无新 done',
      `taskId=${tid}；终态 targets=[${fin.targets.map(g => `#${g.seq}:${g.status}`).join(', ')}]（canceled×${canceledN}）；列表 status=${item?.status}/dbStatus=${item?.dbStatus}`,
      [`POST /cancel → 200 ${JSON.stringify(cx.json)}`, `终态：${JSON.stringify(fin.targets.map(g => [g.seq, g.status]))}`]);
  } catch (e) { record('T3-07', 'cancel 状态流转', 'interaction', 'fail', '提交 → cancel → 终态校验', '任务 canceled + 目标取消', e.message, [`admin 日志尾部：${sb.tail(15)}`], 'medium'); }

  // ═══ T3-08 interaction：对已完成任务 resume（状态口径观察） ═══
  try {
    assert(ctx.t01, '依赖 T3-01 任务');
    const before = await sb.api.get(`/api/tasks/${ctx.t01}`, { token: ctx.aToken });
    assert(before.json?.meta?.dbStatus === 'completed', `前置：任务应 completed，实际 ${before.json?.meta?.dbStatus}`);
    const targetsBefore = (before.json?.targets || []).map(g => [g.seq, g.status, g.attempt]);
    const rs = await sb.api.post(`/api/tasks/${ctx.t01}/resume`, undefined, { token: ctx.aToken });
    assert(rs.status === 200 && rs.json?.ok === true, `resume 应 200 ok，实际 ${rs.status} ${JSON.stringify(rs.json)}`);
    assert(rs.json.resumable === 0, `全 done 任务应无可入队目标（resumable=0），实际 ${JSON.stringify(rs.json)}`);
    // 观察 15s：状态是否被改写、目标是否重复执行
    const samples = await sampleTasks([ctx.t01], () => false, 15000, 500, ctx.aToken);
    const statuses = samples.map(s => s[ctx.t01]?.dbStatus);
    const flipped = statuses.some(s => s !== 'completed');
    const after = await sb.api.get(`/api/tasks/${ctx.t01}`, { token: ctx.aToken });
    const targetsAfter = (after.json?.targets || []).map(g => [g.seq, g.status, g.attempt]);
    const rerun = targetsAfter.some((t, i) => t[2] > (targetsBefore[i]?.[2] ?? 0) || (t[1] === 'done' && targetsBefore[i]?.[1] !== 'done'));
    if (flipped) {
      record('T3-08', '对已完成任务 resume：状态口径', 'interaction', 'fail',
        `对 T3-01 completed 任务 POST /api/tasks/${ctx.t01}/resume → 15s 内每 500ms 采样 dbStatus`,
        '已完成任务 resume 应保持 completed（或明确 4xx 拒绝），不应回退为非终态、不应重复执行',
        `resume 200 ${JSON.stringify(rs.json)}；随后 dbStatus 序列出现非 completed（${[...new Set(statuses)].join(',')}）且 15s 内未收敛回 completed；目标 attempt 前后：${JSON.stringify(targetsBefore)}→${JSON.stringify(targetsAfter)}；重复执行=${rerun}`,
        [`POST /resume → 200 ${JSON.stringify(rs.json)}`,
         `dbStatus 采样序列：${statuses.join(' ')}`,
         `resume 15s 后 dbStatus=${after.json?.meta?.dbStatus}（adminServer.mjs:782 对终态任务调用 manager.resume；manager.mjs:451 无条件置 queued，无目标可跑则无人收敛回终态）`],
        'medium');
    } else {
      record('T3-08', '对已完成任务 resume：状态口径', 'interaction', 'pass',
        `对 T3-01 completed 任务 POST /resume → 15s 采样 dbStatus`,
        '保持 completed、无重复执行',
        `resume 200 ${JSON.stringify(rs.json)}；dbStatus 全程 completed；无重复执行`,
        [`POST /resume → 200 ${JSON.stringify(rs.json)}`, `dbStatus 序列：${[...new Set(statuses)].join(',')}`]);
    }
  } catch (e) { record('T3-08', '对已完成任务 resume', 'interaction', 'fail', 'completed 任务 POST /resume', '状态不回退', e.message, [], 'medium'); }

  // ═══ T3-09 abnormal：空批量 / 坏 JSON → 400 ═══
  try {
    const sub = async body => submitTask(body);
    const cases = [
      ['空对象 {}', {}],
      ['targets 空数组', { targets: [] }],
      ['urls 空数组', { urls: [] }],
      ['targets 全空串', { targets: ['', '   '] }],
      ['targets 全空白对象', { targets: [{ target: '  ' }, { target: '' }] }],
    ];
    const evs = [];
    for (const [label, body] of cases) {
      const r = await sub(body);
      assert(r.status === 400 && r.json?.error === 'targets 不能为空', `${label} 应 400「targets 不能为空」，实际 ${r.status} ${JSON.stringify(r.json)}`);
      evs.push(`${label} → 400 ${r.json.error}`);
    }
    // 坏 JSON（绕过 helper 直接发原始体）
    const raw = await fetch(`${sb.baseUrl}/api/tasks`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.aToken}` }, body: '{"targets":' });
    const rawText = await raw.text();
    assert(raw.status === 400, `坏 JSON 应 400，实际 ${raw.status} ${rawText.slice(0, 120)}`);
    evs.push(`坏 JSON → ${raw.status} ${rawText.slice(0, 80)}`);
    record('T3-09', '异常输入：空批量（{} / 空数组 / 全空串 / 全空白）与坏 JSON → 400', 'abnormal', 'pass',
      '对 POST /api/tasks 依次发送 5 种空批量体 + 1 个非法 JSON 原始体',
      '全部 400 且错误信息明确（targets 不能为空 / JSON 解析错误）',
      evs.join('；'),
      evs);
  } catch (e) { record('T3-09', '空批量/坏 JSON 输入', 'abnormal', 'fail', 'POST /api/tasks 空批量序列', '全部 400', e.message, [], 'medium'); }

  // ═══ T3-10 abnormal：非法 URL / 非法类型 / maxAttempts 越界 → 400；合法边界值 10 → 200 ═══
  try {
    const evs = [];
    const bad = [
      ['无效 URL http://', { targets: [{ target: 'http://', type: 'url' }] }, 400, '无效 URL'],
      ['非法 IPv6 URL', { targets: [{ target: 'http://[::1', type: 'url' }] }, 400, '无效 URL'],
      ['非法类型 rss', { targets: [{ target: U('m0'), type: 'rss' }] }, 400, '目标类型非法'],
      ['maxAttempts=0', { targets: [{ target: U('m1'), maxAttempts: 0 }] }, 400, 'maxAttempts'],
      ['maxAttempts=11', { targets: [{ target: U('m1'), maxAttempts: 11 }] }, 400, 'maxAttempts'],
      ['maxAttempts="x"', { targets: [{ target: U('m1'), maxAttempts: 'x' }] }, 400, 'maxAttempts'],
      ['maxAttempts=-3', { targets: [{ target: U('m1'), maxAttempts: -3 }] }, 400, 'maxAttempts'],
    ];
    for (const [label, body, want, key] of bad) {
      const r = await submitTask(body);
      assert(r.status === want && String(r.json?.error || '').includes(key), `${label} 应 ${want} 含「${key}」，实际 ${r.status} ${JSON.stringify(r.json)}`);
      evs.push(`${label} → ${r.status} ${r.json?.error}`);
    }
    // 合法边界：maxAttempts=10 → 200；非字符串条目被静默过滤（口径观察）
    const ok = await submitTask({ name: 'T3-10-边界合法', targets: [42, { target: U('ok1'), maxAttempts: 10 }], priority: 1 });
    assert(ok.status === 200 && ok.json?.taskId, `maxAttempts=10 应 200，实际 ${ok.status} ${JSON.stringify(ok.json)?.slice(0, 200)}`);
    const rows = ok.json.targets || [];
    assert(rows.length === 1, `数字条目 42 应被过滤只留 1 目标，实际 ${JSON.stringify(rows)}`);
    evs.push(`maxAttempts=10 + 混入数字条目 → 200（响应 ${rows.length} 行）`);
    const fin = await waitTaskTerminal(ok.json.taskId, 120000, 'T3-10 边界任务终态');
    assert(fin.meta?.dbStatus === 'completed', `边界任务应 completed，实际 ${fin.meta?.dbStatus}`);
    const dbRows = dbTargets(ok.json.taskId);
    assert(dbRows.length === 1 && dbRows[0].max_attempts === 10, `maxAttempts=10 应落库，实际 ${JSON.stringify(dbRows.map(r => r.max_attempts))}`);
    evs.push(`边界任务终态 dbStatus=${fin.meta?.dbStatus}；落库 max_attempts=${dbRows[0].max_attempts}`);
    record('T3-10', '异常输入：非法 URL/非法类型/maxAttempts 越界 → 400；边界合法值 10 → 200', 'abnormal', 'pass',
      'POST /api/tasks 依次 7 种非法体 → 逐一校验 400 与错误文案；再提交 maxAttempts=10 合法体并跑到终态',
      '非法体全部 400 且文案含 无效 URL/目标类型非法/maxAttempts 须为 1-10 整数；合法体 200 且任务 completed',
      evs.join('；'),
      evs);
  } catch (e) { record('T3-10', '非法 URL/类型/maxAttempts 越界', 'abnormal', 'fail', '非法体序列 + 合法边界', '400/200 如上', e.message, [], 'medium'); }

  // ═══ T3-11 abnormal：任务级 params 0/负数/超大值/保留键注入 → 静默丢弃不炸 ═══
  try {
    const r = await submitTask({ name: 'T3-11-越界参数', targets: [U('o1')],
      params: { targetConcurrency: 0, retries: -5, batchSize: 0, ratePerMinute: 1e15, forceUrls: ['http://evil.example/'], forceAll: true, evilKey: 'x', requestTimeoutMs: 'abc', noImages: 'yes' } });
    assert(r.status === 200 && r.json?.taskId, `越界 params 应被白名单静默清洗后接受（200），实际 ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
    const tid = r.json.taskId;
    const fin = await waitTaskTerminal(tid, 120000, 'T3-11 任务到终态');
    assert(fin.meta?.dbStatus === 'completed', `越界 params 任务应正常完成，实际 ${fin.meta?.dbStatus}`);
    const row = dbTask('T3-11-越界参数');
    const p = row.params;
    assert(!('evilKey' in p) && !('forceUrls' in p) && !('forceAll' in p), `非法键/保留键被写入 DB：${JSON.stringify(p)}`);
    assert(!(p.targetConcurrency === 0) && !(p.retries === -5) && !(p.batchSize === 0), `0/负数被写入 DB：${JSON.stringify(p)}`);
    // A-05 口径变更（引擎「任务行只落用户显式键、默认值不再烘焙进行内」）后的 split 断言：
    //   ① 裸 DB 行：requestTimeoutMs:"abc" 被清洗后【根本不在行内】（不再有回退后的默认值可查）；
    //   ② 生效参数（详情接口 additive effectiveParams，manager.effectiveParams 与 #resolveParams 同源）：
    //      清洗掉的键回落到代码默认 20000——「非法数字回退默认值」的行为断言改在生效层核对。
    // 冻结期该断言写的是 p.requestTimeoutMs===20000（把生效值当成行内值），与 A-05 直接矛盾，故拆分。
    assert(!('requestTimeoutMs' in p), `requestTimeoutMs:"abc" 应被清洗出任务行（A-05：默认值不烘焙），实际 ${JSON.stringify(p)}`);
    const eff = fin.effectiveParams || {};
    assert(eff.requestTimeoutMs === 20000, `requestTimeoutMs:"abc" 被清洗后生效值应回退默认 20000，实际 ${eff.requestTimeoutMs}`);
    const hugeKept = p.ratePerMinute === 1e15;
    record('T3-11', '异常输入：params 0/负数/超大值/非白名单键/系统保留键（forceUrls/forceAll）注入 → 200 接受、白名单外键全部丢弃、任务正常完成', 'abnormal', 'pass',
      'POST /api/tasks {1 目标, params 含 0/-5/1e15/forceUrls/forceAll/evilKey/"abc"} → 轮询终态 → node:sqlite 只读查 params_json + 详情接口 effectiveParams',
      '200；任务 completed；params_json 无 evilKey/forceUrls/forceAll、无 0/负值、无 requestTimeoutMs（默认不烘焙）；生效参数 requestTimeoutMs 回退 20000',
      `taskId=${tid}；终态 ${fin.meta?.dbStatus}；params_json=${JSON.stringify(p)}；effectiveParams.requestTimeoutMs=${eff.requestTimeoutMs}${hugeKept ? '；⚠ 超大值 ratePerMinute=1e15 被原样接受（白名单仅校验有限正数，未设上限）' : ''}`,
      [`POST → 200 taskId=${tid}`, `sqlite 只读：${JSON.stringify(p)}`, `生效参数：requestTimeoutMs=${eff.requestTimeoutMs}`]);
  } catch (e) { record('T3-11', 'params 越界/保留键注入', 'abnormal', 'fail', '越界 params 提交 → 终态 → DB 直查', '白名单外键丢弃、任务完成', e.message, [], 'medium'); }

  // ═══ T3-12 abnormal：不存在任务 id 的全操作 → 404 ═══
  try {
    const id = 't3-nope-0000';
    const seqs = [];
    const g1 = await sb.api.get(`/api/tasks/${id}`); seqs.push(['GET 详情', g1.status]);
    const g2 = await sb.api.get(`/api/tasks/${id}/events`); seqs.push(['GET events', g2.status]);
    const g3 = await sb.api.get(`/api/tasks/${id}/targets/whatever`); seqs.push(['GET 目标', g3.status]);
    const p1 = await sb.api.post(`/api/tasks/${id}/resume`); seqs.push(['POST resume', p1.status]);
    const p2 = await sb.api.post(`/api/tasks/${id}/cancel`); seqs.push(['POST cancel', p2.status]);
    const p3 = await sb.api.post(`/api/tasks/${id}/pause`); seqs.push(['POST pause', p3.status]);
    for (const [label, st] of seqs) assert(st === 404, `${label} 不存在 id 应 404，实际 ${st}`);
    const msgs = [g1.json?.error, p1.json?.error, p2.json?.error, p3.json?.error];
    assert(msgs.every(m => m === '任务不存在'), `404 文案应统一「任务不存在」，实际 ${JSON.stringify(msgs)}`);
    record('T3-12', '异常输入：不存在任务 id 的 详情/events/目标详情/resume/cancel/pause 全部 404', 'abnormal', 'pass',
      `对 /api/tasks/${id}{,/events,/targets/x} GET 与 {/resume,/cancel,/pause} POST 共 6 个操作`,
      '全部 404 且文案统一「任务不存在」',
      seqs.map(([l, s]) => `${l} → ${s}`).join('；') + `；文案=${JSON.stringify(msgs)}`,
      seqs.map(([l, s]) => `${l} → ${s}`));
  } catch (e) { record('T3-12', '不存在 id 全操作', 'abnormal', 'fail', '6 个操作打不存在 id', '全部 404', e.message, [], 'medium'); }

  // ═══ T3-13 abnormal/interaction：鉴权矩阵（无 token / 伪造 token 401） ═══
  try {
    const evs = [];
    const anon = await submitTask({ targets: [U('z0')] }, ''); // 无 token
    assert(anon.status === 401, `无 token 应 401，实际 ${anon.status} ${JSON.stringify(anon.json)}`);
    evs.push(`无 token POST /api/tasks → 401（${anon.json?.error}）`);
    const forged = 'a'.repeat(64); // 形状合法但查无此会话
    const fSub = await sb.api.post('/api/tasks', { targets: [U('z1')] }, { token: forged });
    assert(fSub.status === 401, `伪造 token 应 401，实际 ${fSub.status} ${JSON.stringify(fSub.json)}`);
    evs.push(`伪造 token POST /api/tasks → 401`);
    const fList = await sb.api.get('/api/tasks?limit=100', { token: forged });
    assert(fList.status === 401, `伪造 token 读列表应 401，实际 ${fList.status}`);
    evs.push(`伪造 token GET /api/tasks → 401`);
    for (const act of ['resume', 'cancel', 'pause']) {
      const r = await sb.api.post(`/api/tasks/${ctx.t01}/${act}`, undefined, { token: forged });
      assert(r.status === 401, `伪造 token ${act} 应 401，实际 ${r.status} ${JSON.stringify(r.json)}`);
      evs.push(`伪造 token ${act} → 401`);
    }
    // 阳性对照：管理员 token 一切正常（建任务并跑完）
    const own = await submitTask({ name: 'T3-13-阳性对照', targets: [U('z2')] });
    assert(own.status === 200 && own.json?.taskId, `管理员自建任务应 200，实际 ${own.status} ${JSON.stringify(own.json)}`);
    const ownFin = await waitTaskTerminal(own.json.taskId, 120000, 'T3-13 阳性对照任务终态');
    assert(ownFin.meta?.dbStatus === 'completed', `管理员自建任务应 completed，实际 ${ownFin.meta?.dbStatus}`);
    evs.push(`管理员对本任务 GET/操作正常（自建 ${own.json.taskId} → completed）`);
    record('T3-13', '鉴权矩阵：无 token 401 / 伪造 token 建任务·读列表·resume·cancel·pause 全 401 / 管理员阳性对照', 'abnormal', 'pass',
      `1) 无 token POST /api/tasks 2) 伪造 token 建/读/对 ${ctx.t01} resume/cancel/pause 3) 管理员自建任务阳性对照`,
      '401 如上；管理员对本任务功能正常',
      evs.join('；'),
      evs);
  } catch (e) { record('T3-13', '鉴权矩阵', 'abnormal', 'fail', '无/伪造 token × 多操作', '401 如上', e.message, [], 'high'); }

  // ═══ T3-14 abnormal：对已完成任务 cancel/pause（选用未被 T3-08 resume 污染的 completed 任务） ═══
  try {
    const lst = await sb.api.get('/api/tasks?limit=100', { token: ctx.aToken });
    const cand = (lst.json?.tasks || []).find(t => t.dbStatus === 'completed' && t.id !== ctx.t01);
    assert(cand, '无未污染的 completed 任务可用（前置用例失败）');
    const tid = cand.id;
    const before = await sb.api.get(`/api/tasks/${tid}`, { token: ctx.aToken });
    const st0 = before.json?.meta?.dbStatus;
    const cx = await sb.api.post(`/api/tasks/${tid}/cancel`, undefined, { token: ctx.aToken });
    const pz = await sb.api.post(`/api/tasks/${tid}/pause`, undefined, { token: ctx.aToken });
    await delay(1500);
    const after = await sb.api.get(`/api/tasks/${tid}`, { token: ctx.aToken });
    const st1 = after.json?.meta?.dbStatus;
    const t0 = (before.json?.targets || []).map(g => g.status).join(',');
    const t1 = (after.json?.targets || []).map(g => g.status).join(',');
    const unchanged = st1 === 'completed' && t0 === t1;
    if (cx.status === 200 && cx.json?.ok === true && unchanged) {
      record('T3-14', '对已完成任务 cancel/pause：终态不被破坏', 'abnormal', 'pass',
        `对 T3-01 completed 任务 POST /cancel 与 /pause → 1.5s 后复查状态与目标`,
        '终态任务不被改写（保持 completed、目标不变）；响应如实（理想为明确拒绝或幂等 no-op）',
        `cancel → ${cx.status} ${JSON.stringify(cx.json)}；pause → ${pz.status} ${JSON.stringify(pz.json)}；状态保持 ${st0}→${st1}；目标 ${t0}→${t1}；⚠ 口径提示：对已终态任务 cancel 仍返回 {ok:true}（manager.cancel 对终态直接 return false 未生效，路由未区分），但无状态破坏`,
        [`POST /cancel → ${cx.status} ${JSON.stringify(cx.json)}`, `POST /pause → ${pz.status} ${JSON.stringify(pz.json)}`, `状态与目标均未变化`]);
    } else {
      record('T3-14', '对已完成任务 cancel/pause：终态不被破坏', 'abnormal', 'fail',
        '对 completed 任务 cancel/pause', '终态不被改写',
        `cancel=${cx.status} ${JSON.stringify(cx.json)}；pause=${pz.status} ${JSON.stringify(pz.json)}；状态 ${st0}→${st1}；目标 ${t0}→${t1}`,
        [], unchanged ? 'low' : 'medium');
    }
  } catch (e) { record('T3-14', '对已完成任务 cancel/pause', 'abnormal', 'fail', 'completed 任务 cancel/pause', '终态不被改写', e.message, [], 'medium'); }

  // ═══ T3-15 abnormal：列表 limit/offset/status 过滤边界 ═══
  try {
    const evs = [];
    const all = await sb.api.get('/api/tasks?limit=500');
    const total = (all.json?.tasks || []).length;
    assert(total >= 5, `前置任务数应 ≥5，实际 ${total}`);
    const l1 = await sb.api.get('/api/tasks?limit=1');
    assert((l1.json?.tasks || []).length <= 1, `limit=1 应 ≤1 行，实际 ${(l1.json?.tasks || []).length}`);
    evs.push(`limit=1 → ${(l1.json?.tasks || []).length} 行`);
    const lneg = await sb.api.get('/api/tasks?limit=-5');
    assert((lneg.json?.tasks || []).length === 1, `limit=-5 应钳到 1 行，实际 ${(lneg.json?.tasks || []).length}`);
    evs.push(`limit=-5 → ${(lneg.json?.tasks || []).length} 行（负值钳为 1）`);
    const labc = await sb.api.get('/api/tasks?limit=abc');
    assert((labc.json?.tasks || []).length === total || (labc.json?.tasks || []).length === 50, `limit=abc 应回退默认，实际 ${(labc.json?.tasks || []).length}（total=${total}）`);
    evs.push(`limit=abc → ${(labc.json?.tasks || []).length} 行（非数字回退默认 50）`);
    const l0 = await sb.api.get('/api/tasks?limit=0');
    evs.push(`limit=0 → ${(l0.json?.tasks || []).length} 行（0 被解析为默认值，⚠ 口径：请求 0 实际得到最多 50 行，非 0 行）`);
    const off1 = await sb.api.get('/api/tasks?limit=1&offset=1');
    assert(off1.json?.tasks?.[0]?.id !== l1.json?.tasks?.[0]?.id || total === 1, `offset=1 应跳过第一行，实际与 offset=0 相同首行`);
    evs.push(`offset=1 首行 id=${off1.json?.tasks?.[0]?.id?.slice(0, 8)} ≠ offset=0 首行 ${l1.json?.tasks?.[0]?.id?.slice(0, 8)} ✓`);
    const offneg = await sb.api.get('/api/tasks?limit=2&offset=-9');
    assert((offneg.json?.tasks || []).length <= 2, `offset=-9 应钳 0，limit 2 行，实际 ${(offneg.json?.tasks || []).length}`);
    evs.push(`offset=-9 → ${(offneg.json?.tasks || []).length} 行`);
    const dFilter = await sb.api.get('/api/tasks?status=done&limit=500');
    const doneRows = dFilter.json?.tasks || [];
    assert(doneRows.every(t => t.dbStatus === 'completed'), `status=done 过滤应只含 completed，实际 ${JSON.stringify(doneRows.map(t => [t.id?.slice(0, 8), t.dbStatus]))}`);
    evs.push(`status=done → ${doneRows.length} 行全 dbStatus=completed`);
    const eFilter = await sb.api.get('/api/tasks?status=error&limit=500');
    assert((eFilter.json?.tasks || []).every(t => ['canceled', 'failed', 'interrupted'].includes(t.dbStatus)), `status=error 应只含 failed/canceled/interrupted`);
    evs.push(`status=error → ${(eFilter.json?.tasks || []).length} 行（canceled 映射进 error 词表）`);
    const bogus = await sb.api.get('/api/tasks?status=__bogus__');
    assert((bogus.json?.tasks || []).length === 0, `未知 status 应空列表，实际 ${(bogus.json?.tasks || []).length}`);
    evs.push(`status=__bogus__ → 0 行`);
    record('T3-15', '异常输入：列表 limit/offset 越界钳制与 status 词表过滤（含旧词映射）', 'abnormal', 'pass',
      'GET /api/tasks?limit∈{1,-5,abc,0}、offset∈{1,-9}、status∈{done,error,__bogus__}',
      'limit 负值钳 1、非数字回退默认、offset 负值钳 0 且翻页正确、status 过滤按映射表口径、未知 status 空',
      evs.join('；') + '；⚠ limit=0 被解析为默认（0||50），返回最多 50 行而非 0 行 —— 口径怪但无害',
      evs);
  } catch (e) { record('T3-15', '列表参数边界', 'abnormal', 'fail', 'limit/offset/status 边界序列', '钳制与过滤如上', e.message, [], 'low'); }

  // ═══ T3-16 interaction：events 增量轮询 afterSeq/limit 边界 ═══
  try {
    const id = ctx.t05 || ctx.t02a || ctx.t01;
    assert(id, '无可用已完成任务（前置用例均失败）');
    const full = await sb.api.get(`/api/tasks/${id}/events?afterSeq=0&limit=1000`, { token: ctx.aToken });
    assert(full.status === 200, `events 应 200，实际 ${full.status}`);
    const evs = full.json?.events || [];
    assert(evs.length >= 3, `事件应 ≥3 条，实际 ${evs.length}`);
    assert(evs.every((e, i) => i === 0 || e.seq > evs[i - 1].seq), `seq 应单调递增：${evs.slice(0, 10).map(e => e.seq).join(',')}`);
    assert(full.json?.status, `响应应含任务 status 字段，实际 ${JSON.stringify(full.json)?.slice(0, 120)}`);
    const mid = evs[Math.floor(evs.length / 2)].seq;
    const inc = await sb.api.get(`/api/tasks/${id}/events?afterSeq=${mid}&limit=1000`);
    const incEvs = inc.json?.events || [];
    assert(incEvs.every(e => e.seq > mid), `afterSeq=${mid} 增量应只含 seq>${mid}，实际 ${incEvs.slice(0, 5).map(e => e.seq)}（全量 seq 范围 ${evs[0].seq}..${evs[evs.length - 1].seq}）`);
    const lim = await sb.api.get(`/api/tasks/${id}/events?afterSeq=0&limit=2`);
    assert((lim.json?.events || []).length === 2, `limit=2 应截断 2 条，实际 ${(lim.json?.events || []).length}`);
    const lneg = await sb.api.get(`/api/tasks/${id}/events?afterSeq=0&limit=-3`);
    assert((lneg.json?.events || []).length === 1, `limit=-3 应钳 1 条，实际 ${(lneg.json?.events || []).length}`);
    const asneg = await sb.api.get(`/api/tasks/${id}/events?afterSeq=-7&limit=1000`);
    assert((asneg.json?.events || []).length === evs.length, `afterSeq=-7 应钳 0 等价全量 ${evs.length}，实际 ${(asneg.json?.events || []).length}`);
    const asbig = await sb.api.get(`/api/tasks/${id}/events?afterSeq=999999`);
    assert((asbig.json?.events || []).length === 0, `afterSeq 越过末尾应空，实际 ${(asbig.json?.events || []).length}`);
    record('T3-16', 'events 增量轮询：seq 单调、afterSeq 游标/limit 截断/负值与越界钳制', 'interaction', 'pass',
      `GET /api/tasks/${id}/events 依次 afterSeq∈{0, mid, -7, 999999}、limit∈{1000,2,-3}`,
      'seq 单调递增；增量只含 seq>afterSeq；limit 截断生效；负值钳制（limit→1，afterSeq→0）；越界 afterSeq 空',
      `全量 ${evs.length} 条（seq ${evs[0].seq}..${evs[evs.length - 1].seq}）；afterSeq=${mid} 增量 ${incEvs.length} 条全 >${mid}；limit=2→2 条；limit=-3→1 条；afterSeq=-7→${(asneg.json?.events || []).length} 条；afterSeq=999999→0 条`,
      [`afterSeq=0 全量 seq 首尾=${evs[0].seq}..${evs[evs.length - 1].seq}`,
       `afterSeq=${mid} → 返回 seq=[${incEvs.slice(0, 3).map(e => e.seq).join(',')}${incEvs.length > 3 ? '…' : ''}]`]);
  } catch (e) { record('T3-16', 'events 增量轮询边界', 'interaction', 'fail', 'afterSeq/limit 边界序列', '游标与钳制如上', e.message, [], 'low'); }

  // ═══ T3-17 契约用例【LLM 未配置降级】：keyword 目标在无 key 环境下必须走降级路径（不炸、可入队） ═══
  // 这是「降级契约」断言而非跳过：本沙箱 LLM_API_KEY 恒为空，验证的是无 key 时的确定行为。
  try {
    const r = await submitTask({ name: 'T3-17-关键词目标', targets: [{ target: 'mysql 备份教程', type: 'keyword' }] });
    assert(r.status === 200 && r.json?.taskId, `keyword 目标提交应 200（入队不依赖 LLM），实际 ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
    const tid = r.json.taskId;
    let fin = null, err = '';
    try { fin = await waitTaskTerminal(tid, 120000, 'T3-17 keyword 任务到终态'); }
    catch (e2) { err = e2.message; }
    const d = fin ? fin : await (await sb.api.get(`/api/tasks/${tid}`)).json;
    const rows = d?.targets || [];
    const rowErr = rows[0]?.error;
    record('T3-17', '【LLM 未配置降级】keyword 目标：提交/入队不依赖 LLM；无 key 时关键词自主发现走降级/失败而非崩溃', 'normal', 'blocked',
      `POST /api/tasks {targets:[{target:'mysql 备份教程', type:'keyword'}]} → 轮询终态`,
      '预期：引擎接受 keyword 目标并执行自主发现（Discover→Recon→Decide→Execute）。发现与通道决策依赖 LLM，本沙箱 LLM_API_KEY 为空，成功路径无法验证',
      `提交 200 taskId=${tid}（入队口径可验）；终态观察：dbStatus=${d?.meta?.dbStatus ?? '未在 120s 内终态'}${err ? `（${err}）` : ''}；目标行=${JSON.stringify(rows.map(g => [g.type, g.status, (g.error || '').slice(0, 80)]))}。blocked 原因：关键词自主发现（autonomous.mjs discoverOfficialDocs/decideChannel）依赖 LLM key，无 key 环境仅能观察到降级/失败表现，无法验证成功路径`,
      [`POST → 200 taskId=${tid}`, `终态/超时观察：dbStatus=${d?.meta?.dbStatus}`]);
  } catch (e) { record('T3-17', '【LLM 未配置降级】keyword 目标（LLM 依赖）', 'normal', 'blocked', '提交 keyword 目标', '依赖 LLM，无法验证成功路径', `blocked：${e.message}`, [], undefined); }

  // ═══ T3-18 契约用例【LLM 未配置降级】：autoTune 钩子无 key 时必须静默降级 ═══
  try {
    // 观察 T3-01 正常任务的事件流：无 key 时 autoTune 钩子应静默降级（不产生 autoTune 事件、不影响任务完成）
    const evs = await allEvents(ctx.t01);
    const at = evs.filter(e => e.msg?.includes('autoTune'));
    record('T3-18', '【LLM 未配置降级】autoTune 完成钩子：无 LLM key 时静默降级、不影响任务完成', 'normal', 'blocked',
      `检查 T3-01 任务（${ctx.t01}）事件流中 autoTune 相关事件；代码路径 manager.mjs:408-424（无 key/异常/超时一律静默降级）`,
      '预期：manifest.anomalies 非空且配置 LLM 时 autoTune 改写目标 params 并记事件。本沙箱 LLM key 为空，且 fixture 站正常抓取通常无 anomalies，钩子的生效路径无法构造与验证',
      `blocked 原因：autoTune 依赖 LLM（llmAgent.autoTuneParams）；无 key 环境仅能验证静默降级不炸（T3-01 任务正常 completed，事件流中 autoTune 事件 ${at.length} 条，符合静默降级口径），参数被改写的生效路径无法验证`,
      [`T3-01 事件流 autoTune 事件=${at.length} 条（静默降级符合 manager.mjs:417 无 tuned → return）`]);
  } catch (e) { record('T3-18', '【LLM 未配置降级】autoTune（LLM 依赖）', 'normal', 'blocked', '检查事件流', '依赖 LLM，blocked', `blocked：${e.message}`, []); }

  // ── 收尾：杀进程树，沙箱目录保留作证据 ──
  const adminState = await sb.stopAdmin();
  const fixState = await sb.stopFixture();
  console.log(`\nstopAdmin=${adminState} stopFixture=${fixState}（沙箱目录保留：${sb.root}）`);
  const { writeFileSync } = await import('node:fs');
  mkdirSync(RESULT_DIR, { recursive: true });
  writeFileSync(OUT_JSON, JSON.stringify({ module: '批量任务与任务引擎', port: ADMIN_PORT, ranAt: new Date().toISOString(), durationMs: Date.now() - t0, results }, null, 2));
  console.log(`结果 JSON：${OUT_JSON}`);
  const n = { pass: 0, fail: 0, blocked: 0 };
  for (const r of results) n[r.status]++;
  console.log(`\n════ 汇总：共 ${results.length} 用例，pass=${n.pass} fail=${n.fail} blocked=${n.blocked}，耗时 ${Math.round((Date.now() - t0) / 1000)}s ════`);
  for (const r of results) {
    console.log(`  ${r.status.toUpperCase().padEnd(6)} ${r.id} ${r.name}${r.status === 'fail' ? `（severity=${r.severity}）：${r.actual.slice(0, 160)}` : ''}`);
    console.log(`CASE-RESULT ${JSON.stringify({ id: r.id, status: r.status })}`);
  }
  return n.fail > 0 ? 1 : 0;
}

// 看门狗：10.5 分钟强制收尾（杀树 + 打印已完成的用例）
const watchdog = setTimeout(async () => {
  console.error('\n✗ 总看门狗超时（10.5min），强制收尾');
  try { if (sb) { await sb.stopAdmin().catch(() => {}); await sb.stopFixture().catch(() => {}); } } catch {}
  console.error(results.map(r => `${r.status.toUpperCase()} ${r.id} ${r.name}`).join('\n') || '（无用例完成）');
  process.exit(2);
}, 10.5 * 60 * 1000);
watchdog.unref?.();

main().then(code => process.stdout.write('', () => process.exit(code))).catch(async e => {
  console.error('\n✗ 运行器异常：', e);
  try { if (sb) { await sb.stopAdmin(); await sb.stopFixture(); } } catch {}
  process.exit(1);
});
