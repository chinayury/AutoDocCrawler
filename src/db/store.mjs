// 数据库门面：全项目唯一允许 import 'node:sqlite' 的模块
// 单管理员模型：无租户/工作区/角色（亦无参数模板）；任务持久化能力保留（tasks/task_targets/task_events/kv）。
// v3 账号矩阵：accounts 表（站点域名后缀 + 名称 + cookie + 启用开关），引擎渲染时经 pickAccountForHost 自动选用。
// 控制平面 data/app.db（WAL）；其他模块一律走类型化访问器，禁止直写 SQL、禁止绕过本文件触库。
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createRequire } from 'node:module';
import { DB_PATH } from '../core/paths.mjs';
import { log } from '../core/log.mjs'; // T08：凭据明文落盘一次性告警

// DB_PATH 唯一推导在 core/paths.mjs；此处 re-export 保持既有导入面（migrate 等消费方）不变
export { DB_PATH };

const sha256hex = (s) => createHash('sha256').update(String(s)).digest('hex');
const nowMs = () => Date.now();

// ===== 进程级单例 =====
let _db = null;
let _pathOverride = null; // 内部钩子：测试/引擎 dbPath 定向（须在首次 getDb 前设置）
let _migrateMod = null;
const _require = createRequire(import.meta.url); // 同步加载 migrate.mjs（避免静态环，且保持 getDb 同步语义）
function migrateMod() {
  if (!_migrateMod) _migrateMod = _require('./migrate.mjs');
  return _migrateMod;
}

// 首次打开前自动备份已有库文件（防迁移损坏）；备份失败不阻塞启动
function backupDbFile(p) {
  for (const suf of ['', '-wal', '-shm']) {
    if (!existsSync(p + suf) || existsSync(p + suf + '.bak')) continue;
    try { copyFileSync(p + suf, p + suf + '.bak'); } catch { /* 忽略 */ }
  }
}

// 打开即 WAL + 外键 + busy_timeout；支持自定义路径（默认 data/app.db，内存库传 ':memory:'）
export function openDb(path = DB_PATH) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  backupDbFile(path);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

// 进程级单例；首次调用 openDb + ensureMigrated（迁移幂等，重复调用零成本）
export function getDb() {
  if (_db) return _db;
  const db = openDb(_pathOverride ?? DB_PATH);
  _db = db; // 先占位：ensureMigrated 内部再触 getDb 不重复开库
  try {
    migrateMod().ensureMigrated(db);
    return db;
  } catch (e) {
    _db = null; // 迁移失败不缓存单例，允许下次重试；降级由调用方处理
    try { db.close(); } catch { /* 忽略 */ }
    throw e;
  }
}

/** 内部钩子（非契约）：重定向单例库路径（内存库/临时库测试、TaskManager dbPath 用），须在首次 getDb() 之前调用 */
export function setDbPath(path) {
  if (_db) throw new Error('getDb 已初始化，不能切换库路径');
  _pathOverride = path;
}

// ===== 通用原语（仅 db 包内部与 migrate 使用；其他模块一律走类型化访问器）=====
const bind = (v) => (v === undefined ? null : v === true ? 1 : v === false ? 0 : v);

export function query(sql, ...params) { return getDb().prepare(sql).all(...params.map(bind)); }
export function get(sql, ...params) { return getDb().prepare(sql).get(...params.map(bind)); }
export function run(sql, ...params) { return getDb().prepare(sql).run(...params.map(bind)); }

let txDepth = 0; // 写互斥兜底：单线程本已串行，防嵌套 BEGIN 报错
export function tx(fn) {
  const db = getDb();
  if (txDepth > 0) return fn(db);
  db.exec('BEGIN IMMEDIATE');
  txDepth++;
  try {
    const r = fn(db);
    // Q3（质量审计）：tx 回调必须是同步的——若返回 Promise，COMMIT 会在异步体完成前执行，
    // 事务语义静默失效。现有调用全为同步（侥幸正确），此处显式断言把隐性契约变成硬约束。
    if (r && typeof r.then === 'function') {
      throw new Error('store.tx 回调必须同步：async 回调会在 COMMIT 后才执行完，事务语义失效');
    }
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 忽略 */ }
    throw e;
  } finally {
    txDepth--;
  }
}

// ===== 行映射：snake_case 列 → 驼峰对象；*_json 列自动 JSON.parse =====
// finding #62：JSON 列解析失败的兜底是 null（而非保留原字符串/抛错）。
// 语义后果：调用方拿到的 result/summary/integrity 等字段「恒为对象或 null」，不会出现半截字符串被当对象用
// （normTarget 等处再经 views.jparse 二次兜底）。写入侧畸形 JSON 会在读取时静默降级为 null——
// 排查「字段莫名变空」类问题时应先查写入方是否把非 JSON 字符串塞进了 *_json 列。
const camel = (s) => s.replace(/_([a-z0-9])/g, (m, c) => c.toUpperCase());
const JSON_COLS = new Set(['params_json', 'progress_json', 'summary_json', 'result_json', 'integrity_json', 'data_json']);
const COLS = {
  sessions: ['token', 'expires_at', 'created_at'],
  tasks: ['id', 'name', 'status', 'mode', 'priority', 'params_json', 'progress_json', 'summary_json', 'error', 'output_dir', 'download_token_hash', 'download_token', 'created_at', 'started_at', 'finished_at', 'updated_at'],
  task_targets: ['id', 'task_id', 'seq', 'dedup_key', 'type', 'target', 'site_name', 'status', 'attempt', 'max_attempts', 'params_json', 'channel', 'strategy', 'output_dir', 'result_json', 'integrity_json', 'error', 'next_run_at', 'lease_owner', 'lease_expires_at', 'created_at', 'updated_at'],
};

