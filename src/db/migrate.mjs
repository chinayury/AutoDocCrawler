// 数据库迁移：全部 DDL 只出现在本文件；全步骤幂等，失败不阻塞启动（导入失败仅记 kv 留痕）
// v2 单管理员模型：无租户/工作区/角色/参数模板，仅 sessions/tasks/task_targets/task_events/kv 五表。
// v3 账号矩阵：新增 accounts 表（站点域名后缀 + 名称 + cookie + 启用开关）；v2 库原地升级（s1 幂等 DDL + s3 种子），
//   自动迁移：建表后若 accounts 为空且 config.json 的 feishuCookies 非空 → 插入「默认飞书账号（迁移）」
//   （kv 游标 migrate.accountsSeed 幂等守卫，防重复插入；v1 多租户 schema 仍不兼容，整体重置）。
// 生产库整体重置（删除 data/app.db），不提供 v1→v3 数据迁移路径；本文件保证全新空库一次建对、重复执行零改动。
// dedupKey 规范化收敛于 core/naming.normalizeDedupKey（v0.1.0 精简：删除本文件同义副本），
// 与 DB 部分唯一索引 uq_targets_inflight 及 engine/manager 三方共用唯一实现，杜绝副本漂移导致去重键不一致。
import { readFileSync, readdirSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { DB_PATH, openDb, getDb, encryptSecret } from './store.mjs';
import { sanitize, normalizeDedupKey } from '../core/naming.mjs';
import { CONFIG_PATH } from '../core/paths.mjs';

export const SCHEMA_VERSION = 5; // kv['schema.version']；v5 会话 token 摘要切换（v4 账号健康度列；v1 多租户 schema 不兼容整体重置，v2+ 原地升级）

const sha256hex = (s) => createHash('sha256').update(String(s)).digest('hex');
const newId = (prefix) => prefix + randomBytes(6).toString('hex');

// 本地小工具：迁移直接操作传入的 db 实例（支持内存库/临时库自测，不触 store 单例）
const pGet = (db, sql, ...p) => db.prepare(sql).get(...p);
const pRun = (db, sql, ...p) => db.prepare(sql).run(...p.map(v => (v === undefined ? null : v)));
const pIns = (db, table, cols) => {
  const keys = Object.keys(cols);
  return pRun(db, `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...keys.map(k => cols[k]));
};
function withTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn(db);
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 忽略 */ }
    throw e;
  }
}
function kvRawGet(db, key, fallback = null) {
  const row = pGet(db, 'SELECT v FROM kv WHERE k = ?', key);
  if (!row) return fallback;
  try { return JSON.parse(row.v); } catch { return fallback; }
}
function kvRawSet(db, key, value) {
  pRun(db, 'INSERT INTO kv (k, v, updated_at) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at',
    key, JSON.stringify(value ?? null), Date.now());
}

// config.json 只读（非破坏性）；outputDir 口径同 config/config.mjs settings.outputDir（数据层不得 import 配置层，故此处只读镜像）
// A-07：override 形参仅供单测注入（ensureMigrated({config}) → s3 种子），生产路径恒 undefined 走实读。
function readConfigJson(override = undefined) {
  if (override !== undefined && typeof override === 'object') return override;
  try { return JSON.parse(readFileSync(CONFIG_PATH, 'utf8')); } catch { return {}; }
}
function readOutputDir() {
  const c = readConfigJson();
  return resolve(c.outputDir || process.env.OUTPUT_DIR || './output');
}

// ===== s1: 精确 DDL（5 表 + 索引；IF NOT EXISTS 全幂等）=====
const DDL = [
  // 1. sessions 会话（单管理员 token；重启可存活；T08/v5 起 token 以 sha256 摘要入库——store 侧透明收口，
  //    存量明文行由 s5 一次性吊销换取形态一致）
  `CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)`,
  // 2. tasks 任务
  `CREATE TABLE IF NOT EXISTS tasks (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued','running','interrupted','completed','failed','canceled')),
    mode          TEXT NOT NULL CHECK (mode IN ('url','keyword','mixed')),
    priority      INTEGER NOT NULL DEFAULT 0,
    params_json   TEXT NOT NULL DEFAULT '{}',
    progress_json TEXT NOT NULL DEFAULT '{}',
    summary_json  TEXT NOT NULL DEFAULT '{}',
    error         TEXT,
    output_dir    TEXT NOT NULL,
    download_token_hash TEXT,
    download_token     TEXT,
    created_at    INTEGER NOT NULL,
    started_at    INTEGER,
    finished_at   INTEGER,
    updated_at    INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)`,
  // 3. task_targets 目标
  `CREATE TABLE IF NOT EXISTS task_targets (
    id            TEXT PRIMARY KEY,
    task_id       TEXT NOT NULL REFERENCES tasks(id),
    seq           INTEGER NOT NULL,
    dedup_key     TEXT NOT NULL,
    type          TEXT NOT NULL CHECK (type IN ('url','keyword')),
    target        TEXT NOT NULL,
    site_name     TEXT,
    status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','running','done','failed','skipped','canceled','interrupted')),
    attempt       INTEGER NOT NULL DEFAULT 0,
    max_attempts  INTEGER NOT NULL DEFAULT 3,
    params_json   TEXT NOT NULL DEFAULT '{}',
    channel       TEXT,
    strategy      TEXT,
    output_dir    TEXT,
    result_json   TEXT,
    integrity_json TEXT,
    error         TEXT,
    next_run_at   INTEGER,
    lease_owner   TEXT,
    lease_expires_at INTEGER,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_targets_task ON task_targets(task_id, seq)`,
  `CREATE INDEX IF NOT EXISTS idx_targets_sched ON task_targets(status, next_run_at)`,
  // 目标键全局唯一：仅约束"未终态"实例（同 URL 历史任务允许多条；无租户维度）
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_targets_inflight
    ON task_targets(dedup_key)
    WHERE status IN ('pending','running','interrupted')`,
  // 4. task_events 追加型事件日志
  `CREATE TABLE IF NOT EXISTS task_events (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id   TEXT NOT NULL,
    target_id TEXT,
    seq       INTEGER NOT NULL,
    level     TEXT NOT NULL,
    msg       TEXT NOT NULL,
    ts        INTEGER NOT NULL,
    data_json TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_task_seq ON task_events(task_id, seq)`,
  `CREATE INDEX IF NOT EXISTS idx_events_target ON task_events(target_id)`,
  // 5. kv 通用键值（迁移标记/游标/杂项）
  `CREATE TABLE IF NOT EXISTS kv (
    k          TEXT PRIMARY KEY,
    v          TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // 6. accounts 账号矩阵（v3 新增）：site 存「域名后缀」形态（如 feishu.cn）；enabled 1/0；last_used_at 供轮换
  // P16（v4 新增列）：error_score 健康度计分（REAL，noteGood -0.5 自愈 / noteBad +1）、retired_at 终态退役时刻
  `CREATE TABLE IF NOT EXISTS accounts (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    site         TEXT NOT NULL,
    cookies      TEXT DEFAULT '',
    enabled      INTEGER DEFAULT 1,
    last_used_at INTEGER,
    created_at   INTEGER NOT NULL,
    error_score  REAL NOT NULL DEFAULT 0,
    retired_at   INTEGER
  )`,
];

// ===== s2: output/**/_task.json → tasks/task_targets（存量产物导入；游标即幂等）=====
function s2ImportLegacy(db) { return importLegacyTasksOn(db, readOutputDir()); }

function importLegacyTasksOn(db, outputDir) {
  const cursor = kvRawGet(db, 'migrate.legacyTasks', null); // 游标即幂等：已导入过则跳过
  if (cursor) return { imported: cursor.imported || 0, skipped: cursor.skipped || 0, interrupted: cursor.interrupted || 0 };
  const out = resolve(outputDir || readOutputDir());
  let dirs = [];
  try { dirs = readdirSync(out, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(out, e.name)); } catch { dirs = []; } // 目录不存在 = 无历史任务
  const metas = dirs.map(dir => {
    let raw = null, meta = null;
    try { raw = readFileSync(join(dir, '_task.json'), 'utf8'); } catch { return { dir, meta: null }; } // 无 _task.json（如 CLI 根产物）跳过
    try { meta = JSON.parse(raw); } catch { return { dir, meta: null }; } // 坏 JSON 跳过并计数
    return { dir, meta: meta && typeof meta === 'object' ? meta : null };
  });
  metas.sort((a, b) => ((a.meta?.startedAt || 0) - (b.meta?.startedAt || 0)) || String(a.dir).localeCompare(String(b.dir))); // startedAt 升序（僵尸去重：首个 interrupted）
  let imported = 0, skipped = 0, interrupted = 0;
  const inflight = new Map(); // dedupKey -> 主条 taskId（本次导入已占用部分唯一索引）
  withTx(db, () => {
    for (const { meta, dir } of metas) {
      try {
        if (!meta || !meta.id || !meta.target) { skipped++; continue; }
        const tid = String(meta.id);
        const target = String(meta.target);
        if (pGet(db, 'SELECT id FROM tasks WHERE id = ?', tid)) { skipped++; continue; } // 目标 id 已存在 → 跳过并计数
        const type = meta.type === 'url' || meta.type === 'keyword' ? meta.type
          : (/^https?:\/\//i.test(target) ? 'url' : 'keyword'); // 未知 type 按目标形态推断（CHECK 拒绝无效值）
        const dedupKey = normalizeDedupKey(type, target);
        const result = meta.result && typeof meta.result === 'object' ? meta.result : null;
        const taskStatus = meta.status === 'done' ? 'completed' : meta.status === 'error' ? 'failed' : 'interrupted'; // 僵尸 running 如实标记
        let targetStatus = taskStatus === 'completed' ? 'done' : 'interrupted';
        let targetError = meta.error || null;
        const dupOf = inflight.get(dedupKey)
          || pGet(db, "SELECT task_id FROM task_targets WHERE dedup_key = ? AND status IN ('pending','running','interrupted') LIMIT 1", dedupKey)?.task_id
          || null;
        if (targetStatus === 'interrupted' && dupOf) {
          targetStatus = 'canceled'; // 不入部分索引；resume 不分派 canceled；解套 = 先 resume 或 cancel 主条
          targetError = `legacy duplicate of ${dupOf}（同 URL 存在 interrupted 任务，本条产物保留、不参与调度）`;
        }
        const t = Date.now();
        const outDirAbs = meta.outputDir ? resolve(meta.outputDir) : dir; // 存量不搬家：指向原绝对路径
        pIns(db, 'tasks', {
          id: tid, name: sanitize(target, 40), status: taskStatus, mode: type, priority: 0,
          params_json: '{}', progress_json: '{}', summary_json: JSON.stringify(result || {}), // result→summary_json
          error: meta.error || null, output_dir: outDirAbs,
          download_token_hash: meta.downloadToken ? sha256hex(meta.downloadToken) : null,
          download_token: meta.downloadToken || null, // 明文 token 入列（与 _task.json 镜像同值，旧直链继续可用）
          created_at: meta.startedAt || t, started_at: meta.startedAt || null, finished_at: meta.finishedAt || null, updated_at: t,
        });
        pIns(db, 'task_targets', {
          id: newId('g'), task_id: tid, seq: 1, dedup_key: dedupKey,
          type, target, site_name: result?.site || null, status: targetStatus, attempt: 0, max_attempts: 3,
          params_json: '{}', channel: result?.channel || null, strategy: result?.strategy || null,
          output_dir: outDirAbs, result_json: result ? JSON.stringify(result) : null, integrity_json: null,
          error: targetError, next_run_at: null, lease_owner: null, lease_expires_at: null,
          created_at: meta.startedAt || t, updated_at: t,
        });
        imported++;
        if (targetStatus === 'interrupted') { interrupted++; inflight.set(dedupKey, tid); }
      } catch { skipped++; } // 单文件失败（非法 URL/约束冲突等）不阻塞整批
    }
  });
  kvRawSet(db, 'migrate.legacyTasks', { at: Date.now(), imported, skipped, interrupted }); // 游标 {at, imported, skipped, interrupted}
  return { imported, skipped, interrupted };
}

// ===== s3: 账号矩阵种子（v3 新增）：config.feishuCookies 全局串 → accounts「默认飞书账号（迁移）」=====
// 幂等三重守卫：① kv 游标 migrate.accountsSeed 已存在即跳过（一次性迁移窗口——即使用户随后删光账号，
// config 里的旧值也不会在下一次迁移时「复活」）；② accounts 表非空即跳过；③ config.feishuCookies 为空不插。
// 插入与游标写同事务：中途崩溃则整体回滚，下次启动重试不会重复插入。
// A-07：种子 cookies 经 store.encryptSecret 写入——原实现 pIns 直插明文，绕过 store 的 AES-256-GCM
//（createAccount/updateAccount 均加密），配置了 DC_CREDENTIAL_KEY 的部署经 v2→v3 迁移后种子行仍是明文。
// 未配置密钥时 encryptSecret 恒等返回明文，行为与旧版逐字一致。configOverride 仅供单测注入（跳过
// CONFIG_PATH 实读，避免测试触碰真实 data/config.json）。
function s3SeedAccountsFromConfig(db, configOverride) {
  const cursor = kvRawGet(db, 'migrate.accountsSeed', null);
  if (cursor) return { seeded: 0, skipped: '游标已存在（migrate.accountsSeed）' };
  const empty = pGet(db, 'SELECT COUNT(*) AS c FROM accounts').c === 0;
  if (!empty) { kvRawSet(db, 'migrate.accountsSeed', { at: Date.now(), seeded: 0, reason: 'accounts 非空' }); return { seeded: 0, skipped: 'accounts 非空' }; }
  const cookies = String(readConfigJson(configOverride).feishuCookies || '').trim();
  if (!cookies) { kvRawSet(db, 'migrate.accountsSeed', { at: Date.now(), seeded: 0, reason: 'config.feishuCookies 为空' }); return { seeded: 0, skipped: 'config.feishuCookies 为空' }; }
  return withTx(db, () => {
    pIns(db, 'accounts', {
      id: newId('acc'), name: '默认飞书账号（迁移）', site: 'feishu.cn',
      cookies: encryptSecret(cookies), enabled: 1, last_used_at: null, created_at: Date.now(),
    });
    kvRawSet(db, 'migrate.accountsSeed', { at: Date.now(), seeded: 1, site: 'feishu.cn' });
    return { seeded: 1 };
  });
}

// ===== s4: 账号健康度列（P16/v4 新增）：存量 accounts 表补 error_score/retired_at（列存在即幂等跳过）=====
// 旧库升级不丢数据：ALTER ADD COLUMN 带默认值，存量行 error_score 归 0（健康态）、retired_at 为 NULL（未退役）。
function s4AccountsHealthColumns(db) {
  let altered = 0;
  const hasCol = (col) => db.prepare('PRAGMA table_info(accounts)').all().some(r => r.name === col);
  if (!hasCol('error_score')) { pRun(db, 'ALTER TABLE accounts ADD COLUMN error_score REAL NOT NULL DEFAULT 0'); altered++; }
  if (!hasCol('retired_at')) { pRun(db, 'ALTER TABLE accounts ADD COLUMN retired_at INTEGER'); altered++; }
  return { altered };
}

// ===== s5: 会话 token 摘要存储切换（T08/v5 新增）：一次性吊销存量明文会话 =====
// store.createSession/getSession 已改为 sha256 摘要入库/查库。存量明文 token 与新摘要同为 64 位 hex，
// 无法逆向量判别「哪一行还是明文」——按行重哈希会把已摘要行二次哈希（该行会话永久失效且不可再生），
// 误判比吊销更危险。故一次性清空 sessions（代价 = 管理员重新登录，无数据损失；会话是易再生的
// 认证态而非业务数据），换取升级后库存量形态与新写入形态一致（全摘要）。
function s5SessionsDigestCutover(db) {
  const revoked = pRun(db, 'DELETE FROM sessions').changes;
  return { revoked };
}

/**
 * 幂等迁移主入口。@param {DatabaseSync|string} dbPath 已打开的 db 实例（getDb 内部用）或库文件路径（默认 DB_PATH）
 * @param {{ config?: object }} [opts] 单测注入位：config 覆盖 readConfigJson()（仅 s3 种子消费；生产路径不传）
 * @returns {{applied: number, alreadyUpToDate: boolean}}
 */
export function ensureMigrated(dbPath = DB_PATH, { config: configOverride } = {}) {
  const owns = typeof dbPath === 'string';
  const db = owns ? openDb(dbPath) : dbPath;
  if (!db || typeof db.prepare !== 'function') throw new Error('ensureMigrated: 需要 dbPath 字符串或已打开的 DatabaseSync 实例');
  try {
    let cur = 0;
    try { cur = kvRawGet(db, 'schema.version', 0) ?? 0; } catch { cur = 0; } // 首次建库：kv 表尚不存在，视为 0
    if (cur >= SCHEMA_VERSION) return { applied: 0, alreadyUpToDate: true };
    // 升级路径：0（全新空库）与 2/3/4（v2 单管理员库、v3 账号矩阵库、v4 健康度列库）原地升级；v1 多租户 schema 不兼容仍整体重置
    if (cur !== 0 && cur !== 2 && cur !== 3 && cur !== 4) throw new Error(`不支持的历史 schema v${cur}（v1 多租户 schema 不兼容，无自动迁移路径；v2+ 支持原地升级到 v${SCHEMA_VERSION}）：请备份后删除库文件整体重置`);
    let applied = 0;
    const errs = [];
    s1Ddl(db); applied++; // DDL 失败属致命（库不可用），向上抛
    try { s2ImportLegacy(db); applied++; } catch (e) { errs.push({ step: 's2', message: e?.message }); } // 导入失败不阻塞启动
    try { s3SeedAccountsFromConfig(db, configOverride); applied++; } catch (e) { errs.push({ step: 's3', message: e?.message }); } // 账号种子失败不阻塞启动
    try { s4AccountsHealthColumns(db); applied++; } catch (e) { errs.push({ step: 's4', message: e?.message }); } // 健康度列失败不阻塞启动
    try { s5SessionsDigestCutover(db); applied++; } catch (e) { errs.push({ step: 's5', message: e?.message }); } // 会话摘要切换失败不阻塞启动
    if (errs.length) {
      // 步骤失败不置 schema.version，下次启动重试（各步骤自身幂等）；错误留痕 kv 供排查
      kvRawSet(db, 'migrate.error', { at: Date.now(), steps: errs });
    } else {
      kvRawSet(db, 'schema.version', SCHEMA_VERSION);
    }
    return { applied, alreadyUpToDate: false };
  } finally {
    if (owns) { try { db.close(); } catch { /* 忽略 */ } }
  }
}
function s1Ddl(db) { for (const sql of DDL) db.exec(sql); }

/** 独立导出：在单例库上执行存量任务导入；游标存在时直接返回上次结果。 */
export function importLegacyTasks({ outputDir } = {}) {
  return importLegacyTasksOn(getDb(), outputDir);
}
