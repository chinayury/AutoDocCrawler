// store 数据面单测（A-12 事件序列化容错 + A-29 listTasks 过滤/排序 + A-30 listAccounts 分页）
// 运行：node tests/unit-store-a.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setDbPath, createTask, createTarget, updateTask, getTask, appendEvents, listEvents, listTasks, createAccount, listAccounts, listAccountsPage, deleteAccount, getAccount, noteGood, noteBad, noteRetire, pickAccountForHost } from '../src/db/store.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

setDbPath(':memory:'); // 必须在任何 getDb 之前（单测进程独占内存库）

await test('A-12: 单条循环引用 data 不放大——同批其余事件仍入库，坏条目落占位值', () => {
  const task = createTask({ name: 'A12-事件容错', mode: 'url', outputDir: '/tmp/a12' });
  const circular = {}; circular.self = circular; // 循环引用（原实现 JSON.stringify 抛错 → 整批事务回滚）
  const n = appendEvents([
    { taskId: task.id, level: 'info', msg: 'before-bad' },
    { taskId: task.id, level: 'info', msg: 'bad-entry', data: circular },
    { taskId: task.id, level: 'info', msg: 'after-bad', data: { ok: 1 } },
  ]);
  assert2(n > 0, `appendEvents 应正常返回首 seq（事务不回滚）：${n}`);
  const { events } = listEvents(task.id);
  assert2(events.length === 3, `同批 3 条应全部入库，实际 ${events.length}`);
  const bad = events.find(e => e.msg === 'bad-entry');
  assert2(bad && bad.data && bad.data.error === 'unserializable', `坏条目应落 unserializable 占位，实际 ${JSON.stringify(bad && bad.data)}`);
  const good = events.find(e => e.msg === 'after-bad');
  assert2(good && good.data && good.data.ok === 1, '坏条目之后的好数据不受影响');
});

await test('A-12: BigInt data 同样降级占位（不可序列化同口径）', () => {
  const task = createTask({ name: 'A12-bigint', mode: 'url', outputDir: '/tmp/a12' });
  appendEvents([{ taskId: task.id, msg: 'bigint-entry', data: { v: 10n } }]);
  const { events } = listEvents(task.id);
  assert2(events[0].data && events[0].data.error === 'unserializable', `BigInt 应回落占位，实际 ${JSON.stringify(events[0].data)}`);
});

await test('A-29: name/target LIKE 过滤与 sort=started_at 排序；零参行为不变', async () => {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms)); // 错开 created_at（同 ms 以随机 id 兜底排序，测试需稳定序）
  const t1 = createTask({ name: '报表任务alpha', mode: 'url', outputDir: '/tmp/a29' }); await sleep(3);
  const t2 = createTask({ name: '报表任务beta', mode: 'url', outputDir: '/tmp/a29' }); await sleep(3);
  const t3 = createTask({ name: '其他任务', mode: 'url', outputDir: '/tmp/a29' });
  createTarget({ taskId: t2.id, seq: 1, type: 'url', target: 'http://host-x.example/docs', dedupKey: 'url|http://host-x.example/docs' });
  createTarget({ taskId: t3.id, seq: 1, type: 'url', target: 'http://host-y.example/api', dedupKey: 'url|http://host-y.example/api' });
  await updateTask(t1.id, { startedAt: 3000 });
  await updateTask(t2.id, { startedAt: 2000 });
  await updateTask(t3.id, { startedAt: 1000 });
  // name LIKE
  const byName = listTasks({ name: '报表任务' });
  assert2(byName.total === 2 && byName.tasks.every(t => t.name.startsWith('报表任务')), `name 过滤应命中 2：${JSON.stringify(byName.total)}`);
  // target LIKE（EXISTS 子查询）
  const byTarget = listTasks({ target: 'host-x.example' });
  assert2(byTarget.total === 1 && byTarget.tasks[0].id === t2.id, `target 过滤应命中 t2：${JSON.stringify(byTarget.tasks.map(t => t.id))}`);
  // sort=started_at DESC（白名单）。共享库里可能存在 started_at 为 NULL 的历史任务，
  // SQLite 的 DESC 序中 NULL 排最前——本断言只关心 t1/t2/t3 三者间的相对顺序（测试本意），
  // 故先过滤出这三条再比较，不假设全库只有本用例的数据。
  const byStarted = listTasks({ sort: 'started_at', limit: 200 });
  const mine = byStarted.tasks.filter(t => [t1.id, t2.id, t3.id].includes(t.id)).map(t => t.id);
  assert2(mine[0] === t1.id && mine[1] === t2.id && mine[2] === t3.id,
    `started_at DESC 相对序应为 t1,t2,t3：${JSON.stringify(mine)}`);
  // 白名单外 sort 回落缺省 created_at DESC：同样只比较三条自建任务的相对序（created_at 依次递增 → DESC 为 t3 在前）
  const badSort = listTasks({ sort: 'name; DROP TABLE tasks', limit: 200 });
  const mineBad = badSort.tasks.filter(t => [t1.id, t2.id, t3.id].includes(t.id)).map(t => t.id);
  assert2(mineBad[0] === t3.id, `非法 sort 应回落 created_at DESC，三条中首行应为 t3：${JSON.stringify(mineBad)}`);
  // 零参调用：全部 + created_at DESC（旧行为）；只断言总数含本批且三条相对序为 t3 在前
  const all = listTasks({ limit: 200 });
  const mineAll = all.tasks.filter(t => [t1.id, t2.id, t3.id].includes(t.id)).map(t => t.id);
  assert2(all.total >= 3 && mineAll[0] === t3.id, `零参应全量 created_at DESC：${mineAll.join(',')}`);
  // LIKE 通配符转义：'%' 不应作通配符放大
  const wc = listTasks({ name: '%' });
  assert2(wc.total === 0, `'%' 应按字面匹配（无任务名含 %），实际 ${wc.total}`);
});