function mapRow(table, row) {
  if (!row) return row;
  const out = {};
  for (const col of COLS[table]) {
    let v = row[col];
    let key = camel(col);
    if (JSON_COLS.has(col)) {
      key = col.replace(/_json$/, ''); // *_json 列暴露逻辑名：params/progress/summary/result/integrity/data
      if (typeof v === 'string') {
        try { v = JSON.parse(v); } catch { v = null; }
      }
    }
    out[key] = v;
  }
  return out;
}

// 白名单补丁映射（防注入）；值为 null/undefined → SET 该列为 NULL
// finding #62：null 与 undefined 的区分是刻意的——`{ error: undefined }` 表示「本次不提供该字段」（key in patch
// 仍为 true，但 bind 会把 undefined 归一为 NULL 落库，即显式清空）；而调用方想「完全不碰该列」时根本不应
// 把 key 放进 patch（`!(key in patch) continue` 已经挡住）。对象值经 JSON.stringify 后入库（*_json 列），
// 字符串原样入库（兼容已序列化的调用方）。
function applyPatch(patch, map, sets, args) {
  for (const [key, col] of Object.entries(map)) {
    if (!(key in patch)) continue;
    let v = patch[key];
    if (JSON_COLS.has(col) && v !== null && v !== undefined && typeof v !== 'string') v = JSON.stringify(v);
    sets.push(`${col} = ?`);
    args.push(bind(v));
  }
  return sets.length > 0;
}

function insertRow(table, cols) {
  const keys = Object.keys(cols);
  return run(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map(k => bind(cols[k])));
}

function requireRow(table, id) {
  const row = get(`SELECT * FROM ${table} WHERE id = ?`, id);
  if (!row) throw new Error(`${table} 行不存在: ${id}`);
  return row;
}

// ===== sessions 会话（单管理员 token；重启可存活）=====
// T08（原 F-54 备注，冻结用例已随本卡同步迁移）：sessions.token 以 sha256 摘要入库（主键=摘要），
// 明文 token 只存在于登录响应与内存——拿到 data/app.db 读能力不再直接获得可用会话。
// 入库形态 64 位 hex；存量明文行由 migrate s5 一次性吊销（旧明文与新摘要同为 64hex 不可逆判别，
// 误判双哈希比强制重登更危险）。auth.mjs 全链路零改动（createSession/getSession 透明收口在本层）。
export function createSession(token, expiresAt) {
  if (!token) throw new Error('createSession: token 不能为空');
  const t = nowMs();
  const exp = expiresAt ?? (t + 24 * 3600 * 1000); // 缺省 24h
  run('INSERT INTO sessions (token, expires_at, created_at) VALUES (?,?,?)', sha256hex(token), exp, t);
  return { token: String(token), expiresAt: exp, createdAt: t };
}
export function getSession(token) {
  if (!token) return null;
  const key = sha256hex(token);
  const row = get('SELECT * FROM sessions WHERE token = ?', key);
  if (!row) return null;
  if (row.expires_at <= nowMs()) { run('DELETE FROM sessions WHERE token = ?', key); return null; } // 过期即删
  return mapRow('sessions', row);
}
export function deleteSession(token) { return token ? run('DELETE FROM sessions WHERE token = ?', sha256hex(token)).changes : 0; }
export function deleteExpiredSessions({ now = nowMs() } = {}) {
  return run('DELETE FROM sessions WHERE expires_at <= ?', now).changes;
}
// C-4（F-61 服务侧配套原语）：清空全部会话并返回删除行数——管理员改密后由路由层调用，吊销全部既有 token
export function deleteAllSessions() {
  return run('DELETE FROM sessions').changes;
}

