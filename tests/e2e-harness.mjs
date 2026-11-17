// 端到端功能测试基座（供 6 个并行测试员在各自隔离沙箱中复用），零新增依赖。
// 隔离方案沿袭 tests/smoke.mjs（smoke.mjs:55-93）：
//   ① 沙箱 = 项目源码副本目录 data/tmp-e2e-<name>/（复制 run.mjs/package.json/src/public/fixture-site，
//      建全新空 data/ —— DB=沙箱/data/app.db，因 src/core/paths.mjs 以模块自身位置上溯定 ROOT，
//      子进程加载的是副本 src → 数据全落沙箱，不污染真实 data/app.db 与 output/）；
//   ② node_modules 不复制：优先建 junction 链接指向真实 node_modules（Windows 目录联接无需管理员权限），
//      失败则回退 smoke 的既有方案 —— 沙箱位于 ROOT/data/ 下，Node 模块解析目录树上溯自动命中 ROOT/node_modules；
//   ③ 子进程 spawn node run.mjs admin --port <adminPort>（cwd=沙箱），轮询 GET / 200 判就绪；
//   ④ 停止：Windows 下必须 taskkill /PID <pid> /T /F 杀整棵进程树（防引擎/浏览器池孙进程残留占用端口）；
//   ⑤ fixture 复用真实 fixture-site/server.mjs（仅进程内启动 HTTP 服务，端口独立，零外部网络，仅 127.0.0.1）。
// 注意：并行测试员必须各用唯一 name（如 tester1..tester6），同名会先清空旧沙箱保证「全新 app.db」。
// 自测：node tests/e2e-harness.mjs → 沙箱(admin 18999/fixture 18899) 走 启动→登录→GET /api/config→停止 全链路后清理。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, rm, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