await test('A-30: listAccounts 零参旧行为（全量数组）；分页与 total 正确', () => {
  const ids = ['a30-1', 'a30-2', 'a30-3'].map(n => createAccount({ name: n, site: 'example.com', cookies: 'c' }).id);
  // 零参：旧行为全量数组
  const all = listAccounts();
  assert2(Array.isArray(all) && all.length >= 3, `零参应返回全量数组，实际 ${Array.isArray(all) ? all.length : typeof all}`);
  // 带参：切片数组（兼容形状）
  const page1 = listAccounts({ limit: 2 });
  assert2(Array.isArray(page1) && page1.length === 2, `分页切片应为长度 2 数组，实际 ${page1.length}`);
  // 页面 API：total
  const p = listAccountsPage({ limit: 2, offset: 1 });
  assert2(p.total === all.length, `total 应为全表数 ${all.length}，实际 ${p.total}`);
  assert2(p.accounts.length === 2, `页大小应为 2，实际 ${p.accounts.length}`);
  assert2(p.accounts[0].name === all[1].name, `offset=1 首行应与全量第 2 行一致（同序）：${p.accounts[0].name} vs ${all[1].name}`);
  for (const id of ids) deleteAccount(id);
});

// ===== P16（T06）账号健康度状态机：计分/衰减自愈/retire 终态/pick 过滤 + 迁移幂等 =====
await test('P16: noteBad 计分 +1；noteGood 衰减 -0.5 下限 0（成功自愈）', () => {
  const a = createAccount({ name: 'p16-score', site: 'score.example.com', cookies: 'c' });
  assert2(a.errorScore === 0, `新账号 error_score 应为 0，实际 ${a.errorScore}`);
  noteBad(a.id); noteBad(a.id);
  assert2(getAccount(a.id).errorScore === 2, `两次 noteBad 应计 2，实际 ${getAccount(a.id).errorScore}`);
  noteGood(a.id);
  assert2(getAccount(a.id).errorScore === 1.5, `noteGood 应 -0.5（自愈），实际 ${getAccount(a.id).errorScore}`);
  noteGood(a.id); noteGood(a.id); noteGood(a.id); noteGood(a.id);
  assert2(getAccount(a.id).errorScore === 0, `衰减应有 0 下限，实际 ${getAccount(a.id).errorScore}`);
  deleteAccount(a.id);
});

