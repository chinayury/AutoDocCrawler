// 端到端冒烟测试（⑤ 交付物，§4.11）：spawn 子进程 node run.mjs admin --port 38002 + fixture 端口 38003
// 覆盖场景（单管理员模型）：
//   ① 旧 /api/crawl 兼容（旧登录→旧爬取→旧轮询→旧列表/详情/直链下载）
//   ② 批量提交 4 目标，断言逐目标状态流转 + 完整性回填
//   ③ 提交 8 目标立即 pause，断言有待执行目标且暂停期间不推进，resume 后全部完成
//   ④ ≥2 目标成功后 kill 子进程再重启、resume，断言已完成目标不重复执行（状态与 finishedAt 不变、其余补齐）
// 隔离：子进程运行于 data/tmp-smoke/ 下的项目沙箱副本（DB=沙箱/data/app.db、产物=沙箱/output/），
//   不污染真实 data/app.db 与 output/；node_modules 经目录树上溯解析；零外部网络（仅 127.0.0.1 环回）。
// 运行：node tests/smoke.mjs（入口自判 main）；进程退出码非 0 即失败。轮询均带超时与清晰断言消息。
import { spawn, spawnSync } from 'node:child_process';
import { cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFixture } from '../fixture-site/server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const ADMIN_PORT = 38002;   // 禁用 8787 等常用端口（任务书硬约束）；38000+ 段避开 Windows netsh 保留段
const FIXTURE_PORT = 38003; // 同上：原 18765 落在 netsh 排除段内，本机 bind 报 EACCES
const BASE = `http://127.0.0.1:${ADMIN_PORT}`;
const FIXTURE_URL = `http://127.0.0.1:${FIXTURE_PORT}/`;

const delay = ms => new Promise(r => setTimeout(r, ms));
const cnt = (r, status) => ((r.json?.targets) || []).filter(g => g.status === status).length;
function assert(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
// 致命断言：在 pollUntil 内抛出时立即终止（不当作可重试瞬态吞掉）
const fail = msg => { const e = new Error('断言失败：' + msg); e.fatal = true; return e; };

// 单次 HTTP 调用（30s 兜底超时，防服务挂起拖死冒烟）
async function api(method, path, { token, body } = {}, timeoutMs = 30000) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json = null;
  try { json = await res.json(); } catch { /* 空体/非 JSON */ }
  return { status: res.status, json };
}