// ───────────────────────── 通用小工具（单文件基座，不外置） ─────────────────────────
export const delay = ms => new Promise(r => setTimeout(r, ms));
// 轮询直至 fn 返回真值；超时抛出带最近信息的清晰错误；fn 抛 fatal 则立即终止（同 smoke.mjs:44-53）
export async function pollUntil(label, timeoutMs, fn, { intervalMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastInfo = '';
  while (Date.now() < deadline) {
    let r = null;
    try { r = await fn(); if (r) return r; } catch (e) { if (e?.fatal) throw e; lastInfo = e.message; }
    await delay(intervalMs);
  }
  throw new Error(`轮询超时（${timeoutMs}ms）：${label}${lastInfo ? `；最近信息：${lastInfo}` : ''}`);
}

const DEFAULT_ADMIN_PORT = 18999;
const DEFAULT_FIXTURE_PORT = 18899;
const READY_TIMEOUT_MS = 30000;
const REQUEST_TIMEOUT_MS = 30000;
const ADMIN_PASSWORD = 'admin123'; // 单管理员默认密码（src/configStore.mjs DEFAULTS.adminPasswordHash / run.mjs bootstrap）

// ───────────────────────── 沙箱创建 ─────────────────────────

function assertName(name) {
  const safe = String(name || '').trim();
  if (!safe || /[^\w.-]/.test(safe)) throw new Error(`沙箱名非法：${JSON.stringify(name)}（仅允许 字母/数字/_/./-，如 tester1）`);
  return safe;
}

// createSandbox({name, adminPort, fixturePort}) → 沙箱句柄（root=沙箱根目录 data/tmp-e2e-<name>/）
export async function createSandbox({ name, adminPort = DEFAULT_ADMIN_PORT, fixturePort = DEFAULT_FIXTURE_PORT } = {}) {
  const safeName = assertName(name);
  const root = join(ROOT, 'data', `tmp-e2e-${safeName}`);
  // 同名旧沙箱（上次崩溃残留）先清空 → 保证全新 data/ 与全新 app.db
  //
  // EBUSY 防线（Windows）：上次运行的 admin 子进程被 taskkill 杀掉后，其工作目录/DB 文件句柄
  // 可能滞后释放；此时 rm 会抛 EBUSY/EPERM —— 若不重试，整个 e2e 脚本在「建沙箱」这一步就崩
  // （表现为 e2e-gate 报「脚本异常（非用例失败）」，与真实用例失败混在一起难以定位）。
  // closeSandbox 已有 5 次重试，此处补齐同口径的 5 次重试 + 递增退避。
  if (existsSync(root)) {
    let removed = false;
    let lastErr = null;
    for (let i = 0; i < 5; i++) {
      try { await rm(root, { recursive: true, force: true }); removed = true; break; }
      catch (e) { lastErr = e; if (i < 4) await delay(400 * (i + 1)); }
    }
    if (!removed) {
      throw new Error(`清空旧沙箱失败（${root}）：${lastErr?.message || lastErr}（Windows 文件句柄未释放，可手动删除该目录后重试）`);
    }
  }
  await mkdir(join(root, 'data'), { recursive: true }); // 独立 data/：不复制真实 config.json/app.db（同 smoke.mjs:58）
  await cp(join(ROOT, 'run.mjs'), join(root, 'run.mjs'));
  await cp(join(ROOT, 'package.json'), join(root, 'package.json'));
  await cp(join(ROOT, 'src'), join(root, 'src'), { recursive: true });
  await cp(join(ROOT, 'public'), join(root, 'public'), { recursive: true });
  await cp(join(ROOT, 'fixture-site'), join(root, 'fixture-site'), { recursive: true });
  // node_modules：junction 链接（零复制）；失败不致命 —— 沙箱在 ROOT/data/ 下，模块解析上溯仍可命中（smoke 既有方案）
  let nodeModulesMode = 'upward-resolution';
  try { await symlink(join(ROOT, 'node_modules'), join(root, 'node_modules'), 'junction'); nodeModulesMode = 'junction'; }
  catch { /* 回退上溯解析 */ }

  const sandbox = {
    name: safeName,
    root,                          // 沙箱根目录
    dataDir: join(root, 'data'),   // 独立数据目录（app.db 于此诞生）
    dbPath: join(root, 'data', 'app.db'),
    adminPort: Number(adminPort) || DEFAULT_ADMIN_PORT,
    fixturePort: Number(fixturePort) || DEFAULT_FIXTURE_PORT,
    nodeModulesMode,
    proc: null,                    // admin 子进程
    fixture: null,                 // fixture 句柄 {url, close}
    token: null,                   // 最近一次 login 的 Bearer token（api 自动携带）
    get baseUrl() { return `http://127.0.0.1:${this.adminPort}`; },
    get fixtureUrl() { return this.fixture?.url || `http://127.0.0.1:${this.fixturePort}/`; },
    logs: [],
    tail(lines = 40) { return this.logs.join('').split('\n').slice(-lines).join('\n'); },
    startAdmin: opts => startAdmin(sandbox, opts),
    stopAdmin: opts => stopAdmin(sandbox, opts),
    startFixture: opts => startFixture(sandbox, opts),
    stopFixture: () => stopFixture(sandbox),
    request: (method, path, body, opts) => request(sandbox, method, path, body, opts),
    login: opts => login(sandbox, opts),
    close: opts => closeSandbox(sandbox, opts),
  };
  sandbox.api = {
    request: sandbox.request,
    login: sandbox.login,
    get: (path, opts) => request(sandbox, 'GET', path, undefined, opts),
    post: (path, body, opts) => request(sandbox, 'POST', path, body, opts),
  };
  current = sandbox; // 顶层便捷 API（startAdmin/stopAdmin/api…）随之绑定到最新沙箱
  return sandbox;
}

// ───────────────────────── admin 子进程 ─────────────────────────

export async function startAdmin(sandboxOrOpts, opts = {}) {
  const sandbox = sandboxOrOpts?.root ? sandboxOrOpts : current;
  if (!sandbox) throw new Error('startAdmin()：尚无沙箱，请先 await createSandbox(...) 或传入沙箱句柄');
  return startAdminImpl(sandbox, sandboxOrOpts?.root ? opts : (sandboxOrOpts || {}));
}
async function startAdminImpl(sandbox, { port, timeoutMs = READY_TIMEOUT_MS } = {}) {
  if (sandbox.proc && sandbox.proc.exitCode === null && sandbox.proc.signalCode === null) {
    throw new Error(`startAdmin()：沙箱 ${sandbox.name} 的 admin 已在运行（pid=${sandbox.proc.pid}）`);
  }
  // LLM/飞书环境变量清零 → 决策树退化、行为确定（同 smoke.mjs:68-69 零 key 全链路）
  const env = { ...process.env, LLM_API_KEY: '', LLM_BASE_URL: '', LLM_MODEL: '', FEISHU_COOKIES: '', OUTPUT_DIR: '' };
  const child = spawn(process.execPath, ['run.mjs', 'admin', '--port', String(port || sandbox.adminPort)],
    { cwd: sandbox.root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const onChunk = d => { sandbox.logs.push(String(d)); if (sandbox.logs.length > 300) sandbox.logs.shift(); };
  child.stdout.on('data', onChunk);
  child.stderr.on('data', onChunk);
  child.once('exit', () => { if (sandbox.proc === child) sandbox.proc = null; });
  sandbox.proc = child;
  // 端口就绪等待：轮询 GET / 直至 200（同 smoke.mjs:79-83）
  await pollUntil(`admin 服务就绪（${sandbox.baseUrl}/）`, timeoutMs, async () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      const e = new Error(`admin 进程提前退出（code=${child.exitCode} signal=${child.signalCode}）\n[子进程日志尾部]\n${sandbox.tail(30)}`);
      e.fatal = true; throw e;
    }
    try { const r = await fetch(sandbox.baseUrl + '/', { signal: AbortSignal.timeout(3000) }); return r.status === 200 ? true : null; }
    catch { return null; }
  }, { intervalMs: 250 });
  return child;
}

export async function stopAdmin(sandboxOrOpts, opts = {}) {
  const sandbox = sandboxOrOpts?.root ? sandboxOrOpts : current;
  if (!sandbox) throw new Error('stopAdmin()：尚无沙箱');
  return stopAdminImpl(sandbox, sandboxOrOpts?.root ? opts : (sandboxOrOpts || {}));
}
async function stopAdminImpl(sandbox, { timeoutMs = 10000 } = {}) {
  const child = sandbox.proc;
  if (!child || child.exitCode !== null || child.signalCode !== null) { sandbox.proc = null; return 'not-running'; }
  const exited = new Promise(r => child.once('exit', r));
  if (process.platform === 'win32') {
    // Windows：taskkill /T /F 杀整棵进程树（子进程可能拉起引擎/浏览器孙进程，child.kill() 只杀直接子进程，会端口残留）
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 兜底走 SIGKILL */ }
  } else {
    try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
  }
  await Promise.race([exited, delay(timeoutMs)]);
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    await Promise.race([exited, delay(3000)]);
  }
  sandbox.proc = null;
  return (child.exitCode !== null || child.signalCode !== null) ? 'stopped' : 'kill-timeout';
}

