// 递增发布时间（排程）单元测试（离线：内存库 + mock WP 客户端，零外网、零磁盘配置写入）
// 运行：node tests/unit-schedule.mjs；断言失败即非零退出。
// 覆盖：schedule.mjs（formatWpDate/首访初始化/游标递增/跨月越界/坏数据自愈/scope 隔离/非法入参）、
//   publishTask 接入（publish 分配日期并逐日顺延 / draft 不分配不建游标 / 重启后续增 / 清台账不归零 /
//   内容变更走 update 复用原槽位）、configStore 的 wpScheduleStart 正则校验（只测拒绝路径：accept 会写盘）、
//   wp.routes 助手链路（resolveAssistantDate 决策 + publishMarkdown 下发 date + 路由 handler 集成）。
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok - ${msg}`); }
  else { failed++; console.error(`  FAIL - ${msg}`); }
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(a === e, `${msg}${a === e ? '' : `（期望 ${e}，实际 ${a}）`}`);
}

// 起一个可编程 mock server（handler(req, res, url, body)）——助手路由 handler 集成测试用真实 HTTP 走 wpClient
function startServer(handler) {
  return new Promise(resolve => {
    const srv = createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const url = new URL(req.url, 'http://127.0.0.1');
        try { handler(req, res, url, Buffer.concat(chunks)); }
        catch (e) { res.writeHead(500); res.end(String(e)); }
      });
    });
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise(r => srv.close(r)) });
    });
  });
}
const jsonRes = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};
// 假 req/res：readBody 只需要 stream 语义（与 tests/unit-imagegen.mjs 同口径）
function fakeReq(body) {
  const text = JSON.stringify(body);
  const s = new Readable({ read() {} });
  s.push(text); s.push(null);
  return { headers: { 'content-length': Buffer.byteLength(text) }, on: (...a) => s.on(...a), destroy: () => s.destroy() };
}
function fakeRes() { return { writeHead() { return this; }, end(body) { this.body = body; } }; }

const { SCHEDULE_STEP_DAYS, RE_SCHEDULE_DATE, RE_WP_DATE, SCHEDULE_KV_PREFIX, formatWpDate, nextScheduleDate,
  rollbackScheduleDate, assistantScopeFor } = await import('../src/publisher/schedule.mjs');
const { publishTask } = await import('../src/publisher/publish.mjs');
const { publishMarkdown, effectiveStatus } = await import('../src/publisher/wpPublishFlow.mjs');
const { resolveAssistantDate, register: registerWpRoutes } = await import('../src/server/routes/wp.routes.mjs');
const configStore = await import('../src/config/configStore.mjs');
const { reload: reloadSettings } = await import('../src/config/config.mjs');
const store = await import('../src/db/store.mjs');
store.setDbPath(':memory:');
store.getDb(); // 触发建表（kv 表在其中）

const TMP = join(ROOT, 'data', 'tmp-schedule');
await rm(TMP, { recursive: true, force: true });

// 造一个「产品布局」任务产物：<task>/targets/<N>_<site>/<NN>_<site>/<栏目>/NNN.NNN_章节.md
// 站点根带 00_栏目目录.md + _manifest.json（collectChapters 的站点归属判定）。
let chapSeq = 0;
async function makeTask(name, chapters = 2) {
  const out = join(TMP, 'out', `${name.replace(/\s+/g, '_')}_${chapSeq++}`);
  const siteRoot = join(out, 'targets', '1_测试站点', '01_测试站点');
  await mkdir(join(siteRoot, '001_概述'), { recursive: true });
  await mkdir(join(siteRoot, '002_安装'), { recursive: true });
  await writeFile(join(siteRoot, '00_栏目目录.md'), '---\nsite: "测试站点"\n---\n\n# 栏目目录\n');
  await writeFile(join(siteRoot, '_manifest.json'), '{"site":"测试站点"}');
  const files = [
    ['001.001_项目简介.md', '1.1 项目简介'],
    ['002.001_环境要求.md', '2.1 环境要求'],
    ['003.001_快速开始.md', '3.1 快速开始'],
    ['004.001_常见问题.md', '4.1 常见问题'],
  ];
  for (let i = 0; i < chapters; i++) {
    const [file, title] = files[i];
    await writeFile(join(siteRoot, i % 2 === 0 ? '001_概述' : '002_安装', file),
      `---\ntitle: "${title}"\n---\n\n# ${title}\n\n正文第 ${i + 1} 段。\n`);
  }
  return store.createTask({ name, mode: 'url', outputDir: out });
}
// 追加一个章节（用于「重启后续增」场景）
async function addChapter(task, file, title) {
  const siteRoot = join(task.outputDir, 'targets', '1_测试站点', '01_测试站点');
  await writeFile(join(siteRoot, '002_安装', file), `---\ntitle: "${title}"\n---\n\n# ${title}\n\n追加章节正文。\n`);
}
// 本地墙钟秒级串 → ms（与 formatWpDate 互为逆运算，供「落在当前时刻」这类断言用）
function wpDateToMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(String(s || ''));
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : NaN;
}