// ===== tasks 任务 =====
export function createTask({ name, mode, priority = 0, params = {}, outputDir, downloadToken = null }) {
  const id = Date.now().toString(36) + randomBytes(3).toString('hex'); // 兼容 server/adminServer 旧 jobId 形态
  const t = nowMs();
  insertRow('tasks', {
    id, name, status: 'queued', mode,
    priority: priority ?? 0, params_json: JSON.stringify(params ?? {}), progress_json: '{}', summary_json: '{}',
    error: null, output_dir: outputDir,
    download_token_hash: downloadToken ? sha256hex(downloadToken) : null, download_token: downloadToken ?? null,
    created_at: t, started_at: null, finished_at: null, updated_at: t,
  });
  return getTask(id);
}
export function getTask(id) { return mapRow('tasks', get('SELECT * FROM tasks WHERE id = ?', id)); }
// A-29（borrow:F2 的 B 侧依赖，路由侧为 B-14）：可选过滤/排序参数。
//   name/target：LIKE 子串过滤（参数绑定 + ESCAPE 转义 %/_/\ 防注入与通配符放大；target 经 EXISTS
//   子查询过滤 task_targets.target）；sort：白名单 started_at/created_at（DESC 恒定，缺省 created_at
//   与旧行为逐字一致）。零参调用行为不变（where 空 + created_at DESC）。
const TASK_SORT_COLS = new Map([['created_at', 'created_at'], ['started_at', 'started_at']]);
function escapeLike(s) { return String(s).replace(/[\\%_]/g, ch => '\\' + ch); }
export function listTasks({ status, name, target, sort, limit = 50, offset = 0 } = {}) {
  const where = [], args = [];
  if (status !== undefined) { where.push('status = ?'); args.push(status); }
  const nameLike = name === undefined || name === null ? '' : String(name).trim();
  if (nameLike) { where.push(`name LIKE ? ESCAPE '\\'`); args.push(`%${escapeLike(nameLike)}%`); }
  const targetLike = target === undefined || target === null ? '' : String(target).trim();
  if (targetLike) {
    where.push(`EXISTS (SELECT 1 FROM task_targets tt WHERE tt.task_id = tasks.id AND tt.target LIKE ? ESCAPE '\\')`);
    args.push(`%${escapeLike(targetLike)}%`);
  }
  const sortCol = TASK_SORT_COLS.get(String(sort || '').trim().toLowerCase()) || 'created_at'; // 白名单外回落缺省列
  const W = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = get(`SELECT COUNT(*) AS c FROM tasks${W}`, ...args).c;
  const rows = query(`SELECT * FROM tasks${W} ORDER BY ${sortCol} DESC, id DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  return { tasks: rows.map(r => mapRow('tasks', r)), total };
}
// patch 白名单（驼峰自动映射列）；值为 null → SET 该列为 NULL（清空语义）
const TASK_PATCH = {
  status: 'status', name: 'name', priority: 'priority', params: 'params_json', progress: 'progress_json',
  summary: 'summary_json', error: 'error', downloadToken: 'download_token', downloadTokenHash: 'download_token_hash',
  startedAt: 'started_at', finishedAt: 'finished_at', outputDir: 'output_dir',
};
// 任务行更新。patch.whereStatuses 为可选的状态前置条件（P2 修复 2026-10-15 收口三轮）：
// 「终态复活」类路径（refetchTarget / 周期 sweep / resume 把 completed/failed/interrupted 翻回 queued）
// 原来是「读任务行 → 判终态 → updateTask」的非原子序列，与 cancel 并发时 last-writer-wins——
// cancel 的 canceled 写后到、复活写后落地，任务被翻回 queued 且 sweep 还会清掉协停标志，
// 被取消的任务真实重跑并收敛 completed。带上状态条件后，UPDATE 只在行仍处于预期状态时生效，
// 竞态下天然只允许一方成功（changes===0 即对方先写了，调用方可据此放弃复活）。
export function updateTask(id, patch = {}) {
  let p = patch;
  const whereStatuses = Array.isArray(p.whereStatuses) ? p.whereStatuses.map(String) : null;
  if (whereStatuses) { p = { ...p }; delete p.whereStatuses; }
  if (p.downloadToken !== undefined && p.downloadTokenHash === undefined) {
    // 双轨一致：明文 token 更新时自动重算哈希（null → 两者皆清空）
    p = { ...p, downloadTokenHash: p.downloadToken === null ? null : sha256hex(p.downloadToken) };
  }
  const sets = [], args = [];
  applyPatch(p, TASK_PATCH, sets, args);
  const cond = whereStatuses && whereStatuses.length
    ? ` AND status IN (${whereStatuses.map(() => '?').join(',')})` : '';
  const condArgs = whereStatuses && whereStatuses.length ? whereStatuses : [];
  if (sets.length) {
    const r = run(`UPDATE tasks SET ${sets.join(', ')}, updated_at = ? WHERE id = ?${cond}`, ...args, nowMs(), id, ...condArgs);
    if (!r.changes) {
      // 区分「行不存在」与「状态条件不满足」：后者是竞态下的正常结果，不该抛错惊动调用方
      if (whereStatuses && whereStatuses.length) {
        const cur = get(`SELECT status FROM tasks WHERE id = ?`, id);
        if (cur) return null; // 行在但状态已被他人改掉：如实回报未生效
      }
      throw new Error('tasks 行不存在: ' + id);
    }
  } else {
    if (whereStatuses && whereStatuses.length) {
      const cur = get(`SELECT status FROM tasks WHERE id = ?`, id);
      if (cur && !whereStatuses.includes(String(cur.status))) return null;
    }
    requireRow('tasks', id);
  }
  return getTask(id);
}
export function countTasks({ status } = {}) {
  const where = [], args = [];
  if (status !== undefined) { where.push('status = ?'); args.push(status); }
  const W = where.length ? ' WHERE ' + where.join(' AND ') : '';
  return get(`SELECT COUNT(*) AS c FROM tasks${W}`, ...args).c;
}

// C-3（F-06 数据侧配套）：目标计数聚合访问器——引擎 #refreshStats 以单条 SQL COUNT 取代「listTargets 全量拉行
// 后应用层遍历计数」。status/taskId 均可选；都不传返回全表目标数。返回 number。
export function countTargets({ status, taskId } = {}) {
  const where = [], args = [];
  if (status !== undefined && status !== null) { where.push('status = ?'); args.push(status); }
  if (taskId !== undefined && taskId !== null) { where.push('task_id = ?'); args.push(taskId); }
  const W = where.length ? ' WHERE ' + where.join(' AND ') : '';
  return get(`SELECT COUNT(*) AS c FROM task_targets${W}`, ...args).c;
}

// ===== task_targets 目标 =====
export function createTarget({ taskId, seq, type, target, siteName = null, dedupKey, params = {}, maxAttempts = 3 }) {
  const id = 'g' + randomBytes(6).toString('hex');
  const t = nowMs();
  // 未终态撞键由部分唯一索引 uq_targets_inflight 拒绝（抛 SqliteError，调用方 engine/manager submit 捕获记 skipped）
  insertRow('task_targets', {
    id, task_id: taskId, seq, dedup_key: dedupKey, type, target, site_name: siteName,
    status: 'pending', attempt: 0, max_attempts: maxAttempts ?? 3, params_json: JSON.stringify(params ?? {}),
    channel: null, strategy: null, output_dir: null, result_json: null, integrity_json: null, error: null,
    next_run_at: null, lease_owner: null, lease_expires_at: null, created_at: t, updated_at: t,
  });
  return getTarget(id);
}
export function getTarget(id) { return mapRow('task_targets', get('SELECT * FROM task_targets WHERE id = ?', id)); }
export function listTargets(taskId) { return query('SELECT * FROM task_targets WHERE task_id = ? ORDER BY seq ASC', taskId).map(r => mapRow('task_targets', r)); }
const TARGET_PATCH = {
  status: 'status', attempt: 'attempt', params: 'params_json', channel: 'channel', strategy: 'strategy',
  result: 'result_json', integrity: 'integrity_json', error: 'error', nextRunAt: 'next_run_at',
  leaseOwner: 'lease_owner', leaseExpiresAt: 'lease_expires_at', siteName: 'site_name', outputDir: 'output_dir',
};
// 目标行更新。patch.whereStatuses / patch.whereLeaseOwner 为可选前置条件（与 updateTask.whereStatuses 同口径）：
// 带条件时 UPDATE 仅当行仍满足条件才生效——changes===0 且行仍存在 → 返回 null（条件未满足，如实回报未生效）。
// 供租约丢失/并发接管场景下的条件写：失去租约的 worker 不得覆盖新持有者的状态。不带条件时与旧行为逐字一致。
export function updateTarget(id, patch = {}) {
  let p = patch;
  const whereStatuses = Array.isArray(p.whereStatuses) ? p.whereStatuses.map(String) : null;
  const hasLeaseCond = Object.prototype.hasOwnProperty.call(p, 'whereLeaseOwner');
  const whereLeaseOwner = hasLeaseCond ? p.whereLeaseOwner : undefined;
  if (whereStatuses || hasLeaseCond) {
    p = { ...p };
    if (whereStatuses) delete p.whereStatuses;
    if (hasLeaseCond) delete p.whereLeaseOwner;
  }
  const sets = [], args = [];
  applyPatch(p, TARGET_PATCH, sets, args);
  const conds = [], condArgs = [];
  if (whereStatuses && whereStatuses.length) {
    conds.push(`status IN (${whereStatuses.map(() => '?').join(',')})`);
    condArgs.push(...whereStatuses);
  }
  if (hasLeaseCond) {
    if (whereLeaseOwner === null) conds.push('lease_owner IS NULL');
    else { conds.push('lease_owner = ?'); condArgs.push(whereLeaseOwner); }
  }
  if (sets.length) {
    const cond = conds.length ? ` AND ${conds.join(' AND ')}` : '';
    const r = run(`UPDATE task_targets SET ${sets.join(', ')}, updated_at = ? WHERE id = ?${cond}`, ...args, nowMs(), id, ...condArgs);
    if (!r.changes) {
      if (conds.length) { // 区分「行不存在」与「前置条件不满足」：后者是并发接管下的正常结果，不该抛错惊动调用方
        const cur = get('SELECT id FROM task_targets WHERE id = ?', id);
        if (cur) return null;
      }
      throw new Error('task_targets 行不存在: ' + id);
    }
  } else {
    if (conds.length) {
      const cur = get('SELECT * FROM task_targets WHERE id = ?', id);
      if (!cur) throw new Error('task_targets 行不存在: ' + id);
      const row = mapRow('task_targets', cur);
      if (whereStatuses && whereStatuses.length && !whereStatuses.includes(String(row.status))) return null;
      if (hasLeaseCond && (row.leaseOwner ?? null) !== (whereLeaseOwner ?? null)) return null;
    } else requireRow('task_targets', id);
  }
  return getTarget(id);
}
// 原子领取：租约防重复执行。WHERE id AND status='pending' 的 changes===1 才算领到
// F-04 数据侧（契约 C-4）：持「活跃租约」的行不领取——防 refetchTarget 把 running 目标置回 pending
// （engine/manager 该路径不清租约）后被本函数立即领取、与原执行体并发双跑。已知代价：目标失败重试路径
// （engine/manager #handleTargetError 置回 pending 亦未清租约）会在租约到期（≤ leaseMs）后才被领取；
// 引擎侧重试/续跑路径改为「置 pending 同时清租约」后，该延迟即消失（跨域约定，交联调阶段收口）。
// P1 修复（2026-10-15 收口三轮）skipTaskIds：原实现全局 LIMIT 1 只取排序最前的一行，而 #admission
// 的「任务执行并发上限」是领取之后的二审——领先任务只要有 ≥4 个 pending 行，每轮被选中的都是它的行、
// 被拒后 #defer 推迟 1000ms，稳态下它永远有行可被选中，后续任务的目标永不领取（多任务饿死，
// 默认参数下第二个任务可被拖数小时，与引擎「多任务互不阻塞」的设计契约相反）。调用方（runLoop）
// 在同一轮内把「已达执行上限的任务」加入 skip 列表重试，从而继续看后续任务的行。
export function claimTarget({ workerId, leaseMs, skipTaskIds = [] }) {
  const t = nowMs();
  const skip = [...new Set((Array.isArray(skipTaskIds) ? skipTaskIds : []).map(String).filter(Boolean))];
  // 空集合不能写成 IN ()（SQL 语法错误）；用 1=1 占位保持单条 SQL 形态
  const skipSql = skip.length ? `AND t.task_id NOT IN (${skip.map(() => '?').join(',')})` : '';
  const skipArgs = skip.length ? skip : [];
  return tx(() => {
    const tried = new Set();
    for (let i = 0; i < 10; i++) {
      const row = get(
        `SELECT t.* FROM task_targets t JOIN tasks k ON k.id = t.task_id
         WHERE t.status = 'pending' AND (t.next_run_at IS NULL OR t.next_run_at <= ?) AND k.status IN ('queued','running')
           AND (t.lease_owner IS NULL OR t.lease_expires_at IS NULL OR t.lease_expires_at <= ?)
           ${skipSql}
         ORDER BY k.priority DESC, k.created_at ASC, t.seq ASC LIMIT 1`, t, t, ...skipArgs);
      if (!row || tried.has(row.id)) return null;
      tried.add(row.id);
      const r = run(
        `UPDATE task_targets SET status = 'running', lease_owner = ?, lease_expires_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`, workerId, t + leaseMs, t, row.id);
      if (r.changes === 1) {
        const target = mapRow('task_targets', row);
        target.status = 'running';
        target.leaseOwner = workerId;
        target.leaseExpiresAt = t + leaseMs;
        return target;
      }
    }
    return null;
  });
}
export function renewLease(targetId, workerId, leaseMs) {
  const t = nowMs();
  return run(`UPDATE task_targets SET lease_expires_at = ?, updated_at = ?
              WHERE id = ? AND lease_owner = ? AND status = 'running'`, t + leaseMs, t, targetId, workerId).changes > 0;
}
export function findInFlightDedup(dedupKey) {
  return mapRow('task_targets', get(
    `SELECT * FROM task_targets WHERE dedup_key = ? AND status IN ('pending','running','interrupted') LIMIT 1`,
    dedupKey));
}
export function releaseLease(targetId) {
  run('UPDATE task_targets SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?', nowMs(), targetId);
}

// T09（启动对账僵尸租约批量回收）：单条带条件 SQL 一次取齐「持租约且父任务处于指定状态」的目标行。
// 原 reconcileOnStartup 逐任务 listTargets 全量拉行再应用层过滤（任务量大时启动开销 O(任务数×全行)），
// 本访问器按 lease_owner/lease_expires_at 非空过滤并 JOIN 任务状态，开销降为 O(持租约行数)。
// 行为等价口径：与旧过滤一致——父任务状态默认 running/queued/interrupted（对账域），行持任一租约字段即命中。
export function listLeasedTargets({ taskStatuses = ['running', 'queued', 'interrupted'], limit = 10000 } = {}) {
  const sts = (Array.isArray(taskStatuses) ? taskStatuses : []).map(String).filter(Boolean);
  const W = sts.length ? ` AND k.status IN (${sts.map(() => '?').join(',')})` : '';
  return query(
    `SELECT t.* FROM task_targets t JOIN tasks k ON k.id = t.task_id
     WHERE (t.lease_owner IS NOT NULL OR t.lease_expires_at IS NOT NULL)${W}
     ORDER BY t.task_id ASC, t.seq ASC LIMIT ?`,
    ...sts, Math.max(1, Number(limit) || 10000),
  ).map(r => mapRow('task_targets', r));
}

// 周期重新归档（A5）：到期待重跑的目标。判定口径——status='done' 且 next_run_at 非空且已到期。
// 「done 且 next_run_at 非空」是 manager 在目标完成时写入下次归档时刻形成的唯一信号（其他路径
// 改写 done 行时都不写 next_run_at），故无需再 JOIN params_json 做字符串匹配——那既脆弱又漏判。
// 不含 canceled 任务（取消是显式终止意图，finding #23 语义：周期归档不得复活已取消任务）。
export function listDueRearchiveTargets(now = Date.now(), limit = 50) {
  return query(
    `SELECT t.* FROM task_targets t JOIN tasks k ON k.id = t.task_id
     WHERE t.status = 'done' AND t.next_run_at IS NOT NULL AND t.next_run_at <= ?
       AND k.status <> 'canceled'
     ORDER BY t.next_run_at ASC LIMIT ?`, now, Math.max(1, Number(limit) || 50)).map(r => mapRow('task_targets', r));
}

// 终态词表（与 engine/manager 的 TASK_TERMINAL/TARGET_TERMINAL 同义；为免 import 环各自持有，改词表须两处同步）
const TASK_TERMINAL_STATUSES = ['completed', 'failed', 'canceled', 'interrupted'];
const TARGET_TERMINAL_STATUSES = ['done', 'failed', 'skipped', 'canceled'];
// 目标终态 + 任务收敛原子提交：同一事务内先写目标 patch，再判定「该任务全部目标是否均已
// 终态」，是则就地收敛任务行（全败→failed，否则 completed；finishedAt/summary 同事务落库）。
// 消除「目标已 done/failed、任务仍 running」的跨行读窗口——该窗口约数十毫秒（逐写独立 fsync 事务叠加），
// 300ms 级轮询方（pollUntil→dbStatus 断言）可观测并误判。summary 由调用方传入聚合回调
// （冻结公式在 engine/manager #buildSummary，本层只提供事务边界）；任务已终态或未全终态时幂等跳过任务写。
// 返回 { target, taskFinished, status?, failed?, total? }；taskFinished=true 表示本调用完成了任务收敛。
export function finishTargetAndTask({ targetId, taskId, targetPatch = {}, buildSummary } = {}) {
  return tx(() => {
    const target = updateTarget(targetId, targetPatch);
    // 条件写未生效（targetPatch 带 whereLeaseOwner/whereStatuses 且行已被并发接管/改写）：不写目标也不收敛任务，
    // 如实回报 conditionFailed——由新持有者完成收敛
    if (!target) return { target: null, taskFinished: false, total: 0, conditionFailed: true };
    const rows = listTargets(taskId);
    const ret = { target, taskFinished: false, total: rows.length };
    // P2 修复（2026-10-15 收口三轮）：空目标行集合时不收敛。原实现 `failed === rows.length` 在
    // rows=[] 时恒真（0===0）→ 判 'failed'，而 manager 的 #judgeTerminalFromRows 同场景判 'completed'
    // （rows.length===0 → 'completed'）——两个收敛层对同一状态给出相反答案。空行发生在
    // clearTaskData 维护清理与在跑目标竞态时，此时把判定交回 manager（它掌握合成 skipped 条目等
    // 更多上下文），store 不越权决定「没有目标任务算成功还是失败」。
    if (rows.length === 0) return ret;
    if (!rows.every(r => TARGET_TERMINAL_STATUSES.includes(r.status))) return ret;
    const task = getTask(taskId);
    if (TASK_TERMINAL_STATUSES.includes(task.status)) return ret;
    const failed = rows.filter(r => r.status === 'failed').length;
    const status = failed === rows.length ? 'failed' : 'completed';
    const summary = typeof buildSummary === 'function' ? buildSummary(rows) : {};
    updateTask(taskId, { status, finishedAt: nowMs(), summary });
    return { ...ret, taskFinished: true, status, failed };
  });
}
// 批量对账（唯一入口）：任务/目标状态改写 + 批量清租约 + updated_at；幂等（WHERE 已排除终态）
export function markStaleRuns({ fromTaskStatuses = ['running', 'queued'], toStatus = 'interrupted', now = Date.now() } = {}) {
  const from = fromTaskStatuses?.length ? fromTaskStatuses : ['running', 'queued'];
  const ph = from.map(() => '?').join(',');
  return tx(() => {
    const rows = query(`SELECT id FROM tasks WHERE status IN (${ph})`, ...from);
    const tasks = run(`UPDATE tasks SET status = ?, updated_at = ? WHERE status IN (${ph})`, toStatus, now, ...from).changes;
    let targets = 0;
    if (rows.length) {
      const ph2 = rows.map(() => '?').join(',');
      targets = run(
        `UPDATE task_targets SET status = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE status IN ('pending','running') AND task_id IN (${ph2})`, toStatus, now, ...rows.map(r => r.id)).changes;
    }
    return { tasks, targets };
  });
}

// A-12：data_json 序列化容错——ev.data 含循环引用/BigInt 等不可序列化值时 JSON.stringify 抛错，
// 原实现在 tx 内抛出会回滚整个批事务、EventBuffer.flush 把整批丢弃并计 dropped（一条坏数据放大成
// 整批丢失）。push/入库前 safe-stringify：失败降级为 {"error":"unserializable"} 占位，坏条目仍入库
//（data 形状失真但可观测），同批其余事件不受影响。
function safeStringifyData(v) {
  if (v === undefined || v === null) return null;
  try { return JSON.stringify(v); } catch { return JSON.stringify({ error: 'unserializable' }); }
}

// ===== task_events 追加型事件日志 =====
// F-41 写热点治理：seq 由「每任务每批一次 SELECT MAX + 批内内存递增」产生（原实现逐条 SELECT MAX(seq)+1，
// 100 条/批即 ~200 条语句 → 现为 1 次查询 + N 条 INSERT）；单线程 + 同一事务内写入，内存计数与库内 MAX 严格一致。
// 裁剪低频化：复用批内 MAX 值且仅当裁剪水位推进（m-KEEP 超过上次裁剪点）才发 DELETE——原实现每 flush 逐任务
// 必查必删，0 命中的 DELETE 亦属写放大。KEEP 与原口径一致（每任务保留最近 5000 条）。
const EVENTS_KEEP = 5000;
const _eventsTrimAt = new Map(); // taskId → 已裁剪水位 seq（进程内存；重启后首个超限批至多多发一次幂等 DELETE）
export function appendEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return 0;
  return tx(() => {
    let firstSeq = 0;
    const maxSeq = new Map(); // taskId → 本批写入后的最新 seq（每任务每批仅查库一次）
    for (const ev of events) {
      if (!ev || !ev.taskId) continue; // 无任务上下文的日志不入库
      const seq = (maxSeq.has(ev.taskId) ? maxSeq.get(ev.taskId)
        : get('SELECT COALESCE(MAX(seq), 0) AS m FROM task_events WHERE task_id = ?', ev.taskId).m) + 1;
      maxSeq.set(ev.taskId, seq);
      if (!firstSeq) firstSeq = seq;
      run('INSERT INTO task_events (task_id, target_id, seq, level, msg, ts, data_json) VALUES (?,?,?,?,?,?,?)',
        ev.taskId, ev.targetId ?? null, seq, ev.level ?? 'info', String(ev.msg ?? ''), ev.ts ?? nowMs(),
        safeStringifyData(ev.data));
    }
    for (const [tid, m] of maxSeq) {
      const cut = m - EVENTS_KEEP;
      if (cut > 0 && cut > (_eventsTrimAt.get(tid) ?? 0)) {
        run('DELETE FROM task_events WHERE task_id = ? AND seq <= ?', tid, cut);
        _eventsTrimAt.set(tid, cut);
      }
    }
    return firstSeq;
  });
}
export function listEvents(taskId, afterSeq = 0, limit = 500) {
  const rows = query('SELECT * FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?', taskId, afterSeq, limit);
  const m = get('SELECT MAX(seq) AS m FROM task_events WHERE task_id = ?', taskId).m;
  const parse = (s) => { if (typeof s !== 'string') return null; try { return JSON.parse(s); } catch { return null; } };
  return {
    events: rows.map(r => ({ seq: r.seq, level: r.level, msg: r.msg, ts: r.ts, targetId: r.target_id, data: parse(r.data_json) })),
    lastSeq: m ?? 0,
  };
}

// ===== kv 通用键值（迁移标记/游标/杂项）=====
export function kvGet(key, fallback = null) {
  const row = get('SELECT v FROM kv WHERE k = ?', key);
  if (!row) return fallback;
  try { return JSON.parse(row.v); } catch { return fallback; } // 坏 JSON 返回 fallback
}
export function kvSet(key, value) {
  run('INSERT INTO kv (k, v, updated_at) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at',
    key, JSON.stringify(value ?? null), nowMs());
}

// ===== accounts 账号矩阵（v3）：站点域名后缀 + 名称 + cookie 串 + 启用开关 =====
// 管理面：adminServer /api/accounts* 增删改查；引擎面：recon.fetchHtmlRendered 渲染前经
// pickAccountForHost 自动选用命中站点的启用账号（last_used_at 最旧者优先 → 天然轮换），命中后调 touchAccount 记账。
//
// F-53 数据侧（敏感列加密落盘）：accounts.cookies 以 AES-256-GCM 加密存储（零新增依赖，node:crypto 内置）。
//   密钥来源：环境变量 DC_CREDENTIAL_KEY（任意非空字符串 → sha256 → 32B 密钥）；未设置 → 明文落盘（现状行为零变化）。
//   存储形态：明文（存量行/未启用加密）| 'enc:v1:<iv b64>:<tag b64>:<ct b64>'（启用加密后的写入形态）。
//   读取侧统一经 decryptSecret：存量明文原样返回；密文在缺 key/key 不匹配/数据损坏时返回空串（宁缺勿假，不抛错）。
//   写入侧统一经 encryptSecret：启用加密后任何一次 INSERT/UPDATE 即把明文改写为密文（存量行随编辑自然收敛为密文）。
//   密钥轮换/丢失：换 key 后旧密文不可解（读为空串），需在面板重新录入 cookie。config.json 侧的
//   llmApiKey/feishuCookies 加密归服务层（configStore），两侧互不依赖。
const CRED_ENC_PREFIX = 'enc:v1:';
function credKey() {
  const raw = process.env.DC_CREDENTIAL_KEY;
  if (!raw) return null;
  return createHash('sha256').update(String(raw)).digest(); // 任意长度口令 → 32B AES-256 密钥
}
// A-07：导出 encryptSecret——migrate.mjs 的 v3 种子写入（config.feishuCookies → accounts）此前绕过本层
// 直插明文，配置了 DC_CREDENTIAL_KEY 的部署经 v2→v3 迁移后种子行仍是明文。种子路径改走本函数与
// createAccount/updateAccount 同一加密口径（读侧 decryptSecret 不变，密文缺 key 返回空串语义一致）。
// T08：未配置密钥时补与 configStore.warnPlaintextSecrets 同款的一次性明文告警（原 store 侧完全静默），
// 提示文案与 configStore 侧对齐（统一『data/ 属凭据级资产』口径），只提示键名绝不打印值。
let credPlaintextWarned = false;
function warnPlaintextCredentialAtRest() {
  if (credPlaintextWarned) return;
  credPlaintextWarned = true;
  try { log.warn('DC_CREDENTIAL_KEY 未设置：accounts.cookies 等凭据将以明文写入 data/app.db（建议设置该环境变量启用 AES-256-GCM 静态加密；data/ 目录属凭据级资产，请按凭据资产管理——权限收紧、不进版本库/备份外发）'); } catch { /* log 不可用不致命 */ }
}
export function encryptSecret(plain) {
  const s = String(plain ?? '');
  if (!s) return s;
  const key = credKey();
  if (!key) { // 未配置密钥：明文落盘（现状行为不变）+ 一次性告警
    warnPlaintextCredentialAtRest();
    return s;
  }
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
    return CRED_ENC_PREFIX + [iv.toString('base64'), cipher.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
  } catch { return s; } // 加密失败（不应发生）：回退明文，不阻塞账号写入
}
function decryptSecret(stored) {
  const s = String(stored ?? '');
  if (!s.startsWith(CRED_ENC_PREFIX)) return s; // 明文（未启用加密或存量行）
  const key = credKey();
  if (!key) return ''; // 密文但当前未配置密钥：不可解，按空处理
  try {
    const [ivB, tagB, ctB] = s.slice(CRED_ENC_PREFIX.length).split(':');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ctB, 'base64')), decipher.final()]).toString('utf8');
  } catch { return ''; } // key 不匹配/数据损坏 → 空串
}

function mapAccount(row) {
  if (!row) return row;
  return {
    id: row.id, name: row.name, site: row.site, cookies: decryptSecret(row.cookies),
    enabled: row.enabled == null ? true : Boolean(row.enabled), // DEFAULT 1；NULL 视同启用
    // P16（borrow:crawlee Session 状态机）：健康度快照字段（旧库列缺失时 COALESCE 由 SQL 侧兜底，
    // 读侧对 undefined 双保险归零/置 null）
    errorScore: Number(row.error_score ?? 0) || 0,
    retiredAt: row.retired_at ?? null,
    lastUsedAt: row.last_used_at ?? null, createdAt: row.created_at ?? null,
  };
}
export function getAccount(id) { return mapAccount(get('SELECT * FROM accounts WHERE id = ?', id)); }
// 按 createdAt 倒序（同毫秒以 id 兜底稳定序）——GET /api/accounts 契约序
// A-30（borrow:F3 的 B 侧依赖，路由侧为 B-15）：分页。
//   零参调用保持旧行为（全量数组返回，现有调用方 accounts.routes/feishu.routes/feishuService 零回归）；
//   传 {limit,offset} 时按页切片返回数组；需要 total 的调用方用 listAccountsPage（返回 {accounts,total}）。
export function listAccounts(opts = {}) {
  const hasPage = opts && (opts.limit !== undefined || opts.offset !== undefined);
  if (!hasPage) return query('SELECT * FROM accounts ORDER BY created_at DESC, id DESC').map(mapAccount);
  const limit = Math.max(1, Number(opts.limit) || 50);
  const offset = Math.max(0, Number(opts.offset) || 0);
  return query('SELECT * FROM accounts ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?', limit, offset).map(mapAccount);
}
export function listAccountsPage({ limit = 50, offset = 0 } = {}) {
  const total = get('SELECT COUNT(*) AS c FROM accounts').c;
  const rows = query('SELECT * FROM accounts ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
    Math.max(1, Number(limit) || 50), Math.max(0, Number(offset) || 0));
  return { accounts: rows.map(mapAccount), total };
}
export function createAccount({ name, site, cookies = '' } = {}) {
  const nm = String(name ?? '').trim();
  const st = String(site ?? '').trim();
  if (!nm) throw new Error('createAccount: name 不能为空');
  if (!st) throw new Error('createAccount: site 不能为空');
  const id = 'acc' + randomBytes(6).toString('hex');
  insertRow('accounts', { id, name: nm, site: st, cookies: encryptSecret(String(cookies ?? '')), enabled: 1, last_used_at: null, created_at: nowMs(), error_score: 0, retired_at: null });
  return getAccount(id);
}
// patch 白名单（防注入）；name/site 提供即须非空（拒绝清空）；cookies 可空串（F-53：入库前经 encryptSecret）；enabled 宽进严出（true/1/'1'→1，其余→0）
const ACCOUNT_PATCH_KEYS = ['name', 'site', 'cookies', 'enabled'];
export function updateAccount(id, patch = {}) {
  const sets = [], args = [];
  for (const key of ACCOUNT_PATCH_KEYS) {
    if (!patch || !(key in patch)) continue;
    let v = patch[key];
    if (key === 'name' || key === 'site') {
      v = String(v ?? '').trim();
      if (!v) throw new Error(`updateAccount: ${key} 不能为空`);
    } else if (key === 'cookies') {
      v = encryptSecret(String(v ?? ''));
    } else {
      v = (v === true || v === 1 || v === '1') ? 1 : 0;
    }
    sets.push(`${key} = ?`);
    args.push(v);
  }
  if (sets.length) {
    const r = run(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`, ...args, id);
    if (!r.changes) throw new Error('accounts 行不存在: ' + id);
  } else requireRow('accounts', id);
  return getAccount(id);
}
export function deleteAccount(id) { return run('DELETE FROM accounts WHERE id = ?', id).changes; }
// 轮换记账：引擎确认选用某账号后调用（更新 last_used_at=now；行不存在返回 false，不抛）
export function touchAccount(id) { return run('UPDATE accounts SET last_used_at = ? WHERE id = ?', nowMs(), id).changes > 0; }

