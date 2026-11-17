// 迁移种子账号加密写入单测（A-07）
//   配置 DC_CREDENTIAL_KEY：v3 迁移种子（config.feishuCookies → accounts）落库行必须是
//   AES-256-GCM 密文（enc:v1: 前缀），且经 store 读侧 decryptSecret 解密回读与原文一致；
//   未配置密钥路径：明文落盘（行为与旧版逐字一致）。
//   密钥注入避免触碰真实 data/config.json：ensureMigrated 增加 config 单测覆盖参数。
// 运行：node tests/unit-migrate-secret.mjs；另回归 node tests/a4-secrets-cleanup.mjs。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureMigrated } from '../src/db/migrate.mjs';
import { setDbPath, listAccounts } from '../src/db/store.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

const SEED = 'SEED_COOKIE_A=1; SEED_B=secret-value-2';
const tmpFiles = [];

await test('A-07: 配置密钥——迁移种子行非明文且解密回读一致', async () => {
  process.env.DC_CREDENTIAL_KEY = 'unit-test-key-a07';
  const dbPath = join(tmpdir(), `a07-enc-${Date.now()}.db`);
  tmpFiles.push(dbPath);
  const r = ensureMigrated(dbPath, { config: { feishuCookies: SEED } });
  assert2(r.applied >= 1, `迁移应执行：${JSON.stringify(r)}`);
  // 落库行非明文（裸 SQL 直查 accounts.cookies，绕过读侧解密）
  const raw = new DatabaseSync(dbPath).prepare('SELECT id, cookies FROM accounts').get();
  assert2(raw && raw.cookies, '种子行应存在');
  assert2(String(raw.cookies).startsWith('enc:v1:'), `种子行应为 AES-256-GCM 密文，实际前缀：${String(raw.cookies).slice(0, 12)}…`);
  assert2(!String(raw.cookies).includes('SEED_COOKIE_A'), '种子行明文不得出现');
  // 经 store 读侧（decryptSecret）回读与原文一致
  setDbPath(dbPath);
  const acc = listAccounts().find(a => a.name === '默认飞书账号（迁移）');
  assert2(acc, '种子账号应可经 store 读出');
  assert2(acc.cookies === SEED, `解密回读应与原文一致，实际：${JSON.stringify(acc.cookies)}`);
  delete process.env.DC_CREDENTIAL_KEY;
});

await test('A-07: 未配置密钥——种子行为明文（旧行为不变）', async () => {
  delete process.env.DC_CREDENTIAL_KEY;
  const dbPath = join(tmpdir(), `a07-plain-${Date.now()}.db`);
  tmpFiles.push(dbPath);
  const r = ensureMigrated(dbPath, { config: { feishuCookies: 'PLAIN_COOKIE=1' } });
  assert2(r.applied >= 1, `迁移应执行：${JSON.stringify(r)}`);
  const raw = new DatabaseSync(dbPath).prepare('SELECT cookies FROM accounts').get();
  assert2(raw && raw.cookies === 'PLAIN_COOKIE=1', `未配置密钥应明文落盘，实际：${JSON.stringify(raw && raw.cookies)}`);
});

// 缺 key 读密文 → 空串：store 单例不允许二次 setDbPath，改以独立子进程模拟「密钥丢失后的新进程读取」
await test('A-07: 密文在缺 key 时读侧返回空串（宁缺勿假语义不变）', async () => {
  const dbPath = join(tmpdir(), `a07-nokey-read-${Date.now()}.db`);
  tmpFiles.push(dbPath);
  const script = [
    "import { ensureMigrated } from './src/db/migrate.mjs';",   // -e 脚本的相对导入以 cwd（项目根）为基准
    "import { setDbPath, listAccounts } from './src/db/store.mjs';",
    "ensureMigrated(process.argv[1], { config: { feishuCookies: 'SEED_COOKIE_A=1; SEED_B=secret-value-2' } });",
    "delete process.env.DC_CREDENTIAL_KEY; // 密钥丢失后新环境读取",
    "setDbPath(process.argv[1]);",
    "const acc = listAccounts().find(a => a.name === '默认飞书账号（迁移）');",
    "console.log(JSON.stringify({ cookies: acc && acc.cookies }));",
  ].join('\n');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script, dbPath], {
    env: { ...process.env, DC_CREDENTIAL_KEY: 'unit-test-key-a07' }, cwd: process.cwd(), encoding: 'utf8', timeout: 30000,
  });
  const parsed = JSON.parse(out.trim().split('\n').filter(Boolean).pop());
  assert2(parsed.cookies === '', `缺 key 读密文应为空串，实际：${JSON.stringify(parsed)}`);
});