// ───────────────────────── fixture（复用 fixture-site/server.mjs，端口独立） ─────────────────────────

export async function startFixture(sandboxOrOpts, opts = {}) {
  const sandbox = sandboxOrOpts?.root ? sandboxOrOpts : current;
  if (!sandbox) throw new Error('startFixture()：尚无沙箱');
  return startFixtureImpl(sandbox, sandboxOrOpts?.root ? opts : (sandboxOrOpts || {}));
}
async function startFixtureImpl(sandbox, { port } = {}) {
  if (sandbox.fixture) return sandbox.fixture;
  // 动态 import 真实项目根的 server.mjs（startFixture({port}) 返回 {url, close}，fixture-site/server.mjs:21-42）
  const mod = await import(pathToFileURL(join(ROOT, 'fixture-site', 'server.mjs')).href);
  sandbox.fixture = await mod.startFixture({ port: port || sandbox.fixturePort });
  return sandbox.fixture;
}

export async function stopFixture(sandbox) {
  const sb = sandbox?.root ? sandbox : current;
  if (!sb?.fixture) return 'not-running';
  const f = sb.fixture; sb.fixture = null;
  await f.close();
  return 'stopped';
}

// ───────────────────────── API 辅助（login 拿 token / request 自动带 Bearer） ─────────────────────────