await test('P16: pickAccountForHost 过滤 blocked/retired；noteGood 自愈后恢复可选；noteRetire 终态不可复活', () => {
  const okAcc = createAccount({ name: 'p16-ok', site: 'pick.example.com', cookies: 'c' });
  assert2(pickAccountForHost('www.pick.example.com')?.id === okAcc.id, '健康账号应可被选用');
  // 计分到阈值 3 → blocked 不被选用；noteGood 自愈回 2.5 → 恢复可选
  noteBad(okAcc.id); noteBad(okAcc.id); noteBad(okAcc.id);
  assert2(getAccount(okAcc.id).errorScore === 3, `三次 noteBad 应计 3，实际 ${getAccount(okAcc.id).errorScore}`);
  assert2(pickAccountForHost('pick.example.com') === null, 'error_score 达阈值（blocked）不得被选用');
  noteGood(okAcc.id);
  assert2(pickAccountForHost('pick.example.com')?.id === okAcc.id, 'noteGood 衰减回阈值下应恢复可选（自愈）');
  // retire 终态：写 retired_at 后永不再被选用，noteGood 也不复活
  noteRetire(okAcc.id);
  assert2(getAccount(okAcc.id).retiredAt > 0, `noteRetire 应写 retired_at，实际 ${getAccount(okAcc.id).retiredAt}`);
  assert2(pickAccountForHost('pick.example.com') === null, 'retired 终态不得被选用');
  noteGood(okAcc.id);
  assert2(pickAccountForHost('pick.example.com') === null, 'retired 终态经 noteGood 也不得复活（crawlee retire 语义）');
  // retired 行不再计分（noteBad 对终态行无效果）
  const before = getAccount(okAcc.id).errorScore;
  noteBad(okAcc.id);
  assert2(getAccount(okAcc.id).errorScore === before, 'retired 终态行不应再计分');
  deleteAccount(okAcc.id);
});

await test('P16: 迁移幂等 + 旧库升级不丢数据（v3 形态 accounts 行经 s4 补列后原值保留）', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { rm, mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, dirname } = await import('node:path');
  const { ensureMigrated } = await import('../src/db/migrate.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'p16-mig-'));
  const dbPath = join(dir, 'old-v3.db');
  // 手工构造 v3 形态库：accounts 表无健康度列 + 一条存量行 + schema.version=3
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE accounts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, site TEXT NOT NULL, cookies TEXT DEFAULT '',
    enabled INTEGER DEFAULT 1, last_used_at INTEGER, created_at INTEGER NOT NULL)`);
  db.prepare('INSERT INTO accounts (id, name, site, cookies, enabled, last_used_at, created_at) VALUES (?,?,?,?,?,?,?)')
    .run('acc-old1', '旧库账号', 'legacy.example.com', 'LEGACY_COOKIE=1', 1, null, Date.now());
  db.prepare('INSERT INTO kv (k, v, updated_at) VALUES (?,?,?)').run('schema.version', JSON.stringify(3), Date.now());
  db.close();
  // v3 → v4 升级：补列后存量行原值保留（升级不丢数据）
  const r1 = ensureMigrated(dbPath);
  assert2(r1.applied >= 1, `v3→v4 应执行迁移：${JSON.stringify(r1)}`);
  const raw = new DatabaseSync(dbPath).prepare('SELECT * FROM accounts WHERE id = ?').get('acc-old1');
  assert2(raw && raw.cookies === 'LEGACY_COOKIE=1' && raw.name === '旧库账号', `存量行原值应保留：${JSON.stringify(raw)}`);
  assert2(Number(raw.error_score) === 0 && raw.retired_at === null, `补列默认值应为 0/NULL：${JSON.stringify({ e: raw.error_score, r: raw.retired_at })}`);
  // 幂等：二次迁移 applied=0（alreadyUpToDate）
  const r2 = ensureMigrated(dbPath);
  assert2(r2.alreadyUpToDate === true && r2.applied === 0, `二次迁移应幂等跳过：${JSON.stringify(r2)}`);
  await rm(dbPath, { force: true }).catch(() => {});
  void dirname; void 0;
});

// ===== 汇总 =====
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