// ===== T08：会话 token 摘要切换迁移 + 凭据明文一次性告警 =====
await test('T08: v4 明文会话库经 s5 一次性吊销（摘要切换），升级后无明文 token 残留且迁移幂等', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = join(tmpdir(), `t08-sess-${Date.now()}.db`);
  tmpFiles.push(dbPath);
  // 手工构造 v4 形态库：kv + sessions 表含两条「明文」token 行（新摘要与旧明文同为 64hex，不可逆判别）
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  db.exec("CREATE TABLE sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)");
  db.prepare('INSERT INTO kv (k, v, updated_at) VALUES (?,?,?)').run('schema.version', JSON.stringify(4), Date.now());
  const ins = db.prepare('INSERT INTO sessions (token, expires_at, created_at) VALUES (?,?,?)');
  ins.run('a'.repeat(64), Date.now() + 3600000, Date.now());
  ins.run('b'.repeat(64), Date.now() + 3600000, Date.now());
  db.close();
  const r = ensureMigrated(dbPath);
  assert2(r.applied >= 1, `v4→v5 应执行迁移：${JSON.stringify(r)}`);
  const after = new DatabaseSync(dbPath);
  const rows = after.prepare('SELECT COUNT(*) AS c FROM sessions').get();
  assert2(rows.c === 0, `存量明文会话应一次性吊销（不可逆判别，防双哈希误判），实际残留 ${rows.c}`);
  assert2(after.prepare("SELECT v FROM kv WHERE k = 'schema.version'").get().v === '5', 'schema.version 应为 5');
  after.close();
  // 幂等：二次迁移 alreadyUpToDate
  const r2 = ensureMigrated(dbPath);
  assert2(r2.alreadyUpToDate === true && r2.applied === 0, `二次迁移应幂等跳过：${JSON.stringify(r2)}`);
});

await test('T08: 无 DC_CREDENTIAL_KEY 时凭据明文落盘告警恰好一次（同进程多账号写入不刷屏）', async () => {
  // 子进程隔离：本进程可能已设过 DC_CREDENTIAL_KEY 或已触发告警；捕获 stdout/stderr 数 'DC_CREDENTIAL_KEY 未设置' 出现次数
  const script = [
    "import { setDbPath, createAccount, updateAccount } from './src/db/store.mjs';",
    "setDbPath(':memory:');",
    "createAccount({ name: 't08-warn-1', site: 'warn.example.com', cookies: 'COOKIE_A=1' });",
    "createAccount({ name: 't08-warn-2', site: 'warn.example.com', cookies: 'COOKIE_B=2' });",
    "try { updateAccount('x-not-exist', { cookies: 'COOKIE_C=3' }); } catch { /* 行不存在，仅触发告警路径 */ }",
    "console.log('DONE');",
  ].join('\n');
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DC_CREDENTIAL_KEY: '' }, // 显式空串 = 未配置密钥形态
    cwd: process.cwd(), encoding: 'utf8', timeout: 30000,
  });
  assert2(out.includes('DONE'), `子进程应跑完：${out.slice(-200)}`);
  const n = out.split('DC_CREDENTIAL_KEY 未设置').length - 1;
  assert2(n === 1, `无密钥明文告警应恰好一次（3 次凭据写入），实际 ${n} 次：${out.slice(0, 400)}`);
  assert2(out.includes('凭据级资产'), '告警文案应含「data/ 属凭据级资产」统一口径');
});

// ===== 汇总 =====
for (const f of tmpFiles) await rm(f, { force: true }).catch(() => {});
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