export async function request(sandboxOrMethod, methodOrPath, pathOrBody, bodyOrOpts, maybeOpts) {
  // 双形态：request(sandbox, method, path, body, opts) 或顶层 request(method, path, body, opts)
  const sandbox = sandboxOrMethod?.root ? sandboxOrMethod : current;
  if (!sandbox) throw new Error('request()：尚无沙箱');
  const [method, path, body, opts] = sandboxOrMethod?.root
    ? [methodOrPath, pathOrBody, bodyOrOpts, maybeOpts || {}]
    : [sandboxOrMethod, methodOrPath, pathOrBody, bodyOrOpts || {}];
  return requestImpl(sandbox, method, path, body, opts);
}
export async function requestImpl(sandbox, method, path, body, { token, timeoutMs = REQUEST_TIMEOUT_MS, baseUrl } = {}) {
  const bearer = token ?? sandbox.token; // 自动携带最近一次登录的 token（显式传 token 可覆盖）
  const wireBody = body === undefined || /^(GET|HEAD)$/i.test(method) ? undefined : JSON.stringify(body); // GET/HEAD 禁止 body
  const res = await fetch((baseUrl || sandbox.baseUrl) + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: wireBody,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json = null;
  try { json = await res.json(); } catch { /* 空体/非 JSON */ }
  return { status: res.status, json };
}

export async function login(sandboxOrOpts, opts = {}) {
  const sandbox = sandboxOrOpts?.root ? sandboxOrOpts : current;
  if (!sandbox) throw new Error('login()：尚无沙箱');
  return loginImpl(sandbox, sandboxOrOpts?.root ? opts : (sandboxOrOpts || {}));
}
async function loginImpl(sandbox, { password } = {}) {
  // 单管理员模型：唯一登录入口 POST /api/login {password}（username 字段如出现被服务端忽略）
  const body = { password: password || ADMIN_PASSWORD };
  const r = await requestImpl(sandbox, 'POST', '/api/login', body);
  const token = r.json?.token || null;
  if (r.status === 200 && token) sandbox.token = token; // 记为该沙箱默认 Bearer
  return { ...r, token };
}

// ───────────────────────── 沙箱销毁（进程 + 目录） ─────────────────────────

export async function closeSandbox(sandbox, { keepDir = false } = {}) {
  if (!sandbox?.root) throw new Error('closeSandbox()：需要沙箱句柄');
  if (current === sandbox) current = null;
  const adminState = await stopAdminImpl(sandbox).catch(e => `stopAdmin 异常：${e.message}`);
  const fixtureState = await stopFixture(sandbox).catch(e => `stopFixture 异常：${e.message}`);
  let dirState = 'kept';
  if (!keepDir) {
    // Windows 文件句柄释放可能滞后，短重试 + 递增退避（与 createSandbox 同口径）
    for (let i = 0; i < 5; i++) {
      try { await rm(sandbox.root, { recursive: true, force: true }); dirState = 'removed'; break; }
      catch (e) { if (i === 4) dirState = `remove-failed: ${e.message}`; else await delay(400 * (i + 1)); }
    }
  }
  return { admin: adminState, fixture: fixtureState, dir: dirState };
}

// ───────────────────────── 顶层便捷 API（绑定最近一次 createSandbox 的沙箱） ─────────────────────────

let current = null;
export const currentSandbox = () => current;

// ───────────────────────── 基座自测（node tests/e2e-harness.mjs 直接运行） ─────────────────────────

const STEP_PLAN = ['建沙箱', 'fixture', 'admin 启动', '登录', 'GET /api/config', '停止与清理'];
const SELFTEST_ADMIN_PORT = 18999;
const SELFTEST_FIXTURE_PORT = 18899;
const WATCHDOG_MS = 3 * 60 * 1000;

function report(steps, ok) {
  const lines = ['\n══════ e2e-harness 基座自测结果 ══════'];
  for (const s of steps) lines.push(`${s.ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${s.name}\n    ${String(s.detail).split('\n').join('\n    ')}`);
  lines.push(ok ? '\x1b[32m✓ 基座自测全部通过\x1b[0m' : '\x1b[31m✗ 基座自测存在失败项\x1b[0m');
  return lines.join('\n') + '\n';
}

export async function runSelfTest() {
  const steps = [];
  let sandbox = null;
  const step = async (name, fn) => {
    try { steps.push({ name, ok: true, detail: (await fn()) || '通过' }); }
    catch (e) { steps.push({ name, ok: false, detail: e.message + (sandbox?.proc ? `\n[admin 日志尾部]\n${sandbox.tail(30)}` : '') }); throw e; }
  };
  const watchdog = setTimeout(() => { console.error(`\n✗ 自测看门狗超时（${WATCHDOG_MS / 1000}s）\n${report(steps, false)}`); process.exit(2); }, WATCHDOG_MS);
  try {
    await step(`建沙箱：data/tmp-e2e-selftest（admin ${SELFTEST_ADMIN_PORT}/fixture ${SELFTEST_FIXTURE_PORT}）`, async () => {
      sandbox = await createSandbox({ name: 'selftest', adminPort: SELFTEST_ADMIN_PORT, fixturePort: SELFTEST_FIXTURE_PORT });
      if (!existsSync(sandbox.dataDir)) throw new Error(`沙箱 data/ 未创建：${sandbox.dataDir}`);
      return `root=${sandbox.root}，node_modules=${sandbox.nodeModulesMode}`;
    });
    await step('fixture 启动（复用 fixture-site/server.mjs，端口独立）', async () => {
      const f = await sandbox.startFixture();
      const r = await fetch(f.url, { signal: AbortSignal.timeout(5000) });
      if (r.status !== 200) throw new Error(`fixture GET / 应 200，实际 ${r.status}`);
      await r.arrayBuffer().catch(() => {});
      return f.url;
    });
    await step(`admin 启动并等待就绪（${sandbox.baseUrl}/）`, async () => {
      const child = await sandbox.startAdmin();
      if (!existsSync(sandbox.dbPath)) throw new Error(`启动后 app.db 未落沙箱：${sandbox.dbPath}（隔离失效）`);
      return `pid=${child.pid}，DB=沙箱/data/app.db ✓`;
    });
    await step(`登录拿 token（POST /api/login，默认密码 admin123）`, async () => {
      const r = await sandbox.login();
      if (r.status !== 200 || !r.token) throw new Error(`应 200 且含 token，实际 ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
      return `token=${r.token.slice(0, 8)}…（已记为沙箱默认 Bearer）`;
    });
    await step('GET /api/config（自动携带 Bearer）', async () => {
      const r = await sandbox.request('GET', '/api/config');
      if (r.status !== 200) throw new Error(`应 200，实际 ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
      if (!r.json || typeof r.json !== 'object' || Array.isArray(r.json)) throw new Error(`响应应为对象，实际 ${typeof r.json}`);
      return `200，顶层字段 ${Object.keys(r.json).length} 个：${Object.keys(r.json).slice(0, 8).join(',')}…`;
    });
    await step('停止与清理：taskkill 杀树 → 端口关闭 → 沙箱目录删除', async () => {
      const admin = await sandbox.stopAdmin();
      if (admin !== 'stopped') throw new Error(`stopAdmin 未确认退出：${admin}`);
      let portClosed = false;
      try { const r = await fetch(sandbox.baseUrl + '/', { signal: AbortSignal.timeout(2000) }); portClosed = r.status !== 200; }
      catch { portClosed = true; } // 连接拒绝 = 端口已释放
      if (!portClosed) throw new Error(`停止后 ${sandbox.baseUrl}/ 仍返回 200（端口残留）`);
      const f = await sandbox.stopFixture();
      const cleaned = await closeSandbox(sandbox); // 幂等：admin/fixture 已停，仅删目录
      if (existsSync(sandbox.root)) throw new Error(`沙箱目录未删除：${sandbox.root}（${cleaned.dir}）`);
      sandbox = null;
      return `admin=${admin}，fixture=${f}，dir=${cleaned.dir}，端口无残留 ✓`;
    });
    return { ok: true, steps };
  } catch {
    // 失败保留现场（同 smoke 纪律），但绝不留活进程
    if (sandbox) { await stopAdminImpl(sandbox).catch(() => {}); await stopFixture(sandbox).catch(() => {}); }
    return { ok: false, steps };
  } finally { clearTimeout(watchdog); }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const exitSoon = code => { setTimeout(() => process.exit(code), 3000).unref(); }; // Windows 管道下防 stdout 截断（同 smoke.mjs:400-402）
  runSelfTest().then(r => {
    const code = r.ok ? 0 : 1;
    process.stdout.write(report(r.steps, r.ok), () => process.exit(code));
    exitSoon(code);
  }).catch(e => {
    process.stderr.write(`\n\x1b[31m✗ 基座自测异常退出\x1b[0m\n${e?.stack || e}\n`, () => process.exit(1));
    exitSoon(1);
  });
}