// mock WP：完整记录 createPost/updatePost 载荷（含 date），并按确定性 slug 提供复联能力
function mockWp() {
  const created = [], updated = [];
  const posts = new Map();
  let seq = 900;
  return {
    created, updated, posts,
    async ensureCategory() { return null; },
    async ensureTag() { return null; },
    async createPost(p) { created.push(p); const id = ++seq; posts.set(id, { slug: p.slug, content: p.content, title: p.title, status: p.status, date: p.date }); return { id, link: `http://blog/p${id}`, status: p.status }; },
    async updatePost(id, p) { updated.push({ id, ...p }); const prev = posts.get(id) || {}; posts.set(id, { slug: prev.slug, content: p.content ?? prev.content, title: p.title ?? prev.title, status: p.status ?? prev.status, date: p.date ?? prev.date }); return { id, link: `http://blog/p${id}`, status: p.status }; },
    async getPost(id) { const p = posts.get(id); return p ? { id, content: { raw: p.content }, title: { raw: p.title }, status: p.status } : null; },
    async findBySlug(slug) { for (const [id, p] of posts) if (p.slug === slug) return { id, link: `http://blog/p${id}`, status: p.status }; return null; },
  };
}
const mockMinio = { async uploadImage() { return { key: 'k', url: 'https://minio.test/dev/x.svg', existed: false, bytes: 1 }; } };

// ============ 1. schedule.mjs 纯函数 ============
console.log('\n== schedule.mjs 基础契约 ==');
eq(SCHEDULE_STEP_DAYS, 1, '步长 1 天');
ok(RE_SCHEDULE_DATE.test('2026-11-07') && !RE_SCHEDULE_DATE.test('2026-11-7') && !RE_SCHEDULE_DATE.test(''), 'RE_SCHEDULE_DATE 只认 YYYY-MM-DD');
ok(RE_WP_DATE.test('2026-11-07T00:00:00') && !RE_WP_DATE.test('2026-11-07T00:00:00.000Z'), 'RE_WP_DATE 只认本地墙钟秒级串');
eq(formatWpDate(new Date(2026, 10, 7, 9, 5, 3)), '2026-11-07T09:05:03', 'formatWpDate 本地墙钟秒级串（非 toISOString）');
ok(!/Z$/.test(formatWpDate(new Date())), 'formatWpDate 不带时区后缀');

{
  const k = SCHEDULE_KV_PREFIX + 'unit-first';
  eq(nextScheduleDate({ scope: 'unit-first', start: '2026-11-07' }), '2026-11-07T00:00:00', '首访：起始日期当日 00:00');
  eq(store.kvGet(k).next, '2026-11-08T00:00:00', '首访后游标立即落 kv（+1 天）');
  ok(Number.isFinite(store.kvGet(k).at) && store.kvGet(k).at > 0, 'kv 记录 at 时间戳');
  eq(nextScheduleDate({ scope: 'unit-first' }), '2026-11-08T00:00:00', '第二篇从游标继续（不重新读 start）');
  eq(nextScheduleDate({ scope: 'unit-first', start: '2030-01-01' }), '2026-11-09T00:00:00', '已初始化后忽略 start（游标是真源）');
  eq(store.kvGet(k).next, '2026-11-10T00:00:00', '游标随分配推进');
}
{
  const t0 = Date.now();
  const got = nextScheduleDate({ scope: 'unit-empty' });
  ok(RE_WP_DATE.test(got), '空起始 = 立即发布（取当前时刻）');
  const drift = Math.abs(wpDateToMs(got) - t0);
  ok(drift < 5000, `空起始落在当前时刻 ±5s（实测偏移 ${Math.round(drift / 1000)}s）`);
}
{
  eq(nextScheduleDate({ scope: 'unit-month', start: '2026-01-31' }), '2026-01-31T00:00:00', '月末首篇');
  eq(nextScheduleDate({ scope: 'unit-month' }), '2026-02-01T00:00:00', '跨月 +1 天');
  eq(nextScheduleDate({ scope: 'unit-year', start: '2026-12-31' }), '2026-12-31T00:00:00', '年末首篇');
  eq(nextScheduleDate({ scope: 'unit-year' }), '2027-01-01T00:00:00', '跨年 +1 天');
}
{
  // 坏数据自愈：kv 里 next 是垃圾串 → 按首访重新初始化，而不是把排程永久卡死
  const k = SCHEDULE_KV_PREFIX + 'unit-bad';
  store.kvSet(k, { at: 1, next: 'not-a-date' });
  eq(nextScheduleDate({ scope: 'unit-bad', start: '2026-03-03' }), '2026-03-03T00:00:00', '坏 next → 重新初始化');
  store.kvSet(k, { at: 1, next: '2026-02-30T00:00:00' }); // 形态合法但日期不存在
  eq(nextScheduleDate({ scope: 'unit-bad', start: '2026-03-03' }), '2026-03-03T00:00:00', '不存在的日期 → 重新初始化');
  store.kvSet(k, { at: 1, next: null });
  eq(nextScheduleDate({ scope: 'unit-bad', start: '2026-03-03' }), '2026-03-03T00:00:00', 'next 为 null → 重新初始化');
}
{
  // 非法入参：中文提示 + 不写 kv（不能把坏 start 静默解析成 Invalid Date）
  let msg = '';
  try { nextScheduleDate({ scope: 'unit-bad-start', start: '2026/11/07' }); } catch (e) { msg = e.message; }
  ok(msg.includes('YYYY-MM-DD') && msg.includes('立即发布'), `非法 start 抛中文提示（实测：${msg}）`);
  eq(store.kvGet(SCHEDULE_KV_PREFIX + 'unit-bad-start'), null, '非法 start 不写 kv');
  let msg2 = '';
  try { nextScheduleDate({ scope: 'unit-bad-start', start: '2026-02-30' }); } catch (e) { msg2 = e.message; }
  ok(msg2.includes('YYYY-MM-DD'), '不存在的日期（2 月 30 日）同样被拒');
  let msg3 = '';
  try { nextScheduleDate({ scope: '' }); } catch (e) { msg3 = e.message; }
  ok(msg3.includes('scope'), '空 scope 被拒');
}
{
  // scope 隔离：任务与任务、任务与助手互不串台（用 unit: 前缀，避免占住后面助手链路要用的 assistant scope）
  const a1 = nextScheduleDate({ scope: 'unit:task-a', start: '2026-05-01' });
  const b1 = nextScheduleDate({ scope: 'unit:task-b', start: '2026-06-01' });
  const s1 = nextScheduleDate({ scope: 'unit:assistant', start: '2026-07-01' });
  eq([a1, b1, s1], ['2026-05-01T00:00:00', '2026-06-01T00:00:00', '2026-07-01T00:00:00'], '三个 scope 各自独立首访');
  eq(nextScheduleDate({ scope: 'unit:task-a' }), '2026-05-02T00:00:00', 'unit:task-a 只推进自己的游标');
}