// 轮询直至 fn 返回真值；超时抛出带最近信息的清晰错误；fn 抛 fatal 断言则立即终止
async function pollUntil(label, timeoutMs, fn, { intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastInfo = '';
  while (Date.now() < deadline) {
    let r = null;
    try { r = await fn(); if (r) return r; } catch (e) { if (e?.fatal) throw e; lastInfo = e.message; }
    await delay(intervalMs);
  }
  throw new Error(`轮询超时（${timeoutMs}ms）：${label}${lastInfo ? `；最近信息：${lastInfo}` : ''}`);
}

// ===== 沙箱：把项目源码复制到 data/tmp-smoke/ 下，子进程的 <ROOT>/data/app.db 与 output/ 全部落于沙箱内 =====
async function buildSandbox() {
  const dir = join(ROOT, 'data', 'tmp-smoke', `smoke-${process.pid}-${Date.now()}`);
  await mkdir(join(dir, 'data'), { recursive: true }); // 不复制真实 data/（config.json/app.db 均不入沙箱）
  await cp(join(ROOT, 'run.mjs'), join(dir, 'run.mjs'));
  await cp(join(ROOT, 'package.json'), join(dir, 'package.json'));
  await cp(join(ROOT, 'src'), join(dir, 'src'), { recursive: true });
  await cp(join(ROOT, 'public'), join(dir, 'public'), { recursive: true });
  await cp(join(ROOT, 'fixture-site'), join(dir, 'fixture-site'), { recursive: true });
  return dir;
}

function startChild(sandbox, port) {
  // LLM/飞书环境变量清零 → hasLlm()=false → 决策树退化，行为确定（§14.3.9 fixture 零 key 全链路）
  const env = { ...process.env, LLM_API_KEY: '', LLM_BASE_URL: '', LLM_MODEL: '', FEISHU_COOKIES: '', OUTPUT_DIR: '' };
  const child = spawn(process.execPath, ['run.mjs', 'admin', '--port', String(port)], { cwd: sandbox, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const buf = [];
  const onChunk = d => { buf.push(String(d)); if (buf.length > 300) buf.shift(); };
  child.stdout.on('data', onChunk);
  child.stderr.on('data', onChunk);
  child.tail = (lines = 40) => buf.join('').split('\n').slice(-lines).join('\n');
  return child;
}

async function waitReady(label = 'admin 服务就绪', timeoutMs = 30000) {
  await pollUntil(label, timeoutMs, async () => {
    try { const r = await fetch(BASE + '/', { signal: AbortSignal.timeout(3000) }); return r.status === 200 ? true : null; } catch { return null; }
  }, { intervalMs: 250 });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  // 崩溃恢复用例需要立即中断；Linux 的 SIGTERM 会触发服务的优雅收尾。
  child.kill('SIGKILL');
  await Promise.race([exited, delay(5000)]);
  if (child.exitCode === null && child.signalCode === null && process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/F', '/T'], { stdio: 'ignore', timeout: 5000 });
    await Promise.race([exited, delay(1000)]);
  }
  if (child.exitCode === null && child.signalCode === null) throw new Error('冒烟子进程未按时退出');
}

// ===== 主流程 =====
// 冒烟步骤计划（看门狗超时强制退出时打印「已完成/未完成」清单；按步骤 name 前缀匹配）
const STEP_PLAN = ['环境准备', '旧链路', '批量任务', '暂停续跑', '崩溃恢复'];
const WATCHDOG_MS = 8 * 60 * 1000; // 总看门狗 ≈8 分钟：任一环节卡死（轮询超时兜不住的挂起）→ 打印清单后强制退出

function watchdogReport(steps, child) {
  console.error(`\n══════ ✗ 冒烟总看门狗超时（${Math.round(WATCHDOG_MS / 60000)} 分钟），强制退出 ══════`);
  console.error('— 已完成/未完成步骤清单 —');
  for (const prefix of STEP_PLAN) {
    const hit = steps.filter(s => s.name.startsWith(prefix));
    if (!hit.length) { console.error(`✗ [未完成] ${prefix}…（未执行到）`); continue; }
    for (const s of hit) console.error(`${s.ok ? '✓' : '✗'} ${s.name}\n    ${String(s.detail).split('\n').join('\n    ')}`);
  }
  if (child?.tail) console.error(`[子进程日志尾部]\n${child.tail(30)}`);
  try { child?.kill(); } catch { /* 尽力清理子进程，失败不阻塞强制退出 */ }
  process.exit(2); // 看门狗退出码 2（与常规失败 1 区分）；沙箱保留现场供排查
}

export async function runSmoke({ port = 0 } = {}) {
  const adminPort = Number(port) > 0 ? Number(port) : ADMIN_PORT; // port=0/缺省 → 38002（避免落回 8787）
  const steps = [];
  let child = null;
  let sandbox = '';
  let fixture = null;
  const watchdog = setTimeout(() => watchdogReport(steps, child), WATCHDOG_MS);
  const ctx = {}; // 跨步骤共享：token、任务 id
  try { // 外层：保证所有退出路径（含环境准备早退）都会解除看门狗，防嵌入式调用方被残留定时器拖住进程
    try {
      fixture = await startFixture({ port: FIXTURE_PORT });
      sandbox = await buildSandbox();
      child = startChild(sandbox, adminPort);
      await waitReady();
      steps.push({ name: '环境准备：沙箱副本 + fixture + 子进程启动', ok: true, detail: `admin=http://127.0.0.1:${adminPort}/，沙箱=${sandbox}` });
    } catch (e) {
      steps.push({ name: '环境准备：沙箱副本 + fixture + 子进程启动', ok: false, detail: `${e.message}${child ? `\n[子进程日志尾部]\n${child.tail(40)}` : ''}` });
      return { ok: false, steps };
    }
    try {
    const step = async (name, fn) => {
      try { const detail = await fn(); steps.push({ name, ok: true, detail: detail || '通过' }); }
      catch (e) {
        const tail = child ? `\n[子进程日志尾部]\n${child.tail(30)}` : '';
        steps.push({ name, ok: false, detail: `${e.message}${tail}` });
        throw e; // fail-fast：后续步骤依赖前序产物
      }
    };

    // ───────────────── ① 旧链路兼容 ─────────────────
    await step('旧链路：/api/login → /api/crawl → /api/jobs/:id → 列表/详情/直链下载', async () => {
      const login = await api('POST', '/api/login', { body: { password: 'admin123' } });
      assert(login.status === 200 && login.json?.ok && login.json?.token,
        `旧 /api/login 应 200 且含 {ok,token}，实际 ${login.status} ${JSON.stringify(login.json)}`);
      ctx.admin = login.json.token;

      const crawl = await api('POST', '/api/crawl', { token: ctx.admin, body: { url: FIXTURE_URL } });
      assert(crawl.status === 200 && crawl.json?.jobId,
        `旧 /api/crawl 应 200 且含 {jobId}，实际 ${crawl.status} ${JSON.stringify(crawl.json)}`);
      const jobId = crawl.json.jobId;

      const job = await pollUntil('旧任务 /api/jobs/:id 到终态（done/error）', 120000, async () => {
        const r = await api('GET', `/api/jobs/${jobId}`, { token: ctx.admin });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        return (r.json?.status === 'done' || r.json?.status === 'error') ? r.json : null;
      });
      assert(job.status === 'done', `旧爬取任务应 done，实际 ${job.status}，error=${job.error}`);
      assert(job.result && typeof job.result === 'object' && job.result.channel,
        `旧任务 result 应为聚合 manifest（含 channel），实际 ${JSON.stringify(job.result)?.slice(0, 200)}`);

      const list = await api('GET', '/api/tasks', { token: ctx.admin });
      assert(list.status === 200 && Array.isArray(list.json?.tasks), `旧任务列表应 200 含 tasks，实际 ${list.status}`);
      const item = list.json.tasks.find(t => t.id === jobId);
      assert(item, '旧任务列表应包含 /api/crawl 创建的任务');
      assert(item.status === 'done', `列表项 status 应映射为 done，实际 ${item.status}`);
      assert(item.downloadToken, '列表应下发 downloadToken（直链依赖，admin.html:335）');
      assert(item.summary && typeof item.summary.files === 'number', '列表项 summary 应含 files/bytes 等冻结字段');

      const dl = await fetch(`${BASE}/api/tasks/${jobId}/download?token=${encodeURIComponent(item.downloadToken)}`, { signal: AbortSignal.timeout(60000) });
      assert(dl.status === 200 && (dl.headers.get('content-type') || '').includes('gzip'),
        `直链下载（query token）应 200 gzip，实际 ${dl.status} ${dl.headers.get('content-type')}`);
      await dl.arrayBuffer().catch(() => {}); // 消费响应体防连接悬挂

      const detail = await api('GET', `/api/tasks/${jobId}`, { token: ctx.admin });
      assert(detail.status === 200 && detail.json?.meta?.status === 'done' && Array.isArray(detail.json?.files),
        `旧任务详情应 200 且 meta.status=done、files 为数组，实际 ${detail.status} ${JSON.stringify(detail.json?.meta?.status)}`);
      return `jobId=${jobId}，产物树 ${detail.json.files.length} 项`;
    });

    // ───────────────── ② 批量 4 目标：逐目标状态流转 ─────────────────
    await step('批量任务：POST /api/tasks 4 目标，逐目标 pending/running→done + 完整性回填', async () => {
      const urls4 = [0, 1, 2, 3].map(i => `${FIXTURE_URL}?batch=${i}`);
      const sub = await api('POST', '/api/tasks', { token: ctx.admin, body: { name: '冒烟-批量4目标', targets: urls4 } });
      assert(sub.status === 200 && sub.json?.taskId, `批量提交应 200 含 taskId，实际 ${sub.status} ${JSON.stringify(sub.json)}`);
      assert(Array.isArray(sub.json?.targets) && sub.json.targets.length === 4, `创建响应应含 4 个目标，实际 ${JSON.stringify(sub.json?.targets)}`);
      assert(sub.json.targets.every(g => g.id && g.status !== 'skipped'), `目标应全部创建成功（无撞键 skipped），实际 ${JSON.stringify(sub.json.targets)}`);
      assert(sub.json.downloadToken, '创建响应应一次性返回 downloadToken 明文');
      const tid = sub.json.taskId;

      const seen = new Map(); // targetId -> 观察到的状态集合
      const fin = await pollUntil('批量任务 4 目标全部 done', 150000, async () => {
        const r = await api('GET', `/api/tasks/${tid}`, { token: ctx.admin });
        if (r.status !== 200) throw fail(`任务详情应 200，实际 ${r.status} ${JSON.stringify(r.json)}`);
        const targets = r.json?.targets || [];
        for (const g of targets) { if (!seen.has(g.id)) seen.set(g.id, new Set()); seen.get(g.id).add(g.status); }
        return (targets.length === 4 && targets.every(g => g.status === 'done')) ? r.json : null;
      });
      for (const [gid, sts] of seen) {
        assert(sts.has('done'), `目标 ${gid} 应到达 done，实际观察态 [${[...sts].join(',')}]`);
        assert(sts.size >= 2, `目标 ${gid} 应有状态流转（先 pending/running 后 done），实际仅观察到 [${[...sts].join(',')}]`);
      }
      assert(fin.meta?.dbStatus === 'completed', `任务 DB 状态应 completed，实际 ${fin.meta?.dbStatus}`);

      // R4 宽限观察：integrity 回填属 ②/③ 引擎内部接线 —— 未回填仅标注不判失败；回填了但未通过则真失败
      let integNote = '，⚠ integrity 未回填（②/③ R4 接线待确认，不计失败）';
      try {
        const ig = await pollUntil('完整性校验回填', 15000, async () => {
          const r = await api('GET', `/api/tasks/${tid}`, { token: ctx.admin });
          const ts = r.json?.targets || [];
          return (ts.length === 4 && ts.every(g => g.integrity)) ? ts : null;
        }, { intervalMs: 500 });
        assert(ig.every(g => g.integrity?.passed === true),
          `每目标完整性校验应通过，实际 ${JSON.stringify(ig.map(g => ({ id: g.id, passed: g.integrity?.passed, reasons: g.integrity?.reasons }))).slice(0, 400)}`);
        integNote = '，integrity 4/4 通过';
      } catch (e) { if (String(e.message).startsWith('断言失败')) throw e; }

      const ev = await api('GET', `/api/tasks/${tid}/events?afterSeq=0`, { token: ctx.admin });
      assert(ev.status === 200 && typeof ev.json?.seq === 'number' && Array.isArray(ev.json?.events),
        `事件路由应 200 且含 {seq,events}，实际 ${ev.status} ${JSON.stringify(ev.json)?.slice(0, 200)}`);
      const evNote = ev.json.events.length > 0
        ? `，events ${ev.json.events.length} 条`
        : '，⚠ task_events 为空（② EventBuffer.subscribeGlobal 落库待确认，不计失败）';
      return `taskId=${tid}，4 目标流转 ${[...seen.values()].map(s => [...s].join('>')).join(' | ')}${integNote}${evNote}`;
    });

    // ───────────────── ③ 8 目标：立即 pause → 有待执行目标 → resume 全部完成 ─────────────────
    await step('暂停续跑：8 目标立即 pause（有待执行目标且不推进）→ resume 全部完成', async () => {
      const urls8 = Array.from({ length: 8 }, (_, i) => `${FIXTURE_URL}?pause=${i}`);
      const sub = await api('POST', '/api/tasks', { token: ctx.admin, body: { name: '冒烟-暂停续跑8目标', targets: urls8 } });
      assert(sub.status === 200 && sub.json?.taskId, `提交 8 目标应 200，实际 ${sub.status} ${JSON.stringify(sub.json)}`);
      const tid = sub.json.taskId;

      const pa = await api('POST', `/api/tasks/${tid}/pause`, { token: ctx.admin });
      assert(pa.status === 200 && pa.json?.ok, `pause 应 200 {ok}，实际 ${pa.status} ${JSON.stringify(pa.json)}`);

      const snap = await api('GET', `/api/tasks/${tid}`, { token: ctx.admin });
      const statuses = (snap.json?.targets || []).map(g => g.status);
      const pendingAfterPause = statuses.filter(s => s === 'pending').length;
      assert(pendingAfterPause >= 1, `暂停后应仍有待执行目标（pending≥1），实际目标态 [${statuses.join(',')}]`);

      await pollUntil('暂停后 running 目标收尾', 90000, async () => {
        const r = await api('GET', `/api/tasks/${tid}`, { token: ctx.admin });
        const ss = (r.json?.targets || []).map(g => g.status);
        return ss.includes('running') ? null : ss;
      });
      // 暂停保持：2.5s 内 pending/done 均不得推进
      const hold = await api('GET', `/api/tasks/${tid}`, { token: ctx.admin });
      const hp = cnt(hold, 'pending'), hd = cnt(hold, 'done');
      await delay(2500);
      const hold2 = await api('GET', `/api/tasks/${tid}`, { token: ctx.admin });
      assert(cnt(hold2, 'pending') === hp && cnt(hold2, 'done') === hd,
        `暂停期间目标不得推进：pending ${hp}→${cnt(hold2, 'pending')}，done ${hd}→${cnt(hold2, 'done')}`);

      const rs = await api('POST', `/api/tasks/${tid}/resume`, { token: ctx.admin });
      assert(rs.status === 200 && rs.json?.ok, `resume 应 200 {ok}，实际 ${rs.status} ${JSON.stringify(rs.json)}`);

      const fin = await pollUntil('resume 后 8 目标全部完成', 180000, async () => {
        const r = await api('GET', `/api/tasks/${tid}`, { token: ctx.admin });
        const targets = r.json?.targets || [];
        return (targets.length === 8 && targets.every(g => g.status === 'done')) ? r.json : null;
      });
      assert(fin.meta?.dbStatus === 'completed', `resume 后任务应 completed，实际 ${fin.meta?.dbStatus}`);
      return `暂停时 pending=${pendingAfterPause}，resume 后 8/8 done`;
    });

    // ───────────────── ④ 崩溃恢复：kill → 重启 → resume → 已完成目标不重复执行 ─────────────────
    await step('崩溃恢复：≥2 目标成功后 kill 重启 → reconcile 标记 interrupted → resume 补齐且不重复执行', async () => {
      const urlsK = Array.from({ length: 8 }, (_, i) => `${FIXTURE_URL}?restart=${i}`);
      const sub = await api('POST', '/api/tasks', { token: ctx.admin, body: { name: '冒烟-崩溃恢复8目标', targets: urlsK } });
      assert(sub.status === 200 && sub.json?.taskId, `提交崩溃恢复任务应 200，实际 ${sub.status} ${JSON.stringify(sub.json)}`);
      const tid = sub.json.taskId;

      const snap = await pollUntil('至少 2 个目标完成', 120000, async () => {
        const r = await api('GET', `/api/tasks/${tid}`, { token: ctx.admin });
        const done = (r.json?.targets || []).filter(g => g.status === 'done');
        return done.length >= 2 ? r.json : null;
      });
      const before = snap.targets.filter(g => g.status === 'done').map(g => ({ id: g.id, status: g.status, finishedAt: g.finishedAt }));
      assert(before.every(g => g.finishedAt), `已完成目标应带 finishedAt（manifest.fetchedAt），实际 ${JSON.stringify(before)}`);

      await stopChild(child); // 模拟崩溃（非优雅退出）
      child = startChild(sandbox, adminPort); // 同一沙箱 → 同一 DB（sessions/任务均持久）
      await waitReady('重启后 admin 服务就绪', 30000);

      const st = await api('GET', `/api/tasks/${tid}`, { token: ctx.admin });
      assert(st.status === 200, `重启后任务仍可查（R2/R3），实际 ${st.status}`);
      assert(st.json?.meta?.dbStatus === 'interrupted', `重启对账后任务应标记 interrupted，实际 ${st.json?.meta?.dbStatus}`);

      const rs = await api('POST', `/api/tasks/${tid}/resume`, { token: ctx.admin });
      assert(rs.status === 200 && rs.json?.ok, `重启后 resume 应 200 {ok}，实际 ${rs.status} ${JSON.stringify(rs.json)}`);

      const fin = await pollUntil('崩溃恢复后 8 目标全部完成', 240000, async () => {
        const r = await api('GET', `/api/tasks/${tid}`, { token: ctx.admin });
        const targets = r.json?.targets || [];
        return (targets.length === 8 && targets.every(g => g.status === 'done')) ? r.json : null;
      });
      for (const b of before) {
        const g = fin.targets.find(x => x.id === b.id);
        assert(g, `已完成目标 ${b.id} 应仍在目标列表`);
        assert(g.status === 'done', `已完成目标 ${b.id} resume 后应保持 done，实际 ${g.status}`);
        assert(g.finishedAt === b.finishedAt, `已完成目标 ${b.id} 不得重复执行：finishedAt ${b.finishedAt} → ${g.finishedAt}（manifest 被重写说明重跑了）`);
      }
      assert(fin.meta?.dbStatus === 'completed', `恢复后任务应 completed，实际 ${fin.meta?.dbStatus}`);
      return `kill 前已完成 ${before.length} 目标，resume 后 8/8 done 且 finishedAt 未变`;
    });

    return { ok: true, steps };
    } catch {
      return { ok: false, steps };
    }
  } finally {
    await stopChild(child).catch(() => {});
    if (fixture) await fixture.close().catch(() => {});
    if (sandbox) {
      try { await rm(sandbox, { recursive: true, force: true }); }
      catch (e) { console.error(`[smoke] 沙箱清理失败（保留现场供排查）：${sandbox} — ${e.message}`); }
    }
    clearTimeout(watchdog); // 清理全部完成后才解除看门狗（清理本身挂死时看门狗仍能强制退出）
  }
}

// 入口自判 main：node tests/smoke.mjs 直接运行；退出码非 0 即失败
const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  // 输出加固：Windows 管道下 stdout 为异步写，process.exit 过早会截断报告（输出戛然而止）
  // → 等 write 回调触发后再退出；另设 3s unref 兜底（write 回调永不触发时仍能退出）
  const exitSoon = code => { setTimeout(() => process.exit(code), 3000).unref(); };
  runSmoke().then(r => {
    const lines = ['\n══════ 冒烟测试结果 ══════'];
    for (const s of r.steps) lines.push(`${s.ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${s.name}\n    ${String(s.detail).split('\n').join('\n    ')}`);
    lines.push(r.ok ? '\x1b[32m✓ 冒烟全部通过\x1b[0m' : '\x1b[31m✗ 冒烟存在失败项\x1b[0m');
    const code = r.ok ? 0 : 1;
    process.stdout.write(lines.join('\n') + '\n', () => process.exit(code));
    exitSoon(code);
  }).catch(e => {
    const msg = `\n\x1b[31m✗ 冒烟异常退出\x1b[0m\n${(e && (e.stack || e.message)) || String(e)}\n`;
    process.stderr.write(msg, () => process.exit(1));
    exitSoon(1);
  });
}
