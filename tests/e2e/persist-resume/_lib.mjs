// 持久化与续跑域 · 共享测试库（域序号 T7，沙箱 admin=18904 / fixture=18804）
// 依赖 tests/e2e-harness.mjs：createSandbox（同名先清空 → 每脚本全新 app.db）、
// startAdmin（taskkill /T /F 硬杀即可当"崩溃"注入）、stopAdmin、login、request。
// 纪律：只打本沙箱（127.0.0.1:18904），绝不触碰 8787 生产实例；不改任何源码。
import { existsSync } from 'node:fs';
import { readdir, writeFile, appendFile, mkdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSandbox, stopAdmin, stopFixture,
} from '../../e2e-harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..', '..');
export const ADMIN_PORT = 18904;
export const FIXTURE_PORT = 18804;
export const SANDBOX_NAME = 'persist-resume';
// 日志落盘目录改为 data/tmp-e2e-results/persist-resume-logs/（data/ 已入 .gitignore，
// evidence 日志不再污染 tests/ 源码树；内容与命名保持不变）
export const LOG_DIR = join(ROOT, 'data', 'tmp-e2e-results', 'persist-resume-logs');

// ───────────────────────── 用例记录器 ─────────────────────────
// 每个用例调用 begin/end；脚本结束统一打印 CASE-RESULT JSON 行（供汇总转写）并落 evidence 日志。
const _cases = new Map();
export function beginCase(id, name, type) {
  _cases.set(id, { id, name, type, status: 'pending', evidence: [], actual: '', severity: undefined, steps: '' });
  log(`── 开始用例 ${id} ${name} [${type}] ──`);
}
export function evidence(id, text) {
  const c = _cases.get(id);
  if (c) c.evidence.push(text);
  log(`  [${id}] ${text}`);
}
export function endCase(id, status, { actual = '', severity, steps = '' } = {}) {
  const c = _cases.get(id);
  if (!c) throw new Error(`endCase(${id})：用例未 begin`);
  c.status = status; c.actual = actual; c.severity = severity; c.steps = steps;
  const mark = { pass: '✓', fail: '✗', blocked: '⊘' }[status] || '?';
  log(`${mark} 用例 ${id} → ${status}${severity ? `（severity=${severity}）` : ''}${actual ? `：${actual}` : ''}`);
}
export async function runCase(id, name, type, fn) {
  beginCase(id, name, type);
  try { const detail = await fn(); endCase(id, 'pass', { actual: detail || '' }); }
  catch (e) {
    const fail = _cases.get(id)?._fail;
    if (fail) endCase(id, 'fail', { actual: e.message, severity: fail.severity, steps: fail.steps });
    else endCase(id, 'fail', { actual: e.message, severity: 'medium', steps: '' });
  }
}
// 声明某用例的失败等级（数据丢失/崩溃/越权=high；功能不可用=medium；体验/口径=low）
export function failAs(id, severity, steps = '') {
  const c = _cases.get(id); if (c) c._fail = { severity, steps };
}
export async function blockCase(id, name, type, reason) {
  beginCase(id, name, type);
  endCase(id, 'blocked', { actual: reason });
}

// ───────────────────────── 日志落盘（evidence 保留） ─────────────────────────
let _logFile = null;
export function log(msg) {
  process.stdout.write(msg + '\n');
  if (_logFile) appendFile(_logFile, msg + '\n').catch(() => {});
}