// ============ 2. publishTask：publish 状态逐日顺延 ============
console.log('\n== publishTask 排程接入 ==');
const taskA = await makeTask('排程任务', 2);
// 同一替身贯穿整个任务生命周期：posts 存档是「清台账后按 slug 复联」的远端前提
const wpA = mockWp();
{
  const rep = await publishTask({ taskId: taskA.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: wpA }, cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07' } });
  ok(rep.ok, '发布整体成功');
  eq(wpA.created.map(c => c.date), ['2026-11-07T00:00:00', '2026-11-08T00:00:00'], '(a) 两次 createPost 的 date 逐日顺延');
  eq(rep.posts.map(p => p.date), ['2026-11-07T00:00:00', '2026-11-08T00:00:00'], '报告 posts 条目带 date');
  eq(rep.schedule.applied, true, '报告标记排程生效');
  const led = store.kvGet('wp:publish:' + taskA.id).posts;
  ok(Object.values(led).every(p => RE_WP_DATE.test(String(p.date || ''))), '台账逐单元登记已分配日期');
  eq(store.kvGet('wp:schedule:task:' + taskA.id).next, '2026-11-09T00:00:00', '游标推进到第三个槽位');
}
{
  // 重启模拟：新进程只会从 kv 读到上面的 next（SQLite 持久化），此处按同样口径续读
  const before = store.kvGet('wp:schedule:task:' + taskA.id);
  eq(before.next, '2026-11-09T00:00:00', '(c) 重启后游标仍在（kv 落 SQLite，不随进程消亡）');
  await addChapter(taskA, '003.001_快速开始.md', '3.1 快速开始');
  const createdBefore = wpA.created.length, updatedBefore = wpA.updated.length;
  const rep = await publishTask({ taskId: taskA.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: wpA }, cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07' } });
  eq(wpA.created.slice(createdBefore).map(c => c.date), ['2026-11-09T00:00:00'], '(c) 新章节从上次游标继续，而非重置回起始日期');
  eq(rep.unchanged.length, 2, '已发过的两篇仍 unchanged（零 WP 写调用）');
  eq(rep.unchanged.map(u => u.date), ['2026-11-07T00:00:00', '2026-11-08T00:00:00'], '未变单元展示台账已登记时间');
  eq(wpA.created.length, createdBefore + 1, '只有新章节走 createPost');
  eq(wpA.updated.length, updatedBefore, '未变路径零 updatePost');
}
{
  // (d) 清台账（显式恢复动作）后重发：按 slug 复联走 update，排程游标不归零
  store.kvSet('wp:publish:' + taskA.id, { at: 1, posts: {} });
  const cursorBefore = store.kvGet('wp:schedule:task:' + taskA.id).next;
  const createdBefore = wpA.created.length;
  const rep = await publishTask({ taskId: taskA.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: wpA }, cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07' } });
  ok(rep.posts.every(p => p.action === 'updated'), '清台账重发全部走 update（slug 复联）');
  eq(wpA.created.length, createdBefore, '复联路径零新建');
  const dates = wpA.updated.map(u => u.date).filter(Boolean);
  eq(dates.length, 3, '复联更新也携带 date');
  ok(!dates.includes('2026-11-07T00:00:00'), `(d) 游标未归零（未重新分配起始日，实测 ${JSON.stringify(dates)}）`);
  ok(store.kvGet('wp:schedule:task:' + taskA.id).next !== cursorBefore, '游标继续前进');
  // 复联成功后日期回写台账，后续内容变更复用原槽位（不随游标漂移）
  const led = store.kvGet('wp:publish:' + taskA.id).posts;
  ok(Object.values(led).every(p => RE_WP_DATE.test(String(p.date || ''))), '复联后台账重新登记日期');
  const slotA = Object.values(led)[0].date;
  await writeFile(join(taskA.outputDir, 'targets', '1_测试站点', '01_测试站点', '001_概述', '001.001_项目简介.md'),
    '---\ntitle: "1.1 项目简介（改版）"\n---\n\n# 1.1 项目简介（改版）\n\n正文改了。\n');
  const wp2 = mockWp();
  await publishTask({ taskId: taskA.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: wp2 }, cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07' } });
  const up = wp2.updated.find(u => u.title === '1.1 项目简介（改版）');
  ok(!!up, '内容变更走 update');
  eq(up.date, slotA, '内容变更复用台账原槽位（不随游标漂移）');
}
{
  // (b) status=draft：不分配日期、不下发 date、不建游标
  const taskB = await makeTask('草稿任务', 2);
  const wp = mockWp();
  const rep = await publishTask({ taskId: taskB.id, options: { status: 'draft' }, deps: { minio: mockMinio, wp }, cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07' } });
  ok(rep.ok && wp.created.length === 2, '草稿发布成功');
  ok(wp.created.every(c => !('date' in c)), '(b) createPost 载荷无 date 键');
  eq(store.kvGet('wp:schedule:task:' + taskB.id), null, '(b) 草稿不创建排程游标');
  eq(rep.schedule.applied, false, '报告标记排程未生效');
  ok(String(rep.schedule.reason || '').includes('draft'), `报告说明未生效原因（实测：${rep.schedule.reason}）`);
  ok(Object.values(store.kvGet('wp:publish:' + taskB.id).posts).every(p => p.date === undefined), '草稿台账不写 date');
  // 默认状态来自配置：wpDefaultStatus=draft 时同样不排程
  const taskC = await makeTask('默认草稿任务', 1);
  const wp2 = mockWp();
  await publishTask({ taskId: taskC.id, options: {}, deps: { minio: mockMinio, wp: wp2 }, cfgRaw: { wpCategoryEnabled: false, wpDefaultStatus: 'draft', wpScheduleStart: '2026-11-07' } });
  ok(wp2.created.every(c => !('date' in c)) && store.kvGet('wp:schedule:task:' + taskC.id) === null, '配置级默认 draft 也不排程');
  // 试运行：只说明不分配
  const taskD = await makeTask('试运行任务', 2);
  const wp3 = mockWp();
  const repDry = await publishTask({ taskId: taskD.id, options: { status: 'publish', dryRun: true }, deps: { minio: mockMinio, wp: wp3 }, cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07' } });
  ok(repDry.dryRun && repDry.posts.length === 0 && wp3.created.length === 0, '试运行不发文');
  eq(store.kvGet('wp:schedule:task:' + taskD.id), null, '试运行不创建游标');
  eq(repDry.schedule.applied, false, '试运行报告说明排程未分配');
}
{
  // 非法 wpScheduleStart：单元错误 + 中文提示，不写 WP、不推进游标
  const taskE = await makeTask('坏起始日期任务', 1);
  const wp = mockWp();
  const rep = await publishTask({ taskId: taskE.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp }, cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026/11/07' } });
  ok(!rep.ok && rep.failures === 1, '非法起始日期 → 该单元失败');
  ok(String(rep.errors[0].error || '').includes('YYYY-MM-DD'), `失败文案中文可读（实测：${rep.errors[0].error}）`);
  eq(wp.created.length, 0, '非法起始日期不下发 date、不建文');
  eq(store.kvGet('wp:schedule:task:' + taskE.id), null, '非法起始日期不写游标');
}

// ============ 3. configStore：wpScheduleStart 正则校验 ============
console.log('\n== configStore wpScheduleStart 校验 ==');
{
  // 只测拒绝路径：accept 分支会 persist 写 data/config.json（仓库真实配置），单测不碰磁盘
  const configStore = await import('../src/config/configStore.mjs');
  eq(configStore.getConfigRaw().wpScheduleStart, '', 'DEFAULTS 空串 = 立即发布（存量 config.json 无该键时同样读回空）');
  const r1 = await configStore.setConfig({ wpScheduleStart: '2026/11/07' });
  ok(r1.ok === false && (r1.errors || []).some(e => e.includes('YYYY-MM-DD') && e.includes('立即发布')), `非法格式被拒（实测：${JSON.stringify(r1.errors)}）`);
  const r2 = await configStore.setConfig({ wpScheduleStart: 20261107 });
  ok(r2.ok === false && (r2.errors || []).some(e => e.includes('YYYY-MM-DD')), '数字形态同样被拒');
  const r3 = await configStore.setConfig({ wpScheduleStart: '2026-11-7' });
  ok(r3.ok === false, '缺位的月/日被拒');
}

// ============ 4. 助手链路：resolveAssistantDate + publishMarkdown ============
console.log('\n== 发布助手链路 ==');
{
  const calls = [];
  const wp = {
    async findBySlug() { return null; },
    async findByTitle() { return []; },
    async createPost(p) { calls.push(p); return { id: 1, link: '', status: p.status }; },
    async ensureCategory() { return null; },
    async ensureTag() { return null; },
  };
  const cfg = { wpDefaultStatus: 'draft', wpScheduleStart: '2026-12-01' };
  // status=publish → 排程分配，且下发值匹配 RE_WP_DATE
  const d1 = resolveAssistantDate({ status: 'publish' }, cfg);
  ok(RE_WP_DATE.test(d1.date), `(e) publish 时分配 date 且匹配 RE_WP_DATE（实测 ${d1.date}）`);
  eq(d1.date, '2026-12-01T00:00:00', '首篇用排程起始日 00:00');
  eq(d1.allocated, true, 'publish 排程分配 → allocated=true（失败应归还槽位）');
  const r1 = await publishMarkdown({ markdown: '# 助手甲\n正文', options: { status: 'publish', date: d1.date }, deps: { wp }, cfgRaw: { wpDedupeMode: 'off' } });
  eq(r1.action, 'created', '助手发布走新建');
  eq(calls[0].date, '2026-12-01T00:00:00', '(e) createPost 收到排程 date');
  const d2 = resolveAssistantDate({ status: 'publish' }, cfg);
  eq(d2.date, '2026-12-02T00:00:00', '助手第二篇顺延一天（跨请求续增）');
  eq(store.kvGet('wp:schedule:assistant').next, '2026-12-03T00:00:00', '助手游标独立落 kv');
  // status=draft → 无 date
  const d3 = resolveAssistantDate({ status: 'draft' }, cfg);
  eq(d3.date, '', 'draft 不分配 date');
  eq(d3.allocated, false, 'draft → allocated=false（无槽位可归还）');
  const r3 = await publishMarkdown({ markdown: '# 助手乙\n正文', options: { status: 'draft', date: d3.date }, deps: { wp }, cfgRaw: { wpDedupeMode: 'off' } });
  ok(!('date' in calls[1]), '(e) draft 的 createPost 载荷无 date 键');
  // 默认状态兜底：未传 status 时按 cfg.wpDefaultStatus 决策
  eq(resolveAssistantDate({}, { wpDefaultStatus: 'publish', wpScheduleStart: '2026-12-01' }).date, '2026-12-03T00:00:00', '未传 status → 按配置默认状态排程');
  eq(resolveAssistantDate({}, { wpDefaultStatus: 'draft', wpScheduleStart: '2026-12-01' }).date, '', '默认 draft → 不排程');
  eq(resolveAssistantDate({}, {}).date, '', '无配置无 status → 兜底 draft，不排程');
  // 显式 date 覆盖排程（且不消耗槽位）
  const before = store.kvGet('wp:schedule:assistant').next;
  const dExp = resolveAssistantDate({ status: 'publish', date: '2027-01-02T03:04:05' }, cfg);
  eq(dExp.date, '2027-01-02T03:04:05', '显式 date 覆盖排程');
  eq(dExp.allocated, false, '显式 date → allocated=false（未占槽，失败不得归还）');
  eq(store.kvGet('wp:schedule:assistant').next, before, '覆盖排程不推进游标');
  const r4 = await publishMarkdown({ markdown: '# 助手丙\n正文', options: { status: 'publish', date: '2027-01-02T03:04:05' }, deps: { wp }, cfgRaw: { wpDedupeMode: 'off' } });
  eq(calls[2].date, '2027-01-02T03:04:05', '指定时间原样下发');
  // 助手 scope 与任务 scope 隔离
  ok(store.kvGet('wp:schedule:task:' + taskA.id).next !== store.kvGet('wp:schedule:assistant').next, '助手与任务游标互不干扰');
}

// ============ 5. 复核修复：status 单一真源 + 失败归还槽位 + 助手 scope 口径 ============
console.log('\n== 复核修复：status 单一真源（MUST-FIX） ==');
{
  // effectiveStatus 是「文章最终状态」的唯一真源：显式 status → front-matter status → 配置默认 → draft
  eq(effectiveStatus({ status: 'publish', fmStatus: 'draft', defaultStatus: 'draft' }), 'publish', '显式 status 优先');
  eq(effectiveStatus({ status: '', fmStatus: 'publish', defaultStatus: 'draft' }), 'publish', 'front-matter status 次之（空串视为未填）');
  eq(effectiveStatus({ fmStatus: 'publish', defaultStatus: 'draft' }), 'publish', 'front-matter 优先于配置默认');
  eq(effectiveStatus({ defaultStatus: 'publish' }), 'publish', '配置默认兜底');
  eq(effectiveStatus({}), 'draft', '全空兜底 draft');
  eq(effectiveStatus({ status: 'draft', fmStatus: 'publish' }), 'draft', '显式 draft 覆盖 front-matter publish');

  // 复核报告指出的可达路径：请求体不传 status、markdown front-matter 写 status: publish、
  // 配置默认 wpDefaultStatus=draft（出厂默认）——此前排程判 draft 不排程、发布却按 publish 立即上线。
  const cfgDraft = { wpDefaultStatus: 'draft', wpScheduleStart: '2026-12-01' };
  const dFm = resolveAssistantDate({}, cfgDraft, 'publish');
  ok(RE_WP_DATE.test(dFm.date), `front-matter status=publish → 排程照常分配（实测 ${dFm.date}）`);
  eq(dFm.allocated, true, 'front-matter status=publish 分配槽位 → allocated=true');
  eq(resolveAssistantDate({}, cfgDraft, '').date, '', '无 front-matter status 且默认 draft → 不排程');
  // 反向：请求体显式 status 仍压过 front-matter
  const dBody = resolveAssistantDate({ status: 'draft' }, cfgDraft, 'publish');
  eq(dBody.date, '', '请求体 draft 压过 front-matter publish → 不排程');
  eq(dBody.allocated, false, '请求体 draft → allocated=false');
  // publishMarkdown 本体也走同一真源：front-matter publish + 无 options.status → 实际按 publish 发布
  const calls = [];
  const wpFm = {
    findBySlug: async () => null, findByTitle: async () => [],
    createPost: async (p) => { calls.push(p); return { id: 31, link: '', status: p.status }; },
    ensureCategory: async () => null, ensureTag: async () => null,
  };
  const repFm = await publishMarkdown({
    markdown: '---\ntitle: FM 状态\nstatus: publish\n---\n# FM 状态\n正文',
    options: {}, deps: { wp: wpFm }, cfgRaw: { wpDedupeMode: 'off', wpDefaultStatus: 'draft' },
  });
  eq(calls[0].status, 'publish', 'publishMarkdown 用 front-matter status（与排程判定同源）');
  eq(repFm.post.status, 'publish', '发布结果 status=publish');

  // 同源口径（复核发现的同类漂移）：front-matter 的 date 与请求体的 date 同为「显式指定」，
  // 都优先于排程槽位且不占槽位。此前路由层只看 body.date，front-matter 写了 date 会被排程槽位盖掉。
  const dFmDate = resolveAssistantDate({}, cfgDraft, { status: 'publish', date: '2027-05-05T10:00:00' });
  eq(dFmDate.date, '2027-05-05T10:00:00', 'front-matter date 优先于排程槽位');
  eq(dFmDate.allocated, false, 'front-matter date → allocated=false（未占槽，失败不得归还）');
  const cursorBeforeFmDate = store.kvGet(SCHEDULE_KV_PREFIX + 'assistant')?.next;
  const dFmDate2 = resolveAssistantDate({}, cfgDraft, { status: 'publish', date: '2027-05-05T10:00:00' });
  eq(dFmDate2.date, '2027-05-05T10:00:00', 'front-matter date 重复调用结果稳定');
  eq(store.kvGet(SCHEDULE_KV_PREFIX + 'assistant')?.next, cursorBeforeFmDate, 'front-matter date 不占排程槽位（游标未推进）');
  // 请求体 date 仍压过 front-matter date
  eq(resolveAssistantDate({ date: '2027-06-06T11:11:11' }, cfgDraft, { status: 'publish', date: '2027-05-05T10:00:00' }).date,
    '2027-06-06T11:11:11', '请求体 date 压过 front-matter date');
}

console.log('\n== 复核修复：发布失败归还槽位（SHOULD-FIX） ==');
{
  const k = SCHEDULE_KV_PREFIX + 'unit-rollback';
  store.kvSet(k, { at: 1, next: '2026-03-02T00:00:00' });
  eq(rollbackScheduleDate({ scope: 'unit-rollback', date: '2026-03-01T00:00:00' }), true, '游标恰为「本篇+1 天」→ 归还成功');
  eq(store.kvGet(k).next, '2026-03-01T00:00:00', '归还后游标回退到本篇日期（重试不跳日）');
  eq(rollbackScheduleDate({ scope: 'unit-rollback', date: '2026-02-01T00:00:00' }), false, '非当前槽位 → 不归还（防与后来者撞期）');
  eq(store.kvGet(k).next, '2026-03-01T00:00:00', '不归还时游标保持不变');
  eq(rollbackScheduleDate({ scope: 'unit-rollback', date: '' }), false, '空 date → 不归还');
  eq(rollbackScheduleDate({ scope: '', date: '2026-03-01T00:00:00' }), false, '空 scope → 不归还');
  // 归还后游标已停在本篇日期（不再等于「本篇+1 天」）→ 再次归还同一槽位会被拒绝（不重复回退）
  eq(rollbackScheduleDate({ scope: 'unit-rollback', date: '2026-03-01T00:00:00' }), false, '已归还的槽位不重复归还（游标已停在本篇）');
}

console.log('\n== 复核修复：助手 scope 口径（SHOULD-FIX） ==');
{
  // 助手侧定为单序列（单管理员模型；按会话拆会破坏「跨登录续增」且会让两篇占用同一日期）
  eq(assistantScopeFor({}), 'assistant', '助手 scope 固定 assistant');
  eq(assistantScopeFor({ wpSiteUrl: 'http://wp.test' }), 'assistant', '配置变化不影响助手 scope（跨重启续增）');
  ok(store.kvGet(SCHEDULE_KV_PREFIX + 'task:' + taskA.id).next !== store.kvGet(SCHEDULE_KV_PREFIX + 'assistant').next,
    '助手与任务 scope 仍严格隔离（不同任务/会话不混进同一序列）');
}

console.log('\n== 复核修复：批量链路失败归还槽位（SHOULD-FIX） ==');
{
  // 构造一个「createPost 抛错」的任务：首篇失败 → 槽位归还 → 重试复用同一日期（不跳日）
  const taskF = await makeTask('失败归还任务', 1);
  const failingWp = {
    ...mockWp(),
    createPost: async () => { throw new Error('WP 502：模拟远端失败'); },
  };
  const scope = 'task:' + taskF.id;
  const rep1 = await publishTask({ taskId: taskF.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: failingWp }, cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07' } });
  ok(!rep1.ok && rep1.failures === 1, '首篇失败 → 该单元报错');
  // 归还后游标停在本篇日期（而非推进到下一天）——kv 行仍在，但 next 已回退
  eq(store.kvGet(SCHEDULE_KV_PREFIX + scope).next, '2026-11-07T00:00:00', '失败 → 槽位归还（游标回退到本篇日期，未消耗槽位）');
  // 重试（WP 恢复正常）→ 复用同一起始日期，不跳日
  const okWp = mockWp();
  const rep2 = await publishTask({ taskId: taskF.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: okWp }, cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07' } });
  ok(rep2.ok, '重试成功');
  eq(okWp.created.map(c => c.date), ['2026-11-07T00:00:00'], '重试复用同一日期（失败不跳日、无空洞）');
}

console.log('\n== 复核修复：助手路由 handler 集成（MUST-FIX 回归：显式 date 不得归还槽位）==');
{
  // 这是复核报告的回归用例：助手链路曾把「失败归还槽位」无条件作用于任何 truthy scheduleDate，
  // 包含从未占槽的显式 date → 当显式日期恰好等于最近一次自动槽位时，rollbackScheduleDate 的
  // 「游标 next === 本篇+1天」守卫误判通过，游标被错误回退 → 下一篇自动发布复用已用日期 → 撞期。
  // 本用例走真实路由 handler（POST /api/wp/publish）+ 真实 HTTP mock WP，端到端验证该不变量。
  const routes = {};
  registerWpRoutes((method, path, handler) => { routes[`${method} ${path instanceof RegExp ? 're' : path}`] = handler; });
  const publishHandler = routes['POST /api/wp/publish'];
  ok(typeof publishHandler === 'function', 'POST /api/wp/publish 已注册');

  // WP mock：createPost 由测试通过 failMode 开关控制成败；返回 WP REST 的真实字段形态
  const wpState = { failMode: false, created: [] };
  const srv = await startServer((req, res, url, bodyBuf) => {
    if (req.method === 'POST' && url.pathname === '/wp-json/wp/v2/posts') {
      if (wpState.failMode) return jsonRes(res, 500, { code: 'internal_server_error', message: '模拟 WP 故障' });
      const body = JSON.parse(bodyBuf || '{}');
      wpState.created.push(body);
      return jsonRes(res, 201, { id: 9001, link: 'http://wp.test/?p=9001', status: body.status, slug: body.slug, date: body.date });
    }
    // dedupe=off 不会走到 posts 查询；其余一律 404
    jsonRes(res, 404, { code: 'rest_no_route' });
  });

  // 把 WP 站点/账号/排程配置注入 configStore 内存缓存（与 unit-llm-config.mjs 同口径：不改磁盘）
  const cfg = configStore.getConfigRaw();
  const cfgSnap = {};
  for (const k of ['wpSiteUrl', 'wpUsername', 'wpAppPassword', 'wpDefaultStatus', 'wpScheduleStart', 'wpDedupeMode', 'wpTimeoutMs', 'wpImageTarget']) {
    cfgSnap[k] = cfg[k];
  }
  cfg.wpSiteUrl = srv.url;
  cfg.wpUsername = 'admin';
  cfg.wpAppPassword = 'app-pwd';
  cfg.wpDefaultStatus = 'draft';   // 出厂默认
  cfg.wpScheduleStart = '2026-11-07';
  cfg.wpDedupeMode = 'off';        // 不查重，直接建文（隔离排程变量）
  cfg.wpTimeoutMs = 15000;
  cfg.wpImageTarget = 'none';

  const scopeKey = SCHEDULE_KV_PREFIX + 'assistant';
  // 上文各节已推进过助手游标；本节要按 wpScheduleStart='2026-11-07' 起算，故先重置该 scope 的游标
  // （只动本测试建的 kv 行，不碰真实 app.db——本文件整体跑在 :memory: 库上）
  store.kvSet(scopeKey, null);
  try {
    // ① 自动发 A = 2026-11-07（publish，未手填日期 → 走排程槽位）
    wpState.failMode = false;
    let res1 = fakeRes();
    await publishHandler({ req: fakeReq({ markdown: '# 自动甲\n正文', status: 'publish', uploadImages: false }), res: res1, url: new URL('http://127.0.0.1/api/wp/publish') });
    eq(wpState.created.length, 1, '自动发 A：WP 收到 1 次建文');
    eq(wpState.created[0].date, '2026-11-07T00:00:00', '自动发 A 分到起始日 2026-11-07');
    eq(store.kvGet(scopeKey).next, '2026-11-08T00:00:00', '自动发 A 后游标推进到 2026-11-08');

    // ② 自动发 B = 2026-11-08（游标再推进一格 → next=2026-11-09）
    res1 = fakeRes();
    await publishHandler({ req: fakeReq({ markdown: '# 自动乙\n正文', status: 'publish', uploadImages: false }), res: res1, url: new URL('http://127.0.0.1/api/wp/publish') });
    eq(wpState.created.length, 2, '自动发 B：WP 收到第 2 次建文');
    eq(wpState.created[1].date, '2026-11-08T00:00:00', '自动发 B 分到 2026-11-08');
    eq(store.kvGet(scopeKey).next, '2026-11-09T00:00:00', '自动发 B 后游标 next=2026-11-09');

    // ③ 用户显式指定 date=2026-11-08（== 最近一次自动槽位）并让 WP 故障 → 发布失败
    wpState.failMode = true;
    const res3 = fakeRes();
    await publishHandler({
      req: fakeReq({ markdown: '# 显式丙\n正文', status: 'publish', date: '2026-11-08T00:00:00', uploadImages: false }),
      res: res3, url: new URL('http://127.0.0.1/api/wp/publish'),
    });
    eq(JSON.parse(res3.body).ok, false, '显式 date + WP 故障 → 返回 502/失败');
    eq(wpState.created.length, 2, '显式 date 发布失败 → 没有新文章落库');
    // 【回归核心断言】显式 date 从未占槽，绝不能归还 → 游标必须仍停在 2026-11-09
    eq(store.kvGet(scopeKey).next, '2026-11-09T00:00:00', '显式 date 失败后游标【不得】回退（修复前会被错误回退到 2026-11-08）');

    // ④ WP 恢复，下一篇自动发布必须拿到 2026-11-09，与 B 的 2026-11-08 不撞期
    wpState.failMode = false;
    res1 = fakeRes();
    await publishHandler({ req: fakeReq({ markdown: '# 自动丁\n正文', status: 'publish', uploadImages: false }), res: res1, url: new URL('http://127.0.0.1/api/wp/publish') });
    eq(wpState.created.length, 3, '下一篇自动发布：WP 收到第 3 次建文');
    eq(wpState.created[2].date, '2026-11-09T00:00:00', '下一篇自动发布拿到 2026-11-09（与 B 的 2026-11-08 不撞期）');
    const dates = wpState.created.map(c => c.date);
    eq(dates.length, new Set(dates).size, `三篇文章日期互不重复（实测 ${JSON.stringify(dates)}）`);
    ok(!(dates.includes('2026-11-07T00:00:00') && dates.includes('2026-11-08T00:00:00') && dates.filter(d => d === '2026-11-08T00:00:00').length > 1),
      '无任何日期被两篇文章同时占用');

    // ⑤ 对照组：同样失败但走的是排程槽位（未显式填 date）→ 应当归还，重试复用同一日期
    // 此时游标 next=2026-11-10（④ 已把 2026-11-09 分配出去），故本篇分配到的槽位是 2026-11-10
    wpState.failMode = true;
    const res5 = fakeRes();
    await publishHandler({ req: fakeReq({ markdown: '# 自动戊\n正文', status: 'publish', uploadImages: false }), res: res5, url: new URL('http://127.0.0.1/api/wp/publish') });
    eq(JSON.parse(res5.body).ok, false, '走排程槽位且 WP 故障 → 返回失败');
    eq(store.kvGet(scopeKey).next, '2026-11-10T00:00:00', '走排程槽位失败 → 槽位归还（游标回退到本篇 2026-11-10，不跳日）');
    wpState.failMode = false;
    res1 = fakeRes();
    await publishHandler({ req: fakeReq({ markdown: '# 自动戊\n正文', status: 'publish', uploadImages: false }), res: res1, url: new URL('http://127.0.0.1/api/wp/publish') });
    eq(wpState.created[wpState.created.length - 1].date, '2026-11-10T00:00:00', '重试复用归还的槽位 2026-11-10（不跳日、不撞期）');
    const dates2 = wpState.created.map(c => c.date);
    eq(dates2.length, new Set(dates2).size, `全流程文章日期互不重复（实测 ${JSON.stringify(dates2)}）`);
  } finally {
    // 还原 configStore 内存缓存（不改磁盘 data/config.json）
    for (const [k, v] of Object.entries(cfgSnap)) cfg[k] = v;
    reloadSettings();
    await srv.close();
  }
}

await rm(TMP, { recursive: true, force: true });
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);