// ===== P16（borrow:crawlee Session 状态机）账号健康度计分：成功自愈 / 失败计分 / retire 终态 =====
// maxErrorScore 对齐 crawlee session 默认 3：error_score ≥ 阈值的账号视为 blocked，pickAccountForHost
// 不再选用（retired 为终态永不再用；score 超限未显式 retire 的行同样被选面排除，调用方按 crawlee 语义
// 在 noteBad 达阈值时接 noteRetire 落终态）。error_score 用 REAL（noteGood 按 -0.5 衰减，SQLite 动态类型）。
export const ACCOUNT_MAX_ERROR_SCORE = 3;
// 成功自愈（crawlee markGood 同款 -0.5，下限 0）：渲染成功/正常响应后调用
export function noteGood(id) {
  return run('UPDATE accounts SET error_score = MAX(0, COALESCE(error_score, 0) - 0.5) WHERE id = ?', id).changes > 0;
}
// 失败计分（+1）：403/挑战页/登录态失效等失败后调用（retired 终态行不再计分——不可复活语义）
export function noteBad(id) {
  return run('UPDATE accounts SET error_score = COALESCE(error_score, 0) + 1 WHERE id = ? AND retired_at IS NULL', id).changes > 0;
}
// 终态退役（crawlee retire 同款：never picked and cannot be revived）：写 retired_at，永不再被选用
export function noteRetire(id) {
  return run('UPDATE accounts SET retired_at = ? WHERE id = ?', nowMs(), id).changes > 0;
}
// 选用：site 为 hostname 后缀的启用账号中 last_used_at 最旧者（从未用过的视为最旧，新账号立即入轮换；
// 同序以 created_at/id 兜底稳定）。后缀为整段边界匹配（host === site 或 host 以 '.' + site 结尾，
// 防 'evil-feishu.cn' 误配 'feishu.cn'）。P16：过滤 retired 终态与 error_score 达阈值的 blocked 行。
// 只读不写：touch/noteGood 由调用方在确认选用后执行。无匹配返回 null。
export function pickAccountForHost(hostname) {
  const host = String(hostname ?? '').trim().toLowerCase().replace(/\.$/, ''); // FQDN 根点容差
  if (!host) return null;
  const rows = query(`SELECT * FROM accounts WHERE enabled = 1
    AND retired_at IS NULL AND COALESCE(error_score, 0) < ?
    ORDER BY COALESCE(last_used_at, 0) ASC, created_at ASC, id ASC`, ACCOUNT_MAX_ERROR_SCORE);
  const hit = rows.find(r => {
    const site = String(r.site ?? '').trim().toLowerCase().replace(/^\.+/, '').replace(/\.$/, '');
    return !!site && (host === site || host.endsWith('.' + site));
  });
  return hit ? mapAccount(hit) : null;
}

// 数据维护：清空任务/目标/事件表（保留 kv 迁移游标与账号矩阵）；顺带清空事件裁剪水位（appendEvents 内存态）
export function clearTaskData() {
  run('DELETE FROM task_events');
  run('DELETE FROM task_targets');
  run('DELETE FROM tasks');
  _eventsTrimAt.clear();
}