// ───────────────────────── 断言/轮询 ─────────────────────────
export function assert(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
export const fatal = msg => { const e = new Error('断言失败：' + msg); e.fatal = true; return e; };
export const delay = ms => new Promise(r => setTimeout(r, ms));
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

// ───────────────────────── 沙箱生命周期 ─────────────────────────
// withScript：包装整脚本 —— 看门狗（8 分钟默认）超时强制杀进程退出 2；正常结束打印 CASE-RESULT 并落日志。
export async function withScript(scriptName, fn, { watchdogMs = 8 * 60 * 1000 } = {}) {
  await mkdir(LOG_DIR, { recursive: true }).catch(() => {});
  _logFile = join(LOG_DIR, `${scriptName}.log`);
  await writeFile(_logFile, `// ${scriptName} @ ${new Date().toISOString()}\n`).catch(() => {});
  const ctx = { sb: null };
  const watchdog = setTimeout(async () => {
    log(`✗ 脚本看门狗超时（${watchdogMs / 1000}s），强制清理退出`);
    if (ctx.sb) { try { await stopAdmin(ctx.sb); } catch {} try { await stopFixture(ctx.sb); } catch {} }
    printResults();
    setTimeout(() => process.exit(2), 1500).unref();
  }, watchdogMs);
  try {
    await fn(ctx);
  } finally {
    clearTimeout(watchdog);
    printResults();
  }
}
function printResults() {
  for (const c of _cases.values()) {
    const row = {
      id: c.id, name: c.name, type: c.type, status: c.status,
      ...(c.status === 'fail' ? { severity: c.severity || 'medium' } : {}),
      ...(c.steps ? { steps: c.steps } : {}),
      ...(c.actual ? { actual: c.actual } : {}),
      evidence: c.evidence.slice(0, 12).join(' || ').slice(0, 1500),
    };
    process.stdout.write(`CASE-RESULT ${JSON.stringify(row)}\n`);
  }
}

// 沙箱搭建：createSandbox（清空旧目录保全新 DB）→ fixture → admin → 管理员登录（单管理员模型）
export async function setup(ctx, { targets = true } = {}) {
  const sb = await createSandbox({ name: SANDBOX_NAME, adminPort: ADMIN_PORT, fixturePort: FIXTURE_PORT });
  ctx.sb = sb;
  log(`沙箱就绪：root=${sb.root} node_modules=${sb.nodeModulesMode}`);
  const f = await sb.startFixture();
  log(`fixture 启动：${f.url}`);
  await sb.startAdmin();
  if (!existsSync(sb.dbPath)) throw new Error(`启动后 app.db 未落沙箱（隔离失效）：${sb.dbPath}`);
  const admin = await sb.login(); // 单管理员 admin/admin123（POST /api/login 纯密码）
  if (admin.status !== 200 || !admin.token) throw new Error(`管理员登录失败：${admin.status} ${JSON.stringify(admin.json)}`);
  ctx.adminToken = admin.token;
  ctx.token = admin.token; // 单管理员模型：唯一会话 token（原多租户 tenantToken 已废弃）
  ctx.fixtureUrl = sb.fixtureUrl;
  log(`登录完成：token=${ctx.token.slice(0, 8)}…`);
  return ctx;
}

// 清理：只杀进程树，保留沙箱目录作证据（closeSandbox 的删目录能力刻意不用）
export async function teardown(ctx) {
  if (!ctx?.sb) return;
  const admin = await stopAdmin(ctx.sb).catch(e => `stopAdmin 异常：${e.message}`);
  const fixture = await stopFixture(ctx.sb).catch(e => `stopFixture 异常：${e.message}`);
  log(`清理完成：admin=${admin} fixture=${fixture}（沙箱目录保留：${ctx.sb.root}）`);
}

// ───────────────────────── 业务步骤封装 ─────────────────────────
// 提交 N 目标任务（管理员 token，POST /api/tasks）
export async function submitTask(ctx, name, urls, extra = {}) {
  const r = await ctx.sb.api.post('/api/tasks', { name, targets: urls, ...extra }, { token: ctx.token });
  if (r.status !== 200 || !r.json?.taskId) throw new Error(`POST /api/tasks 应 200 含 taskId，实际 ${r.status} ${JSON.stringify(r.json)?.slice(0, 300)}`);
  return r.json;
}
// 轮询目标状态（GET /api/tasks/:id）
export async function getTask(ctx, taskId, token) {
  const r = await ctx.sb.api.get(`/api/tasks/${taskId}`, { token: token ?? ctx.token });
  if (r.status !== 200) throw new Error(`GET /api/tasks/${taskId} 应 200，实际 ${r.status} ${JSON.stringify(r.json)?.slice(0, 200)}`);
  return r.json;
}
export const targetsOf = detail => detail?.targets || [];
export const cntStatus = (detail, st) => targetsOf(detail).filter(g => g.status === st).length;
// 等待至少 n 个目标 done
export function waitDoneAtLeast(ctx, taskId, n, timeoutMs = 180000) {
  return pollUntil(`任务 ${taskId} 至少 ${n} 目标 done`, timeoutMs, async () => {
    const d = await getTask(ctx, taskId);
    return cntStatus(d, 'done') >= n ? d : null;
  }, { intervalMs: 500 });
}
// 等待全部目标 done 且任务 completed
export function waitAllDone(ctx, taskId, expectTotal, timeoutMs = 240000) {
  return pollUntil(`任务 ${taskId} 全部 ${expectTotal} 目标 done 且 completed`, timeoutMs, async () => {
    const d = await getTask(ctx, taskId);
    if (targetsOf(d).length === expectTotal && cntStatus(d, 'done') === expectTotal && d.meta?.dbStatus === 'completed') return d;
    if (d.meta?.dbStatus === 'failed') throw fatal(`任务 ${taskId} 终态 failed（应为 completed）`);
    return null;
  }, { intervalMs: 600 });
}
// 事件快照（GET /api/tasks/:id/events?afterSeq=0）
export async function eventsOf(ctx, taskId, token) {
  const r = await ctx.sb.api.get(`/api/tasks/${taskId}/events?afterSeq=0&limit=1000`, { token: token ?? ctx.token });
  if (r.status !== 200) throw new Error(`events 应 200，实际 ${r.status}`);
  return r.json.events || [];
}
// 目标轻量快照（不重复执行断言用）
export function targetSnap(detail) {
  return targetsOf(detail).map(g => ({
    id: g.id, status: g.status, attempt: g.attempt,
    finishedAt: g.finishedAt, fetchedAt: g.result?.fetchedAt ?? null,
    integrityPassed: g.integrity?.passed ?? null, integrityJson: g.integrity ? JSON.stringify(g.integrity) : null,
    files: g.result?.files ?? null,
  }));
}
// 目录文件清单（相对路径排序拼接，对比产物是否被重写）
export async function dirListing(dir, prefix = '') {
  let ents;
  try { ents = await readdir(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of ents) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await dirListing(join(dir, e.name), rel)));
    else out.push(rel);
  }
  return out.sort();
}
// 跨强杀恢复：stopAdmin（taskkill /T /F 硬杀）→ startAdmin → 就绪
export async function crashAndRestart(ctx, label = '') {
  const t0 = Date.now();
  const st = await stopAdmin(ctx.sb);
  if (st !== 'stopped') throw new Error(`强杀 admin 未确认退出：${st}`);
  let portFree = false;
  try { const r = await fetch(`http://127.0.0.1:${ADMIN_PORT}/`, { signal: AbortSignal.timeout(1500) }); portFree = r.status !== 200; }
  catch { portFree = true; }
  if (!portFree) throw new Error('强杀后 18904 端口仍存活');
  await ctx.sb.startAdmin();
  log(`强杀→重启完成（${label}）：耗时 ${Date.now() - t0}ms，新 pid 就绪`);
  return t0;
}
