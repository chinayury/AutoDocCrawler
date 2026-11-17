// 定时发布策略单元测试（离线：内存库 + mock WP 客户端，零外网、零磁盘配置写入）
// 运行：node tests/unit-schedule-strategy.mjs；断言失败即非零退出。
// 覆盖（对应设计文档 docs/scheduled-publish-design.md §四 用例 1-56）：
//   schedule.mjs：scheduleStrategyOf 解析、定点循环复用、随机不重复/容量截断、v2 游标形态、
//     v1↔v2 迁移/降级、跨天推进、坏数据自愈、起始早于当前补发、非法策略抛错不写 kv、v2 回滚守卫
//   publishTask：批量 N>1、随机截断 warn 事件（run 内去重）、失败回滚、台账槽位复用、报告 additive 字段、
//     assignedDate 按单元重置（评审 high：现状悬挂指针缺陷修复）
//   助手链路：resolveAssistantDate 策略生效、显式 date 覆盖、handler 集成归还、截断告警 HTTP 透出 + log.warn
//   configStore：6 新键校验/默认值、patternMsg 专属文案、跨字段块合并读取、off+startTime 配套拒绝
//   admin.html：静态契约（控件 id / 回填 ?? 语义 / 保存两类口径 / 显隐逻辑 / hint 文案）
// 磁盘纪律：configStore 的 accept 路径会写 data/config.json，故仅有的两个 accept 用例（32/42）在开跑前
// 备份原文件字节 + 快照内存缓存，结束后原样恢复；其余一律只走拒绝路径（reject 在 persist 之前返回）。
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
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
// 本地墙钟秒级串 → 当日分钟数（随机窗口断言用）
const minOf = (s) => Number(String(s).slice(11, 13)) * 60 + Number(String(s).slice(14, 16));
// 本地墙钟秒级串 → +N 天后的同形态串（降级自愈断言用；与 schedule.mjs 的 shiftDays 同口径）。
// 非法输入返回 ''：让 eq 报出清晰的期望/实际对比，而不是在这里先炸 TypeError。
function plusDays(s, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(String(s ?? ''));
  if (!m) return '';
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), 0);
  d.setDate(d.getDate() + n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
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
// 假 req/res：readBody 只需要 stream 语义（与 tests/unit-schedule.mjs 同口径）
function fakeReq(body) {
  const text = JSON.stringify(body);
  const s = new Readable({ read() {} });
  s.push(text); s.push(null);
  return { headers: { 'content-length': Buffer.byteLength(text) }, on: (...a) => s.on(...a), destroy: () => s.destroy() };
}
function fakeRes() { return { writeHead() { return this; }, end(body) { this.body = body; } }; }

const { RE_SCHEDULE_DATE, RE_WP_DATE, SCHEDULE_KV_PREFIX, nextScheduleSlot, nextScheduleDate,
  rollbackScheduleDate, scheduleStrategyOf, assistantScopeFor, formatWpDate } = await import('../src/publisher/schedule.mjs');
const { publishTask } = await import('../src/publisher/publish.mjs');
const { resolveAssistantDate, register: registerWpRoutes } = await import('../src/server/routes/wp.routes.mjs');
const { log } = await import('../src/core/log.mjs');
const configStore = await import('../src/config/configStore.mjs');
const { reload: reloadSettings } = await import('../src/config/config.mjs');
const store = await import('../src/db/store.mjs');
store.setDbPath(':memory:');
store.getDb(); // 触发建表（kv / task_events 表在其中）

const TMP = join(ROOT, 'data', 'tmp-schedule-strategy');
await rm(TMP, { recursive: true, force: true });

// 造一个「产品布局」任务产物（与 tests/unit-schedule.mjs 同口径）：
// <task>/targets/<N>_<site>/<NN>_<site>/<栏目>/NNN.NNN_章节.md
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
// 在指定栏目追加一个章节文件（「重启后续增」/「新一轮新单元」场景；路径按全路径 localeCompare 排序）
async function addChapterFile(task, dir, file, title, body = '追加章节正文。') {
  const siteRoot = join(task.outputDir, 'targets', '1_测试站点', '01_测试站点');
  await mkdir(join(siteRoot, dir), { recursive: true });
  await writeFile(join(siteRoot, dir, file), `---\ntitle: "${title}"\n---\n\n# ${title}\n\n${body}\n`);
}
// 改写一个既有章节的内容（触发「内容变更走 update」路径）
async function rewriteChapter(task, dir, file, title) {
  const siteRoot = join(task.outputDir, 'targets', '1_测试站点', '01_测试站点');
  await writeFile(join(siteRoot, dir, file), `---\ntitle: "${title}"\n---\n\n# ${title}\n\n正文改了（新版）。\n`);
}

// mock WP：完整记录 createPost/updatePost 载荷（含 date），可按 slug 复联（与 unit-schedule.mjs 同口径）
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

// 确定性随机源：固定步进 LCG（不依赖 Math.random；同 seed 逐次可复现，口径 8）
function lcg(seed) {
  let s = (Number(seed) >>> 0) || 1;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
// 常用策略构造（合法输入；非法输入走 scheduleStrategyOf 抛错路径，见用例 15）
const fixedStrategy = (perDay, times) => scheduleStrategyOf({ wpScheduleMode: 'fixed', wpSchedulePerDay: perDay, wpScheduleFixedTimes: times });
const randomStrategy = (perDay, from, to) => scheduleStrategyOf({ wpScheduleMode: 'random', wpSchedulePerDay: perDay, wpScheduleRandomFrom: from, wpScheduleRandomTo: to });

// ============ 1-4. 定点模式：循环复用 / 顺序保留 ============
console.log('\n== 定点时刻（fixed） ==');
{
  // 用例 1：N=1 单时刻——首日取该时刻，次日 +1 天
  const s = fixedStrategy(1, '09:30');
  eq(nextScheduleSlot({ scope: 'u-fix1', start: '2026-11-07', strategy: s }).date, '2026-11-07T09:30:00', '定点 N=1：首日取该时刻');
  eq(nextScheduleSlot({ scope: 'u-fix1', strategy: s }).date, '2026-11-08T09:30:00', '定点 N=1：次日 +1 天');
}
{
  // 用例 2：N=3 列表 2 项——同日循环复用（09:00,15:00,09:00），次日重新从列表头取用
  const s = fixedStrategy(3, '09:00,15:00');
  const got = [];
  for (let i = 0; i < 4; i++) got.push(nextScheduleSlot({ scope: 'u-fix2', start: '2026-11-07', strategy: s }).date);
  eq(got, ['2026-11-07T09:00:00', '2026-11-07T15:00:00', '2026-11-07T09:00:00', '2026-11-08T09:00:00'],
    '定点 N=3 列表 2 项：循环复用，次日重新从列表头');
}
{
  // 用例 3：列表顺序保留（输入 15:00,09:00 → 按输入序分配，不排序）
  const s = fixedStrategy(2, '15:00,09:00');
  const got = [];
  for (let i = 0; i < 2; i++) got.push(nextScheduleSlot({ scope: 'u-fix3', start: '2026-11-07', strategy: s }).date);
  eq(got, ['2026-11-07T15:00:00', '2026-11-07T09:00:00'], '定点列表顺序保留（15:00,09:00 按输入序）');
}
{
  // 用例 4：N=列表长度——恰好无循环
  const s = fixedStrategy(2, '09:00,15:00');
  const got = [];
  for (let i = 0; i < 3; i++) got.push(nextScheduleSlot({ scope: 'u-fix4', start: '2026-11-07', strategy: s }).date);
  eq(got, ['2026-11-07T09:00:00', '2026-11-07T15:00:00', '2026-11-08T09:00:00'], '定点 N=列表长度：恰好无循环');
}

// ============ 5-8. 随机模式：不重复 / 升序 / 容量截断 / 跨天 ============
console.log('\n== 随机时段（random） ==');
{
  // 用例 5：固定 rng → N 个互不重复分钟点、升序、全部落在窗口内；同 seed 重放完全一致
  const s = randomStrategy(3, '09:00', '18:00');
  const r = nextScheduleSlot({ scope: 'u-rand5', start: '2026-11-07', strategy: s, rng: lcg(7) });
  const rest = store.kvGet(SCHEDULE_KV_PREFIX + 'u-rand5').left;
  const mins = [r.date, ...rest].map(minOf);
  eq(mins.length, 3, '当日计划 3 个槽位');
  ok(new Set(mins).size === 3, `3 个互不重复分钟点（实测 ${JSON.stringify(mins)}）`);
  eq([...mins].sort((a, b) => a - b), mins, '按生成序即升序');
  ok(mins.every(m => m >= 9 * 60 && m <= 18 * 60), `全部落在 09:00-18:00 窗口内（实测 ${JSON.stringify(mins)}）`);
  eq(r.warnings, [], '容量充足时无告警');
  store.kvSet(SCHEDULE_KV_PREFIX + 'u-rand5', null);
  const r2 = nextScheduleSlot({ scope: 'u-rand5', start: '2026-11-07', strategy: s, rng: lcg(7) });
  eq(r2.date, r.date, '同 seed 重放完全一致（RNG 可注入，口径 8）');
}
{
  // 用例 6：N=容量（闭区间 09:00-09:02 共 3 分钟）→ 取满全窗口、升序
  const s = randomStrategy(3, '09:00', '09:02');
  const r = nextScheduleSlot({ scope: 'u-rand6', start: '2026-11-07', strategy: s, rng: lcg(3) });
  const mins = [r.date, ...store.kvGet(SCHEDULE_KV_PREFIX + 'u-rand6').left].map(minOf);
  eq(mins, [540, 541, 542], 'N=容量：取满全窗口且升序');
  eq(r.warnings, [], 'N=容量：无截断告警');
}
{
  // 用例 6b-6e：pickDistinct 的 rng 夹紧回归（防 NaN/越界槽位静默污染游标）。
  // 注入的 rng 不保证落在 [0,1)：Math.random 恒 <1，但测试替身/其它调用方可能返回 1、负数或 NaN，
  // 未夹紧时 i + floor(u*(n-i)) 会越界取到 pool[n]=undefined，产出 'YYYY-MM-DDTNaN:NaN:00'
  // 畸形槽位并被写进 v2 游标 last（无任何报错，纯静默污染）。
  // 窗口取 09:00-09:02（容量 3 分钟）而 perDay=1：下标空间大于需求，夹紧行为直接可见。
  const s = randomStrategy(1, '09:00', '09:02');
  const cases = [
    ['6b', 'rng=()=>1（上界：Math.random 恒 <1，替身却可能返回 1）', () => 1, '2026-11-07T09:02:00'],
    ['6c', 'rng=()=>NaN（非有限值归零）', () => NaN, null],
    ['6d', 'rng=()=>-3（下界越界）', () => -3, null],
    ['6e', 'rng=()=>1.5（上界越界且非 1）', () => 1.5, null],
  ];
  for (const [no, label, rng, expect] of cases) {
    const scope = `u-clamp${no}`;
    const r = nextScheduleSlot({ scope, start: '2026-11-07', strategy: s, rng });
    if (expect) eq(r.date, expect, `用例 ${no}：${label} → 返回窗口内最后一个合法分钟点`);
    ok(RE_WP_DATE.test(r.date) && minOf(r.date) >= 540 && minOf(r.date) <= 542,
      `用例 ${no}：${label} → 返回 09:00-09:02 窗口内的合法分钟点（实测 ${r.date}）`);
    const c = store.kvGet(SCHEDULE_KV_PREFIX + scope);
    ok(!!c && RE_WP_DATE.test(c.last), `用例 ${no}：${label} → 游标 last 同属合法日期串、未被 NaN 污染（实测 ${JSON.stringify(c && c.last)}）`);
    eq(c && c.left, [], `用例 ${no}：${label} → 当日计划已耗尽（left 空）`);
  }
}
{
  // 用例 7：N>容量（09:00-09:01 共 2 分钟）→ 截断为容量个 + 告警含「容量」
  const s = randomStrategy(5, '09:00', '09:01');
  const r = nextScheduleSlot({ scope: 'u-rand7', start: '2026-11-07', strategy: s, rng: lcg(5) });
  eq(store.kvGet(SCHEDULE_KV_PREFIX + 'u-rand7').left.length + 1, 2, '截断为容量个（2 篇）');
  ok(r.warnings.length === 1 && String(r.warnings[0]).includes('容量'), `截断告警含「容量」（实测 ${JSON.stringify(r.warnings)}）`);
}
{
  // 用例 8：随机跨天——第 3 篇进入次日重新抽取；同 seed 完整重放逐槽一致
  const s = randomStrategy(2, '09:00', '09:30');
  const run = (scope) => { const rng = lcg(11); return [0, 1, 2, 3].map(() => nextScheduleSlot({ scope, start: '2026-11-07', strategy: s, rng }).date); };
  const a = run('u-rand8a'), b = run('u-rand8b');
  eq(b, a, '同 seed 完整重放逐槽一致（跨天抽取可复现）');
  eq([a[0].slice(0, 10), a[1].slice(0, 10), a[2].slice(0, 10), a[3].slice(0, 10)],
    ['2026-11-07', '2026-11-07', '2026-11-08', '2026-11-08'], '跨天推进：第 3 篇进入次日重新抽取');
  ok(new Set([a[0], a[1]].map(minOf)).size === 2 && new Set([a[2], a[3]].map(minOf)).size === 2, '两日的当日分钟点各自互不重复');
}

// ============ 9-15. v2 游标：形态 / 迁移 / 降级 / 边界 / 自愈 / 补发 / 非法策略 ============
console.log('\n== v2 游标与兼容 ==');
{
  // 用例 9：v2 游标落 kv 形态 {at,v:2,day,left,last}；连续调用跨请求续增
  const s = fixedStrategy(2, '09:00,15:00');
  const first = nextScheduleSlot({ scope: 'u-cur9', start: '2026-11-07', strategy: s });
  const c = store.kvGet(SCHEDULE_KV_PREFIX + 'u-cur9');
  eq(Object.keys(c).sort(), ['at', 'day', 'last', 'left', 'v'], 'v2 游标字段集合 {at,v,day,left,last}');
  eq(c.v, 2, 'v===2');
  ok(Number.isFinite(c.at) && c.at > 0, 'at 时间戳');
  eq(c.day, '2026-11-07', 'day=当前日计划所属日期');
  eq(c.left, ['2026-11-07T15:00:00'], 'left=当日剩余槽位（生成序）');
  eq(c.last, first.date, 'last=最近一次分配');
  eq(nextScheduleSlot({ scope: 'u-cur9', strategy: s }).date, '2026-11-07T15:00:00', '连续调用跨请求续增（同 left 消费）');
}
{
  // 用例 10：v1→v2 迁移——旧 pending 槽位原样消费一次，随后从次日起按策略
  const s = fixedStrategy(1, '09:00');
  store.kvSet(SCHEDULE_KV_PREFIX + 'u-mig10', { at: 1, next: '2026-11-05T00:00:00' });
  eq(nextScheduleSlot({ scope: 'u-mig10', strategy: s }).date, '2026-11-05T00:00:00', '迁移：首 slot 恰为旧 next 原值');
  eq(nextScheduleSlot({ scope: 'u-mig10', strategy: s }).date, '2026-11-06T09:00:00', '迁移：耗尽后从次日起按策略生成');
  eq(store.kvGet(SCHEDULE_KV_PREFIX + 'u-mig10').v, 2, '迁移后游标升级为 v2');
}
{
  // 用例 11：v2→v1 降级——取 left[0] 作 next 进入 v1 路径，之后每日一篇
  store.kvSet(SCHEDULE_KV_PREFIX + 'u-dg11', { at: 1, v: 2, day: '2026-11-05', left: ['2026-11-05T09:00:00', '2026-11-05T15:00:00'], last: '2026-11-05T15:00:00' });
  eq(nextScheduleDate({ scope: 'u-dg11' }), '2026-11-05T09:00:00', '降级：取 left[0] 作 next');
  const c = store.kvGet(SCHEDULE_KV_PREFIX + 'u-dg11');
  ok(c && c.v === undefined && c.next === '2026-11-06T09:00:00', `降级：游标写回 v1 {at,next}（实测 ${JSON.stringify(c)}）`);
  eq(nextScheduleDate({ scope: 'u-dg11' }), '2026-11-06T09:00:00', '降级：之后每日一篇 +1 天');
}
{
  // 用例 11b-11e：v2→v1 降级自愈四形态——策略被关掉后遇到坏 left，必须落入 v1 首访初始化：
  // 不抛异常、返回合法 RE_WP_DATE 串、游标写回 v1 形态且能继续每日 +1 天推进。
  // 覆盖：left 空数组 / 形状合法但日期不存在 / 形状即坏 / 非数组（字符串与 null）。
  //
  // 断言强度说明（2026-11-10 按代码评审 medium 两项补强，每条旧写法都经「临时改回 → 断言必失败」实测）：
  //   旧写法一：守卫只过 RE_WP_DATE 形状后裸 shiftDays(parseWpDate(first)) → 11c 炸裸 TypeError，
  //             被「不抛异常」断言杀死。
  //   旧写法二：反解析失败时兜底 new Date(first)（V8 宽松解析成 3 月）却把 first 原样当槽位返回 →
  //             形状断言杀不死（'2026-02-30T00:00:00' 本身满足 RE_WP_DATE），由 round-trip 断言杀死。
  //   旧写法三：initialNext 的 start 留空分支从「当前时刻」改成「今天 00:00」→ 形状/游标/推进断言全过，
  //             由「贴近当前时刻且非午夜整点」断言杀死。
  const shapes = [
    ['11b', 'left 为空数组（当日已耗尽的正常状态）', 'empty', { at: 1, v: 2, day: '2026-11-05', left: [], last: '2026-11-05T09:00:00' }],
    ['11c', "left=['2026-02-30T00:00:00']（RE_WP_DATE 形状合法但日期不存在，JS 会顺延到 3 月）", 'feb30', { at: 1, v: 2, day: '2026-11-05', left: ['2026-02-30T00:00:00'], last: 'x' }],
    ['11d', "left=['not-a-date']（形状即坏）", 'badstr', { at: 1, v: 2, day: '2026-11-05', left: ['not-a-date'], last: 'x' }],
    ['11e', 'left 非数组（字符串）', 'str', { at: 1, v: 2, day: '2026-11-05', left: '2026-11-05T09:00:00', last: 'x' }],
    ['11e', 'left 非数组（null）', 'null', { at: 1, v: 2, day: '2026-11-05', left: null, last: 'x' }],
  ];
  for (const [no, label, tag, cursor] of shapes) {
    const scope = `u-dg${tag}`;
    store.kvSet(SCHEDULE_KV_PREFIX + scope, cursor);
    let r = null, err = null;
    try { r = nextScheduleSlot({ scope }); } catch (e) { err = e; }
    ok(!err, `用例 ${no}：${label} → 不抛异常（实测 ${err ? `${err.name}: ${err.message}` : '无异常'}）`);
    ok(!!r && RE_WP_DATE.test(r.date), `用例 ${no}：${label} → 返回合法 RE_WP_DATE 日期串（实测 ${JSON.stringify(r && r.date)}）`);
    // 语义级 round-trip：RE_WP_DATE 只是形状正则，'2026-02-30T00:00:00' 这类「形状合法但日期不存在」的串
    // 能穿过它（旧写法二把 first 原样当槽位返回时，仅靠形状断言杀不死）。round-trip 相等把「必须是真实
    // 存在的墙钟时刻」钉住：不存在的日期要么反解析出 Invalid Date，要么被 V8 顺延（02-30→03-02），
    // 格式化后都不等于原串。
    const d = r ? new Date(r.date) : null;
    ok(!!d && !Number.isNaN(d.getTime()) && formatWpDate(d) === r.date,
      `用例 ${no}：${label} → 槽位串可 round-trip（真实存在的墙钟时刻，实测 ${JSON.stringify(r && r.date)}）`);
    const c = store.kvGet(SCHEDULE_KV_PREFIX + scope);
    ok(!!c && c.v === undefined && c.left === undefined && Number.isFinite(c.at) && RE_WP_DATE.test(c.next),
      `用例 ${no}：${label} → 游标写回 v1 形态 {at,next} 且 next 合法（实测 ${JSON.stringify(c)}）`);
    eq(c && c.next, plusDays(r && r.date, 1), `用例 ${no}：${label} → 自愈后 next=本篇 +1 天（v1 首访口径）`);
    // v1 首访终点：start 留空 → 当前时刻（「立即发布」语义），不是过去某天的 00:00。
    // initialNext 留空分支若被改成今天 00:00，形状/游标/推进断言全部照过，但行为从「立即发布」变成
    // 「排到过去」——用「贴近当前时刻」+「非午夜整点」双条件钉住（后者保证跨午夜运行也必失败）。
    const drift = d && !Number.isNaN(d.getTime()) ? Math.abs(d.getTime() - Date.now()) : Number.POSITIVE_INFINITY;
    const midnight = String(r && r.date).endsWith('T00:00:00');
    ok(drift < 120000 && !midnight,
      `用例 ${no}：${label} → 自愈到 v1 首访=当前时刻（期望偏离 <120000ms 且非午夜整点；实测偏离 ${drift}ms、${midnight ? '午夜整点' : '非午夜整点'}，槽位 ${JSON.stringify(r && r.date)}）`);
    if (r && RE_WP_DATE.test(r.date)) {
      eq(nextScheduleSlot({ scope }).date, plusDays(r.date, 1), `用例 ${no}：${label} → 续调用按 v1 每日 +1 天推进（游标可用）`);
    }
  }
}
{
  // 用例 12：跨天推进边界——月末（01-31→02-01）、年末（12-31→01-01）
  const s = fixedStrategy(1, '08:00');
  eq(nextScheduleSlot({ scope: 'u-m12', start: '2026-01-31', strategy: s }).date, '2026-01-31T08:00:00', '月末首篇');
  eq(nextScheduleSlot({ scope: 'u-m12', strategy: s }).date, '2026-02-01T08:00:00', '跨月 +1 天');
  eq(nextScheduleSlot({ scope: 'u-y12', start: '2026-12-31', strategy: s }).date, '2026-12-31T08:00:00', '年末首篇');
  eq(nextScheduleSlot({ scope: 'u-y12', strategy: s }).date, '2027-01-01T08:00:00', '跨年 +1 天');
}
{
  // 用例 13：坏数据自愈——v2 记录缺 left/day 形态坏 → 按 start 重新初始化
  const s = fixedStrategy(1, '08:00');
  store.kvSet(SCHEDULE_KV_PREFIX + 'u-bad13', { at: 1, v: 2, day: '2026-11-05' }); // 缺 left
  eq(nextScheduleSlot({ scope: 'u-bad13', start: '2026-11-07', strategy: s }).date, '2026-11-07T08:00:00', '缺 left → 按 start 重新初始化');
  store.kvSet(SCHEDULE_KV_PREFIX + 'u-bad13', { at: 1, v: 2, left: ['2026-11-05T08:00:00'], last: 'x' }); // 缺 day
  eq(nextScheduleSlot({ scope: 'u-bad13', start: '2026-11-07', strategy: s }).date, '2026-11-07T08:00:00', '缺 day → 按 start 重新初始化');
  store.kvSet(SCHEDULE_KV_PREFIX + 'u-bad13', { at: 1, v: 2, day: '2026-11-05', left: ['not-a-date'], last: 'x' }); // left 元素坏
  eq(nextScheduleSlot({ scope: 'u-bad13', start: '2026-11-07', strategy: s }).date, '2026-11-07T08:00:00', 'left 元素坏 → 按 start 重新初始化');
}
{
  // 用例 14：start 早于当前——槽位逐个按原时间分配，不快进到今天（口径 2 补发）
  const s = fixedStrategy(1, '08:00');
  const got = [];
  for (let i = 0; i < 3; i++) got.push(nextScheduleSlot({ scope: 'u-old14', start: '2020-01-01', strategy: s }).date);
  eq(got, ['2020-01-01T08:00:00', '2020-01-02T08:00:00', '2020-01-03T08:00:00'], '起始早于当前：逐槽按原时间分配，不快进到今天');
}
{
  // 用例 15：非法策略配置——fixed 无时刻 / random from>=to / 时刻越界（25:00）→ 中文报错且不写 kv
  const cases = [
    ['fixed 无时刻', { wpScheduleMode: 'fixed', wpSchedulePerDay: 1 }, '定点时刻列表'],
    ['random from>=to', { wpScheduleMode: 'random', wpSchedulePerDay: 1, wpScheduleRandomFrom: '18:00', wpScheduleRandomTo: '09:00' }, '起始时刻必须早于结束时刻'],
    ['时刻越界 25:00', { wpScheduleMode: 'fixed', wpSchedulePerDay: 1, wpScheduleFixedTimes: '25:00' }, '25:00'],
  ];
  for (const [label, cfg, needle] of cases) {
    let msg = '';
    try { scheduleStrategyOf(cfg); } catch (e) { msg = e.message; }
    ok(msg.includes(needle), `${label}：scheduleStrategyOf 抛中文提示（实测：${msg}）`);
  }
  // 手工构造的坏策略对象直穿 nextScheduleSlot：同样中文抛错且不写 kv（与非法 start 同形）
  const k = SCHEDULE_KV_PREFIX + 'u-badstrat15';
  let msg = '';
  try { nextScheduleSlot({ scope: 'u-badstrat15', start: '2026-11-07', strategy: { mode: 'fixed', perDay: 1, times: [] } }); } catch (e) { msg = e.message; }
  ok(msg.includes('定点时刻列表'), `坏策略对象经 nextScheduleSlot 抛中文提示（实测：${msg}）`);
  eq(store.kvGet(k), null, '坏策略不写 kv');
  let msg2 = '';
  try { nextScheduleSlot({ scope: 'u-badstrat15', start: '2026-11-07', strategy: { mode: 'weird', perDay: 1 } }); } catch (e) { msg2 = e.message; }
  ok(msg2.includes('fixed') && msg2.includes('random'), `未知 mode 抛中文提示（实测：${msg2}）`);
  eq(store.kvGet(k), null, '未知 mode 同样不写 kv');
}

// ============ 15b. T24③：assertStrategy 字符串时刻归一（校验与消费形态一致） ============
console.log('\n== T24③ 字符串时刻归一 ==');
{
  // 手工构造的策略对象用 'HH:MM' 字符串条目（API/脚本/未来调用方可注入）：assertStrategy 就地归一为
  // [h,m] 数组，buildDayPlan 的数组解构消费正确产出槽位——修复前字符串被解构成单字符
  //（'09:30' → ['0','9']）产出 T00:09:00 的完全错误时间并写进 v2 游标。
  const r1 = nextScheduleSlot({ scope: 'u-str57', start: '2026-11-07', strategy: { mode: 'fixed', perDay: 2, times: ['09:30', '15:05'] } });
  eq(r1.date, '2026-11-07T09:30:00', '字符串时刻归一：首篇取 09:30:00（非解构污染的 T00:09:00）');
  const r2 = nextScheduleSlot({ scope: 'u-str57', strategy: { mode: 'fixed', perDay: 2, times: ['09:30', '15:05'] } });
  eq(r2.date, '2026-11-07T15:05:00', '字符串时刻归一：次篇取 15:05:00');
  // 混合形态（数组 + 字符串）同批可用
  const r3 = nextScheduleSlot({ scope: 'u-str57c', start: '2026-11-07', strategy: { mode: 'fixed', perDay: 2, times: [[10, 15], '20:45'] } });
  eq(r3.date, '2026-11-07T10:15:00', '混合形态：数组条目不受影响');
  // 非法字符串时刻照旧中文抛错且不写 kv
  let msg = '';
  try { nextScheduleSlot({ scope: 'u-str57b', start: '2026-11-07', strategy: { mode: 'fixed', perDay: 1, times: ['25:00'] } }); } catch (e) { msg = e.message; }
  ok(msg.includes('25:00'), `非法字符串时刻照旧抛中文提示（实测：${msg}）`);
  eq(store.kvGet(SCHEDULE_KV_PREFIX + 'u-str57b'), null, '坏字符串不写 kv');
}

// ============ 16-19. v2 失败回滚 ============
console.log('\n== v2 回滚守卫 ==');
{
  // 用例 16：last===date 且同日 → 归还（left 头部插回），重试复用同一槽位不跳日
  const s = fixedStrategy(2, '09:00,15:00');
  const d1 = nextScheduleSlot({ scope: 'u-rb16', start: '2026-11-07', strategy: s }).date;
  const d2 = nextScheduleSlot({ scope: 'u-rb16', strategy: s }).date;
  eq([d1, d2], ['2026-11-07T09:00:00', '2026-11-07T15:00:00'], '先分配两个槽位');
  eq(rollbackScheduleDate({ scope: 'u-rb16', date: d2 }), true, 'last===date 且同日 → 归还成功');
  eq(store.kvGet(SCHEDULE_KV_PREFIX + 'u-rb16').left, [d2], '归还后 left 头部插回本篇');
  eq(nextScheduleSlot({ scope: 'u-rb16', strategy: s }).date, d2, '重试复用归还的槽位（不跳日）');
}
{
  // 用例 17：last 不匹配（后续已有分配）→ 不归还，游标不变
  const s = fixedStrategy(2, '09:00,15:00');
  const d1 = nextScheduleSlot({ scope: 'u-rb17', start: '2026-11-07', strategy: s }).date;
  nextScheduleSlot({ scope: 'u-rb17', strategy: s }); // 后续已有分配 → last 已变
  const before = JSON.stringify(store.kvGet(SCHEDULE_KV_PREFIX + 'u-rb17'));
  eq(rollbackScheduleDate({ scope: 'u-rb17', date: d1 }), false, 'last 不匹配 → 不归还（防与后来者撞期）');
  eq(JSON.stringify(store.kvGet(SCHEDULE_KV_PREFIX + 'u-rb17')), before, '不归还时游标保持不变');
}
{
  // 用例 18：date 不属于 cur.day（跨日）→ 不归还
  const s = fixedStrategy(1, '09:00');
  const d1 = nextScheduleSlot({ scope: 'u-rb18', start: '2026-11-07', strategy: s }).date;
  nextScheduleSlot({ scope: 'u-rb18', strategy: s }); // 推进到 11-08
  eq(rollbackScheduleDate({ scope: 'u-rb18', date: d1 }), false, 'date 不属于 cur.day（跨日）→ 不归还');
}
{
  // 用例 19：已归还槽位不重复归还
  const s = fixedStrategy(1, '09:00');
  const d1 = nextScheduleSlot({ scope: 'u-rb19', start: '2026-11-07', strategy: s }).date;
  eq(rollbackScheduleDate({ scope: 'u-rb19', date: d1 }), true, '首次归还成功');
  eq(rollbackScheduleDate({ scope: 'u-rb19', date: d1 }), false, '已归还的槽位不重复归还（last 已置空）');
  eq(store.kvGet(SCHEDULE_KV_PREFIX + 'u-rb19').left, [d1], '重复归还被拒时 left 不被重复入队');
}

// ============ 20-24. publishTask 接入（任务链路） ============
console.log('\n== publishTask 策略接入 ==');
{
  // 用例 20：批量 N>1——一次发布 5 章 → 同日多槽 + 跨日单调
  const task = await makeTask('批量策略任务', 4);
  await addChapterFile(task, '002_安装', '005.001_第五章.md', '5.1 第五章');
  const wp = mockWp();
  const rep = await publishTask({
    taskId: task.id, options: { status: 'publish' },
    deps: { minio: mockMinio, wp },
    cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07', wpScheduleMode: 'fixed', wpSchedulePerDay: 2, wpScheduleFixedTimes: '09:00,15:00' },
  });
  ok(rep.ok, '批量策略发布整体成功');
  eq(wp.created.map(c => c.date), [
    '2026-11-07T09:00:00', '2026-11-07T15:00:00', '2026-11-08T09:00:00', '2026-11-08T15:00:00', '2026-11-09T09:00:00',
  ], '5 章 → 同日多槽 + 跨日单调');
}
{
  // 用例 21：随机截断 → 任务事件出现 warn（含「容量」）且 run 内同文案去重（3 次生成只记 1 条）
  const task = await makeTask('截断告警任务', 4);
  const wp = mockWp();
  const rep = await publishTask({
    taskId: task.id, options: { status: 'publish' },
    deps: { minio: mockMinio, wp },
    cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07', wpScheduleMode: 'random', wpSchedulePerDay: 5, wpScheduleRandomFrom: '09:00', wpScheduleRandomTo: '09:01' },
  });
  ok(rep.ok, '截断场景发布整体成功（按容量截断继续）');
  const warns = store.listEvents(task.id).events.filter(e => e.level === 'warn' && String(e.msg).includes('容量'));
  eq(warns.length, 1, `run 内同文案去重：截断告警只记 1 条（实测 ${warns.length}）`);
  ok(String(warns[0]?.msg || '').includes('2/5'), `告警文案含截断比例（实测：${warns[0]?.msg}）`);
}
{
  // 用例 22：失败回滚 v2——首章失败 → 槽位归还 → 重试复用（对照 unit-schedule.mjs 同形场景）
  const task = await makeTask('策略失败归还任务', 1);
  const failingWp = { ...mockWp(), createPost: async () => { throw new Error('WP 502：模拟远端失败'); } };
  const cfgRaw = { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07', wpScheduleMode: 'fixed', wpSchedulePerDay: 1, wpScheduleFixedTimes: '09:00' };
  const rep1 = await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: failingWp }, cfgRaw });
  ok(!rep1.ok && rep1.failures === 1, '首章失败 → 该单元报错');
  const c1 = store.kvGet(SCHEDULE_KV_PREFIX + 'task:' + task.id);
  eq(c1.left, ['2026-11-07T09:00:00'], '失败 → 槽位归还到 left 头部（v2 回滚）');
  eq(c1.last, '', '归还后 last 置空（已归还状态）');
  const okWp = mockWp();
  const rep2 = await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: okWp }, cfgRaw });
  ok(rep2.ok, '重试成功');
  eq(okWp.created.map(c => c.date), ['2026-11-07T09:00:00'], '重试复用同一槽位（失败不跳日、不撞期）');
}
{
  // 用例 23：台账槽位复用不受策略影响——内容变更走 update 复用 prior.date（不占新槽）
  const task = await makeTask('台账复用任务', 2);
  const cfgRaw = { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07', wpScheduleMode: 'fixed', wpSchedulePerDay: 2, wpScheduleFixedTimes: '09:00,15:00' };
  const wp1 = mockWp();
  await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: wp1 }, cfgRaw });
  eq(wp1.created.map(c => c.date), ['2026-11-07T09:00:00', '2026-11-07T15:00:00'], '首轮分配同日两槽');
  const led = store.kvGet('wp:publish:' + task.id).posts;
  const slotA = Object.values(led)[0].date;
  await rewriteChapter(task, '001_概述', '001.001_项目简介.md', '1.1 项目简介（改版）');
  const cursorBefore = JSON.stringify(store.kvGet(SCHEDULE_KV_PREFIX + 'task:' + task.id));
  const wp2 = mockWp();
  await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: wp2 }, cfgRaw });
  const up = wp2.updated.find(u => String(u.title).includes('改版'));
  ok(!!up, '内容变更走 update');
  eq(up.date, slotA, 'update 复用台账原槽位（不占新槽、不随游标漂移）');
  eq(JSON.stringify(store.kvGet(SCHEDULE_KV_PREFIX + 'task:' + task.id)), cursorBefore, '复用台账槽位不推进游标');
}
{
  // 用例 24：报告 schedule.mode/perDay additive；strategy=off 时 mode='daily'
  const taskOn = await makeTask('报告字段任务', 1);
  const repOn = await publishTask({
    taskId: taskOn.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: mockWp() },
    cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07', wpScheduleMode: 'fixed', wpSchedulePerDay: 2, wpScheduleFixedTimes: '09:00,15:00' },
  });
  eq(repOn.schedule.mode, 'fixed', '报告 schedule.mode=fixed（additive）');
  eq(repOn.schedule.perDay, 2, '报告 schedule.perDay=2（additive）');
  eq(repOn.schedule.step, 1, 'step 字段保留（既有消费方兼容）');
  const taskOff = await makeTask('报告字段任务-off', 1);
  const repOff = await publishTask({
    taskId: taskOff.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: mockWp() },
    cfgRaw: { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07' },
  });
  eq(repOff.schedule.mode, 'daily', 'strategy=off 时 mode=daily（与现状一致）');
  eq(repOff.schedule.perDay, 1, 'strategy=off 时 perDay=1');
}

// ============ 25-28. 助手链路 ============
console.log('\n== 发布助手链路 ==');
{
  // 用例 25：resolveAssistantDate fixed/random 策略生效 + allocated=true 语义不变
  const cfg = { wpDefaultStatus: 'draft', wpScheduleStart: '2026-12-01', wpScheduleMode: 'fixed', wpSchedulePerDay: 2, wpScheduleFixedTimes: '09:00,15:00' };
  const d1 = resolveAssistantDate({ status: 'publish' }, cfg);
  eq(d1.date, '2026-12-01T09:00:00', '助手 fixed 策略：首篇取定点列表头');
  eq(d1.allocated, true, '策略分配 → allocated=true（失败应归还槽位）');
  eq(d1.warnings, [], '容量充足时 warnings 为空（additive 字段）');
  eq(resolveAssistantDate({ status: 'publish' }, cfg).date, '2026-12-01T15:00:00', '助手第二篇取列表第二项');
  const cfgR = { wpDefaultStatus: 'publish', wpScheduleStart: '2026-12-01', wpScheduleMode: 'random', wpSchedulePerDay: 2, wpScheduleRandomFrom: '09:00', wpScheduleRandomTo: '09:30' };
  const r1 = resolveAssistantDate({}, cfgR);
  const r2 = resolveAssistantDate({}, cfgR);
  ok(RE_WP_DATE.test(r1.date) && RE_WP_DATE.test(r2.date), `助手 random 策略：两篇均为合法槽位（${r1.date} / ${r2.date}）`);
  ok(new Set([r1.date, r2.date].map(minOf)).size === 2, 'random 当日分钟点互不重复');
}
{
  // 用例 26：显式 date / front-matter date 仍覆盖策略且不占槽（回归 MUST-FIX）
  const cfg = { wpDefaultStatus: 'draft', wpScheduleStart: '2026-12-01', wpScheduleMode: 'fixed', wpSchedulePerDay: 1, wpScheduleFixedTimes: '09:00' };
  const before = JSON.stringify(store.kvGet(SCHEDULE_KV_PREFIX + 'assistant'));
  const dExp = resolveAssistantDate({ status: 'publish', date: '2027-01-02T03:04:05' }, cfg);
  eq(dExp.date, '2027-01-02T03:04:05', '显式 date 覆盖策略');
  eq(dExp.allocated, false, '显式 date → allocated=false（未占槽）');
  const dFm = resolveAssistantDate({}, cfg, { status: 'publish', date: '2027-05-05T10:00:00' });
  eq(dFm.date, '2027-05-05T10:00:00', 'front-matter date 覆盖策略');
  eq(dFm.allocated, false, 'front-matter date → allocated=false');
  eq(JSON.stringify(store.kvGet(SCHEDULE_KV_PREFIX + 'assistant')), before, '覆盖策略不推进游标');
}
{
  // 用例 27：handler 集成——策略槽位发布失败 → 归还；重试不撞期
  const routes = {};
  registerWpRoutes((method, path, handler) => { routes[`${method} ${path instanceof RegExp ? 're' : path}`] = handler; });
  const publishHandler = routes['POST /api/wp/publish'];
  ok(typeof publishHandler === 'function', 'POST /api/wp/publish 已注册');
  const wpState = { failMode: false, created: [] };
  const srv = await startServer((req, res, url, bodyBuf) => {
    if (req.method === 'POST' && url.pathname === '/wp-json/wp/v2/posts') {
      if (wpState.failMode) return jsonRes(res, 500, { code: 'internal_server_error', message: '模拟 WP 故障' });
      const body = JSON.parse(bodyBuf || '{}');
      wpState.created.push(body);
      return jsonRes(res, 201, { id: 9001, link: 'http://wp.test/?p=9001', status: body.status, slug: body.slug, date: body.date });
    }
    jsonRes(res, 404, { code: 'rest_no_route' });
  });
  const cfg = configStore.getConfigRaw();
  const cfgSnap = {};
  for (const k of ['wpSiteUrl', 'wpUsername', 'wpAppPassword', 'wpDefaultStatus', 'wpScheduleStart', 'wpDedupeMode', 'wpTimeoutMs', 'wpImageTarget',
    'wpScheduleMode', 'wpSchedulePerDay', 'wpScheduleFixedTimes', 'wpScheduleRandomFrom', 'wpScheduleRandomTo', 'wpScheduleStartTime']) cfgSnap[k] = cfg[k];
  cfg.wpSiteUrl = srv.url; cfg.wpUsername = 'admin'; cfg.wpAppPassword = 'app-pwd';
  cfg.wpDefaultStatus = 'draft'; cfg.wpDedupeMode = 'off'; cfg.wpTimeoutMs = 15000; cfg.wpImageTarget = 'none';
  const scopeKey = SCHEDULE_KV_PREFIX + 'assistant';
  store.kvSet(scopeKey, null); // 本节按固定起始日起算，先重置该 scope 的游标
  try {
    cfg.wpScheduleStart = '2026-11-07';
    cfg.wpScheduleMode = 'fixed'; cfg.wpSchedulePerDay = 1; cfg.wpScheduleFixedTimes = '09:00';
    wpState.failMode = true;
    const resF = fakeRes();
    await publishHandler({ req: fakeReq({ markdown: '# 策略甲\n正文', status: 'publish', uploadImages: false }), res: resF, url: new URL('http://127.0.0.1/api/wp/publish') });
    eq(JSON.parse(resF.body).ok, false, '策略槽位 + WP 故障 → 返回失败');
    eq(store.kvGet(scopeKey).left, ['2026-11-07T09:00:00'], '失败 → 策略槽位归还（left 头部插回）');
    wpState.failMode = false;
    const resOk = fakeRes();
    await publishHandler({ req: fakeReq({ markdown: '# 策略甲\n正文', status: 'publish', uploadImages: false }), res: resOk, url: new URL('http://127.0.0.1/api/wp/publish') });
    eq(wpState.created[wpState.created.length - 1].date, '2026-11-07T09:00:00', '重试复用归还的策略槽位（不跳日、不撞期）');
    const res2 = fakeRes();
    await publishHandler({ req: fakeReq({ markdown: '# 策略乙\n正文', status: 'publish', uploadImages: false }), res: res2, url: new URL('http://127.0.0.1/api/wp/publish') });
    eq(wpState.created[wpState.created.length - 1].date, '2026-11-08T09:00:00', '下一篇顺延到次日（与归还复用的槽位不撞期）');
  } finally {
    for (const [k, v] of Object.entries(cfgSnap)) cfg[k] = v;
    reloadSettings();
    await srv.close();
  }
}
{
  // 用例 28：截断告警在 HTTP 响应 warnings 透出 + 服务端 log.warn
  const routes = {};
  registerWpRoutes((method, path, handler) => { routes[`${method} ${path instanceof RegExp ? 're' : path}`] = handler; });
  const publishHandler = routes['POST /api/wp/publish'];
  const srv = await startServer((req, res, url, bodyBuf) => {
    if (req.method === 'POST' && url.pathname === '/wp-json/wp/v2/posts') {
      const body = JSON.parse(bodyBuf || '{}');
      return jsonRes(res, 201, { id: 9100, link: 'http://wp.test/?p=9100', status: body.status, slug: body.slug, date: body.date });
    }
    jsonRes(res, 404, { code: 'rest_no_route' });
  });
  const cfg = configStore.getConfigRaw();
  const cfgSnap = {};
  for (const k of ['wpSiteUrl', 'wpUsername', 'wpAppPassword', 'wpDefaultStatus', 'wpScheduleStart', 'wpScheduleMode', 'wpSchedulePerDay', 'wpScheduleRandomFrom', 'wpScheduleRandomTo', 'wpDedupeMode', 'wpTimeoutMs', 'wpImageTarget']) cfgSnap[k] = cfg[k];
  cfg.wpSiteUrl = srv.url; cfg.wpUsername = 'admin'; cfg.wpAppPassword = 'app-pwd';
  cfg.wpDefaultStatus = 'draft'; cfg.wpDedupeMode = 'off'; cfg.wpTimeoutMs = 15000; cfg.wpImageTarget = 'none';
  cfg.wpScheduleStart = '2026-11-07';
  cfg.wpScheduleMode = 'random'; cfg.wpSchedulePerDay = 5; cfg.wpScheduleRandomFrom = '09:00'; cfg.wpScheduleRandomTo = '09:01';
  const origWarn = log.warn; const warns = [];
  log.warn = (m) => { warns.push(String(m)); };
  try {
    store.kvSet(SCHEDULE_KV_PREFIX + 'assistant', null);
    const res = fakeRes();
    await publishHandler({ req: fakeReq({ markdown: '# 截断甲\n正文', status: 'publish', uploadImages: false }), res: res, url: new URL('http://127.0.0.1/api/wp/publish') });
    const body = JSON.parse(res.body);
    ok(body.ok === true, '截断场景发布成功（按容量截断继续）');
    ok((body.warnings || []).some(w => String(w).includes('容量') && String(w).includes('定时发布策略')),
      `HTTP 响应 warnings 透出排程告警（实测 ${JSON.stringify(body.warnings)}）`);
    ok(warns.some(w => w.includes('定时发布策略') && w.includes('容量')), `服务端 log.warn 记录截断告警（实测 ${JSON.stringify(warns)}）`);
  } finally {
    log.warn = origWarn;
    for (const [k, v] of Object.entries(cfgSnap)) cfg[k] = v;
    reloadSettings();
    await srv.close();
  }
}

// ============ 29-33. configStore 校验（只测拒绝路径；accept 会写盘，见文件头磁盘纪律） ============
console.log('\n== configStore 策略校验 ==');
{
  // 用例 29：wpSchedulePerDay：0 / 101 / 'abc' → 拒绝
  for (const [v, needle] of [[0, '不能小于 1'], [101, '不能大于 100'], ['abc', '必须是整数']]) {
    const r = await configStore.setConfig({ wpSchedulePerDay: v });
    ok(r.ok === false && (r.errors || []).some(e => e.includes(needle)), `perDay=${JSON.stringify(v)} 被拒（实测 ${JSON.stringify(r.errors)}）`);
  }
}
{
  // 用例 30：mode=fixed 且 fixedTimes 空 → 拒绝；含重复时刻 → 拒绝；含非法项 '9:0' → 拒绝
  const r1 = await configStore.setConfig({ wpScheduleMode: 'fixed' });
  ok(r1.ok === false && (r1.errors || []).some(e => e.includes('定点时刻列表')), `fixed 空时刻被拒（实测 ${JSON.stringify(r1.errors)}）`);
  const r2 = await configStore.setConfig({ wpScheduleMode: 'fixed', wpScheduleFixedTimes: '09:00,15:00,09:00' });
  ok(r2.ok === false && (r2.errors || []).some(e => e.includes('重复项') && e.includes('09:00')), `重复时刻被拒并列出重复项（实测 ${JSON.stringify(r2.errors)}）`);
  const r3 = await configStore.setConfig({ wpScheduleMode: 'fixed', wpScheduleFixedTimes: '09:00,9:0' });
  ok(r3.ok === false && (r3.errors || []).some(e => e.includes('时刻列表')), `非法项 9:0 被拒（实测 ${JSON.stringify(r3.errors)}）`);
}
{
  // 用例 31：mode=random 且 from/to 空 → 拒绝；from>=to → 拒绝；非法形态 → 拒绝
  const r1 = await configStore.setConfig({ wpScheduleMode: 'random' });
  ok(r1.ok === false && (r1.errors || []).some(e => e.includes('随机时段')), `random 空窗口被拒（实测 ${JSON.stringify(r1.errors)}）`);
  const r2 = await configStore.setConfig({ wpScheduleMode: 'random', wpScheduleRandomFrom: '18:00', wpScheduleRandomTo: '09:00' });
  ok(r2.ok === false && (r2.errors || []).some(e => e.includes('起始时刻必须早于结束时刻')), `from>=to 被拒（实测 ${JSON.stringify(r2.errors)}）`);
  const r3 = await configStore.setConfig({ wpScheduleMode: 'random', wpScheduleRandomFrom: '9:00', wpScheduleRandomTo: '18:00' });
  ok(r3.ok === false && (r3.errors || []).some(e => e.includes('HH:MM')), `非法形态被拒（实测 ${JSON.stringify(r3.errors)}）`);
}
{
  // 用例 33：DEFAULTS 6 键回默认值（mode='off'、startTime=''、perDay=1）+
  //          getConfigRaw 读回同样默认（load 合并 DEFAULTS：存量 config.json 无这些键时同样生效）。
  //          不调 resetConfig——它会整份覆写 data/config.json（含真实站点/密钥），磁盘风险不值得，
  //          而 resetConfig 的语义就是「回 DEFAULTS」（源码即 `{...DEFAULTS}`），由 DEFAULTS 断言覆盖。
  eq(configStore.DEFAULTS.wpScheduleMode, 'off', 'DEFAULTS.wpScheduleMode=off');
  eq(configStore.DEFAULTS.wpScheduleStartTime, '', 'DEFAULTS.wpScheduleStartTime 空串');
  eq(configStore.DEFAULTS.wpSchedulePerDay, 1, 'DEFAULTS.wpSchedulePerDay=1');
  eq(configStore.DEFAULTS.wpScheduleFixedTimes, '', 'DEFAULTS.wpScheduleFixedTimes 空串');
  eq(configStore.DEFAULTS.wpScheduleRandomFrom, '', 'DEFAULTS.wpScheduleRandomFrom 空串');
  eq(configStore.DEFAULTS.wpScheduleRandomTo, '', 'DEFAULTS.wpScheduleRandomTo 空串');
  const raw = configStore.getConfigRaw();
  eq(raw.wpScheduleMode, 'off', 'getConfigRaw 读回 mode=off（未配置=逐字节现状）');
  eq(raw.wpScheduleStartTime, '', 'getConfigRaw 读回 startTime 空串');
  eq(raw.wpSchedulePerDay, 1, 'getConfigRaw 读回 perDay=1');
}

// ============ 34-37. 起始时刻（口径 2 补设计） ============
console.log('\n== 起始时刻 ==');
{
  // 用例 34：off 模式 + startTime='09:30' + start → 首篇=起始日期 09:30:00，之后每日同刻 +1 天
  eq(nextScheduleDate({ scope: 'u-st34', start: '2026-11-07', startTime: '09:30' }), '2026-11-07T09:30:00', 'off+startTime：首篇=起始日期+该时刻');
  eq(nextScheduleDate({ scope: 'u-st34' }), '2026-11-08T09:30:00', 'off+startTime：之后每日同刻顺延');
  eq(nextScheduleDate({ scope: 'u-st34', start: '2030-01-01' }), '2026-11-09T09:30:00', '已初始化后忽略 start/startTime（游标是真源）');
}
{
  // 用例 35：off 模式 + 起始时刻留空 → 首篇 00:00（与现状逐字节一致，unit-schedule.mjs 冻结断言不破）
  eq(nextScheduleDate({ scope: 'u-st35', start: '2026-11-07' }), '2026-11-07T00:00:00', '起始时刻留空 → 首篇 00:00（现状）');
  eq(nextScheduleDate({ scope: 'u-st35' }), '2026-11-08T00:00:00', '起始时刻留空 → 每日 00:00 顺延');
}
{
  // 用例 36：fixed/random 模式忽略起始时刻——配置 09:30 后首日计划仍由模式生成
  const sf = fixedStrategy(2, '09:00,15:00');
  eq(nextScheduleSlot({ scope: 'u-st36f', start: '2026-11-07', startTime: '09:30', strategy: sf }).date, '2026-11-07T09:00:00', 'fixed 忽略起始时刻（首篇取定点列表）');
  const sr = randomStrategy(2, '10:00', '10:30');
  const r = nextScheduleSlot({ scope: 'u-st36r', start: '2026-11-07', startTime: '09:30', strategy: sr, rng: lcg(9) });
  ok(minOf(r.date) >= 600 && minOf(r.date) <= 630, `random 忽略起始时刻（分钟点仍落在 10:00-10:30 窗口内，实测 ${r.date}）`);
}
{
  // 用例 37：起始时刻非法（25:00）→ configStore 400 且文案为该键专属 patternMsg（不含「YYYY-MM-DD」字样）
  const r = await configStore.setConfig({ wpScheduleStartTime: '25:00' });
  ok(r.ok === false && (r.errors || []).some(e => e.includes('HH:MM') && !e.includes('YYYY-MM-DD')),
    `起始时刻非法被拒且文案专属（实测 ${JSON.stringify(r.errors)}）`);
}

// ============ 38-39. patternMsg 专属文案 ============
console.log('\n== patternMsg 专属文案 ==');
{
  // 用例 38：wpScheduleFixedTimes 形态错（'9:0'）→ 400 文案含「时刻列表」、不含「YYYY-MM-DD」
  const r = await configStore.setConfig({ wpScheduleFixedTimes: '9:0' });
  ok(r.ok === false && (r.errors || []).some(e => e.includes('时刻列表') && !e.includes('YYYY-MM-DD')),
    `fixedTimes 文案含「时刻列表」且非日期文案（实测 ${JSON.stringify(r.errors)}）`);
  const r2 = await configStore.setConfig({ wpScheduleRandomFrom: '9:0' });
  ok(r2.ok === false && (r2.errors || []).some(e => e.includes('HH:MM') && !e.includes('YYYY-MM-DD')),
    `randomFrom 文案含「HH:MM」且非日期文案（实测 ${JSON.stringify(r2.errors)}）`);
}
{
  // 用例 39：wpScheduleStart 文案回归：仍含 'YYYY-MM-DD' 且含 '立即发布'（未提供 patternMsg → 默认文案逐字节不变）
  const r = await configStore.setConfig({ wpScheduleStart: '2026/11/07' });
  ok(r.ok === false && (r.errors || []).some(e => e.includes('YYYY-MM-DD') && e.includes('立即发布')),
    `wpScheduleStart 文案回归（实测 ${JSON.stringify(r.errors)}）`);
}

// ============ 40-42. 跨字段块合并读取（存量 + 增量修改不误伤） ============
console.log('\n== 跨字段块合并读取 ==');
{
  // 用内存缓存模拟「存量 mode=fixed + 已有合法时刻」（不写盘）：setConfig 读的 cur 就是 getConfigRaw() 返回的对象
  const cfg = configStore.getConfigRaw();
  const snap = { mode: cfg.wpScheduleMode, times: cfg.wpScheduleFixedTimes, perDay: cfg.wpSchedulePerDay, start: cfg.wpScheduleStart };
  cfg.wpScheduleMode = 'fixed';
  cfg.wpScheduleFixedTimes = '09:00,15:00';
  cfg.wpSchedulePerDay = 2;
  cfg.wpScheduleStart = '2026-11-07';
  try {
    // 用例 40：本批仅改 perDay（且同时带一个无关非法键触发 400）→ 400 文案里【不应】出现「定点时刻列表」
    //         （证明跨字段块读的是合并快照 next，不是 input——存量时刻被正确继承，没有误判为空）
    const r = await configStore.setConfig({ wpSchedulePerDay: 3, wpScheduleStart: '2026/11/07' });
    ok(r.ok === false && (r.errors || []).some(e => e.includes('YYYY-MM-DD')), '本批带非法起始日期 → 400');
    ok(!(r.errors || []).some(e => e.includes('定点时刻列表')), '合并快照读取：存量合法时刻未误判为空（无「定点时刻列表」错误）');
    // 用例 41：本批 mode off→fixed 且存量 fixedTimes 为空 → 400（时刻缺失被拒）
    cfg.wpScheduleMode = 'off'; cfg.wpScheduleFixedTimes = '';
    const r2 = await configStore.setConfig({ wpScheduleMode: 'fixed' });
    ok(r2.ok === false && (r2.errors || []).some(e => e.includes('定点时刻列表')), 'off→fixed 且存量时刻为空 → 400（时刻缺失被拒）');
  } finally {
    cfg.wpScheduleMode = snap.mode; cfg.wpScheduleFixedTimes = snap.times; cfg.wpSchedulePerDay = snap.perDay; cfg.wpScheduleStart = snap.start;
  }
  // 用例 42 / 32 / 53 三个 accept 路径共用一个备份-还原块（accept 会 persist 完整配置，见文件头磁盘纪律）
  const CFG_PATH = join(ROOT, 'data', 'config.json');
  const backup = existsSync(CFG_PATH) ? readFileSync(CFG_PATH) : null;
  const cacheSnap = { ...configStore.getConfigRaw() };
  // 防御：先把 6 个策略键重置回 DEFAULTS 再走 accept——accept 会 persist「合并后的完整配置」，
  // 若前面各节留下的内存缓存临时改动没清干净，会被整份写进 data/config.json（污染开发者配置）。
  const cacheNow = configStore.getConfigRaw();
  for (const k of ['wpScheduleMode', 'wpScheduleStartTime', 'wpSchedulePerDay', 'wpScheduleFixedTimes', 'wpScheduleRandomFrom', 'wpScheduleRandomTo']) {
    cacheNow[k] = configStore.DEFAULTS[k];
  }
  try {
    const r = await configStore.setConfig({ wpScheduleMode: 'fixed', wpScheduleFixedTimes: '09:00,15:00' });
    ok(r.ok === true, `off→fixed 且本批给合法时刻 → 保存成功（实测 ${JSON.stringify(r.errors || [])}）`);
    // 用例 32：mode=off 时其余键留空合法（不强制清空）
    const r2 = await configStore.setConfig({ wpScheduleMode: 'off', wpScheduleFixedTimes: '', wpScheduleStartTime: '', wpScheduleRandomFrom: '', wpScheduleRandomTo: '' });
    ok(r2.ok === true, `mode=off 时其余键留空合法（实测 ${JSON.stringify(r2.errors || [])}）`);
    // 用例 53：mode=off + startTime 非空 + start 非空 → 保存成功（「已配置起始时刻」成分，偏离 00:00 是显式选择）
    const r3 = await configStore.setConfig({ wpScheduleMode: 'off', wpScheduleStartTime: '09:30', wpScheduleStart: '2026-11-07' });
    ok(r3.ok === true, `off+startTime+start 齐备 → 保存成功（实测 ${JSON.stringify(r3.errors || [])}）`);
  } finally {
    try {
      if (backup === null) rmSync(CFG_PATH, { force: true }); else writeFileSync(CFG_PATH, backup);
    } catch (e) { console.error(`  警告：data/config.json 还原失败（${e.message}），请人工核对`); }
    Object.assign(configStore.getConfigRaw(), cacheSnap); // 内存缓存还原（reload 只重建 settings，不回读磁盘）
    reloadSettings();
  }
  // 用例 54：mode=off + startTime 非空 + start 留空 → configStore 400（配套规则：不做静默忽略）
  {
    const cfg = configStore.getConfigRaw();
    const startSnap = cfg.wpScheduleStart;
    cfg.wpScheduleStart = ''; // 模拟「起始日期留空」存量状态（内存态，不写盘）
    try {
      const r = await configStore.setConfig({ wpScheduleMode: 'off', wpScheduleStartTime: '09:30' });
      ok(r.ok === false && (r.errors || []).some(e => e.includes('起始时刻仅在已填写起始日期时生效')),
        `off+startTime 而 start 留空 → 400（实测 ${JSON.stringify(r.errors)}）`);
    } finally { cfg.wpScheduleStart = startSnap; }
  }
  // 用例 55：引擎防御——手工构造 cfgRaw（start=''、startTime='09:30'，绕过配置层）直调 nextScheduleSlot
  //         → throw 中文提示且不写 kv（与非法 start 同形，宁响勿哑）
  {
    const k = SCHEDULE_KV_PREFIX + 'u-st55';
    let msg = '';
    try { nextScheduleSlot({ scope: 'u-st55', start: '', startTime: '09:30' }); } catch (e) { msg = e.message; }
    ok(msg.includes('起始时刻仅在已填写起始日期时生效'), `引擎防御 throw 中文提示（实测：${msg}）`);
    eq(store.kvGet(k), null, '引擎防御不写 kv');
    // v1 薄壳同形（助手/任务链路经 nextScheduleDate 的旧调用方也被覆盖）
    let msg2 = '';
    try { nextScheduleDate({ scope: 'u-st55b', start: '', startTime: '09:30' }); } catch (e) { msg2 = e.message; }
    ok(msg2.includes('起始时刻仅在已填写起始日期时生效'), '兼容薄壳 nextScheduleDate 同样抛中文提示');
    eq(store.kvGet(SCHEDULE_KV_PREFIX + 'u-st55b'), null, '薄壳路径同样不写 kv');
  }
}

// ============ 43-45. assignedDate 按单元重置（评审 high：现状悬挂指针缺陷修复） ============
console.log('\n== assignedDate 按单元重置 ==');
{
  // 构造：首轮发布 2 章（D1/D2 已消耗，游标停在 D3）。第二轮：
  //   单元1 = 新章节（001_概述/001.002_补充.md，全路径排序在改版章节之前）→ 分配 D3 并成功；
  //   单元2 = 改版章节（002_安装/002.001_环境要求.md）→ 复用台账槽位 D2 后 updatePost 抛错（自身未分配）。
  // 缺陷形态（修复前）：catch 拿着单元1 的 D3 调 rollbackScheduleDate —— 游标恰停在 D3 之后，
  //   v1/v2 守卫都必过 → 游标错误回退 → 第三轮再分配又拿到 D3 → 与单元1 撞期。
  const setup = async (name, cfgRaw) => {
    const task = await makeTask(name, 2);
    await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: mockWp() }, cfgRaw });
    await addChapterFile(task, '001_概述', '001.002_补充.md', '1.2 补充章节');
    await rewriteChapter(task, '002_安装', '002.001_环境要求.md', '2.1 环境要求（改版）');
    return task;
  };
  const cfgV2 = { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07', wpScheduleMode: 'fixed', wpSchedulePerDay: 1, wpScheduleFixedTimes: '09:00' };
  {
    // 用例 43（v2 策略）：单元1 成功分配；单元2 复用台账槽位后 updatePost 抛错 → 游标不回退、S1 未被归还
    const task = await setup('悬挂指针-v2', cfgV2);
    const key = SCHEDULE_KV_PREFIX + 'task:' + task.id;
    eq(store.kvGet(key).day, '2026-11-08', '首轮后游标日计划停在 11-08（剩余 11-09）');
    const failWp = { ...mockWp(), updatePost: async () => { throw new Error('WP 502：模拟远端更新失败'); } };
    const rep = await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: failWp }, cfgRaw: cfgV2 });
    ok(!rep.ok && rep.failures === 1, '第二轮：仅改版章节失败（新章节成功）');
    const cur = store.kvGet(key);
    eq(cur.left, [], '改版章节失败后游标【不回退】（left 未被错误插回）');
    eq(cur.last, '2026-11-09T09:00:00', 'last 仍是单元1 新分配的槽位（未被归还）');
    // 第三轮：再新增一章 → 必须拿到 11-10（修复前会错误拿到 11-09，与单元1 撞期）
    await addChapterFile(task, '002_安装', '006.001_第六章.md', '6.1 第六章');
    const okWp = mockWp();
    await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: okWp }, cfgRaw: cfgV2 });
    const newDates = okWp.created.map(c => c.date);
    eq(newDates, ['2026-11-10T09:00:00'], '第三轮新章节分配到 11-10（不与单元1 的 11-09 撞期）');
  }
  {
    // 用例 44（v2 策略）：单元1 成功；单元2 分配前失败（fm 分类使 ensureCategory 抛错）→ 同 43 断言
    const task = await setup('悬挂指针-v2-cat', cfgV2);
    const key = SCHEDULE_KV_PREFIX + 'task:' + task.id;
    const catWp = { ...mockWp(), ensureCategory: async (name) => { if (String(name).includes('炸分类')) throw new Error('WP 502：模拟分类创建失败'); return null; } };
    // 给改版章节加一个会炸的 front-matter 分类（新章节不带 → 只有它走到 resolveCategory 抛错）
    const siteRoot = join(task.outputDir, 'targets', '1_测试站点', '01_测试站点');
    await writeFile(join(siteRoot, '002_安装', '002.001_环境要求.md'),
      '---\ntitle: "2.1 环境要求（改版）"\ncategories: ["炸分类"]\n---\n\n# 2.1 环境要求（改版）\n\n正文改了（新版）。\n');
    const rep = await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: catWp }, cfgRaw: { ...cfgV2, wpCategoryEnabled: true } });
    ok(!rep.ok && rep.failures === 1, '分配前失败（ensureCategory 抛错）→ 该单元报错');
    eq(store.kvGet(key).left, [], '分配前失败同样不触发错误回滚（left 未被插回）');
    await addChapterFile(task, '002_安装', '007.001_第七章.md', '7.1 第七章');
    const okWp = mockWp();
    await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: okWp }, cfgRaw: cfgV2 });
    eq(okWp.created.map(c => c.date), ['2026-11-10T09:00:00'], '第三轮新章节分配到 11-10（不撞期）');
  }
  {
    // 用例 45（v1 现状路径）：同一缺陷形态在策略关闭时同样被修复（游标不回退）
    const cfgV1 = { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07' };
    const task = await setup('悬挂指针-v1', cfgV1);
    const key = SCHEDULE_KV_PREFIX + 'task:' + task.id;
    eq(store.kvGet(key).next, '2026-11-09T00:00:00', 'v1：首轮后游标停在 11-09');
    const failWp = { ...mockWp(), updatePost: async () => { throw new Error('WP 502：模拟远端更新失败'); } };
    const rep = await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: failWp }, cfgRaw: cfgV1 });
    ok(!rep.ok && rep.failures === 1, 'v1：仅改版章节失败（新章节成功）');
    eq(store.kvGet(key).next, '2026-11-10T00:00:00', 'v1：改版章节失败后游标【不回退】（仍停在 11-10）');
    await addChapterFile(task, '002_安装', '008.001_第八章.md', '8.1 第八章');
    const okWp = mockWp();
    await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: okWp }, cfgRaw: cfgV1 });
    eq(okWp.created.map(c => c.date), ['2026-11-10T00:00:00'], 'v1：第三轮新章节分配到 11-10（不与 11-09 撞期）');
  }
  {
    // 用例 45b：单单元失败归还场景（unit-schedule.mjs:403-421 同形）在策略开启时行为不变
    const task = await makeTask('单单元失败-策略', 1);
    const cfgRaw = { wpCategoryEnabled: false, wpScheduleStart: '2026-11-07', wpScheduleMode: 'fixed', wpSchedulePerDay: 1, wpScheduleFixedTimes: '09:00' };
    const failingWp = { ...mockWp(), createPost: async () => { throw new Error('WP 502：模拟远端失败'); } };
    const rep1 = await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: failingWp }, cfgRaw });
    ok(!rep1.ok && rep1.failures === 1, '单单元失败 → 该单元报错');
    eq(store.kvGet(SCHEDULE_KV_PREFIX + 'task:' + task.id).left, ['2026-11-07T09:00:00'], '单单元失败 → 槽位归还（修复不改变既有语义）');
    const okWp = mockWp();
    const rep2 = await publishTask({ taskId: task.id, options: { status: 'publish' }, deps: { minio: mockMinio, wp: okWp }, cfgRaw });
    ok(rep2.ok, '重试成功');
    eq(okWp.created.map(c => c.date), ['2026-11-07T09:00:00'], '重试复用同一槽位（不跳日）');
  }
}

// ============ 46-51. admin.html 静态契约 ============
console.log('\n== admin.html 静态契约 ==');
{
  // 用例 46：六个控件 id 存在且与后端键一一对应
  const html = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  const ids = {
    'cfg_wpScheduleMode': 'wpScheduleMode', 'cfg_wpScheduleStartTime': 'wpScheduleStartTime',
    'cfg_wpSchedulePerDay': 'wpSchedulePerDay', 'cfg_wpScheduleFixedTimes': 'wpScheduleFixedTimes',
    'cfg_wpScheduleRandomFrom': 'wpScheduleRandomFrom', 'cfg_wpScheduleRandomTo': 'wpScheduleRandomTo',
  };
  for (const [id, key] of Object.entries(ids)) {
    ok(html.includes(`id="${id}"`), `控件 #${id} 存在（对应配置键 ${key}）`);
  }
  // 用例 47：loadConfig 回填含 ?? 语义锚点（allowEmpty 字符串键不得用 || 回填）
  ok(html.includes("$('cfg_wpScheduleStartTime').value = c.wpScheduleStartTime ?? '';"), '起始时刻回填用 ??（空串是合法值）');
  ok(html.includes("$('cfg_wpScheduleFixedTimes').value = c.wpScheduleFixedTimes ?? '';"), '定点列表回填用 ??');
  ok(html.includes("$('cfg_wpScheduleRandomFrom').value = c.wpScheduleRandomFrom ?? '';"), '随机时段起回填用 ??');
  ok(html.includes("$('cfg_wpScheduleRandomTo').value = c.wpScheduleRandomTo ?? '';"), '随机时段止回填用 ??');
  ok(html.includes("$('cfg_wpSchedulePerDay').value = c.wpSchedulePerDay ?? 1;"), '每天篇数回填用 ??（默认 1）');
  ok(html.includes("['off','fixed','random'].includes(c.wpScheduleMode) ? c.wpScheduleMode : 'off'"), '策略下拉回填含枚举兜底');
  // 用例 48：saveConfig 提交口径——5 个 allowEmpty 字符串键恒提交；perDay 仅「输入非空且合法」才写入
  for (const key of ['wpScheduleMode', 'wpScheduleStartTime', 'wpScheduleFixedTimes', 'wpScheduleRandomFrom', 'wpScheduleRandomTo']) {
    ok(html.includes(`payload.${key} = `), `saveConfig 恒提交 ${key}（allowEmpty 字符串键，空串照常提交）`);
  }
  const perDayAt = html.indexOf("$('cfg_wpSchedulePerDay').value ?? '')");
  ok(perDayAt > 0, 'saveConfig 含 wpSchedulePerDay 的留空判断');
  const seg = html.slice(perDayAt, perDayAt + 320);
  ok(seg.includes("raw !== ''") && seg.includes('payload.wpSchedulePerDay = n'),
    'perDay 写入位于「输入非空」条件分支内（留空不提交，防 Number 空串撞 min:1 的 400）');
  ok(!html.includes('payload.wpSchedulePerDay = Number('), 'perDay 不得恒提交（无 Number 空串强制转换陷阱写法）');
  // 用例 49：mode 切换显隐逻辑存在（change 监听 + 分支引用 fixed/random/perDay 区块）
  ok(html.includes('onchange="syncScheduleMode()"'), '策略下拉挂 change 监听');
  ok(html.includes('function syncScheduleMode()'), 'syncScheduleMode 已定义');
  ok(html.includes("show('cfgSchedPerDayRow', mode !== 'off')"), '篇数区块按 mode 显隐');
  ok(html.includes("show('cfgSchedFixedRow', mode === 'fixed')"), '定点区块按 mode=fixed 显隐');
  ok(html.includes("show('cfgSchedRandomRow', mode === 'random')"), '随机区块按 mode=random 显隐');
  // 显隐纯逻辑打桩执行：三种模式下各组区块的显示态正确（起始时刻恒显，无包裹容器）
  function grabFn(name) {
    const start = html.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`admin.html 未找到函数 ${name}`);
    let depth = 0, opened = false;
    for (let i = html.indexOf('{', start); i < html.length; i++) {
      if (html[i] === '{') { depth++; opened = true; }
      else if (html[i] === '}') { depth--; if (opened && depth === 0) return html.slice(start, i + 1); }
    }
    throw new Error(`函数 ${name} 花括号不配平`);
  }
  const els = {};
  const $ = (id) => (els[id] ?? null);
  const syncScheduleMode = new Function('$', `${grabFn('syncScheduleMode')}\nreturn syncScheduleMode;`)($);
  for (const id of ['cfgSchedPerDayRow', 'cfgSchedFixedRow', 'cfgSchedRandomRow']) els[id] = { style: {} };
  const shown = (id) => els[id].style.display !== 'none';
  els.cfg_wpScheduleMode = { value: 'off' }; syncScheduleMode();
  ok(!shown('cfgSchedPerDayRow') && !shown('cfgSchedFixedRow') && !shown('cfgSchedRandomRow'), 'off：三组策略区块全部隐藏');
  els.cfg_wpScheduleMode = { value: 'fixed' }; syncScheduleMode();
  ok(shown('cfgSchedPerDayRow') && shown('cfgSchedFixedRow') && !shown('cfgSchedRandomRow'), 'fixed：篇数+定点显示、随机隐藏');
  els.cfg_wpScheduleMode = { value: 'random' }; syncScheduleMode();
  ok(shown('cfgSchedPerDayRow') && !shown('cfgSchedFixedRow') && shown('cfgSchedRandomRow'), 'random：篇数+随机显示、定点隐藏');
  // 用例 50：起始日期 hint 已整句重写——不含旧句「之后每篇顺延一天」，含「补发」与「定时发布策略」关键词
  const hintSeg = html.slice(html.indexOf('id="cfg_wpScheduleStart"'), html.indexOf('id="cfg_wpScheduleMode"'));
  ok(!hintSeg.includes('之后每篇顺延一天'), '起始日期 hint 不再含旧句「之后每篇顺延一天」');
  ok(hintSeg.includes('补发') && hintSeg.includes('定时发布策略'), '起始日期 hint 含「补发」与「定时发布策略」');
  ok(!hintSeg.includes('首篇用该日期 00:00'), '起始日期 hint 不再写死「首篇用该日期 00:00」（与 fixed/random 矛盾）');
  // 用例 51：助手 wpa_date hint 含「定时发布策略」
  const wpaSeg = html.slice(html.indexOf('id="wpa_date"'), html.indexOf('id="wpa_cats"'));
  ok(wpaSeg.includes('定时发布策略') && wpaSeg.includes('覆盖排程'), '助手发布时间 hint 已更新且保留「覆盖排程」语义');
}
{
  // 用例 53：起始时刻 hint 含「起始日期留空」拒绝提示 + 「定点/随机模式下不生效」
  const html = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  const stSeg = html.slice(html.indexOf('id="cfg_wpScheduleStartTime"'), html.indexOf('id="cfg_wpAuto"'));
  ok(stSeg.includes('需与起始日期配套') && stSeg.includes('起始日期留空'), '起始时刻 hint 含配套拒绝提示');
  ok(stSeg.includes('定点/随机模式下不生效'), '起始时刻 hint 注明定点/随机下不生效');
  // 用例 56：perDay 保存分支防回归（与用例 48 同一锚点，从 hint 侧再确认一次写入位置）
  const perDayAt = html.indexOf("$('cfg_wpSchedulePerDay').value ?? '')");
  ok(html.slice(perDayAt, perDayAt + 320).includes('payload.wpSchedulePerDay = n'), 'perDay 写入仍在「输入非空」分支内（防回归为恒提交）');
}

{
  // 用例 57：调度心跳面板契约（T25③，评审 high 修复防漂移）——前端读键必须与后端响应键同名。
  // 事故形态：admin.html tickScheduleHeartbeat 读 r.ts，后端 maintenance.routes.mjs 返回 {ok:true,heartbeat}，
  // 面板永远「未启用守护模式」且无报错（静默降级）。后端形态由 unit-integration-b.mjs T22-04 冻结
  // （b0.heartbeat===null / b1.heartbeat===1700000000000），故对齐方向只能改前端。
  const html = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  const routesSrc = readFileSync(new URL('../src/server/routes/maintenance.routes.mjs', import.meta.url), 'utf8');
  // 57.1 双端静态锚点：响应键与读键绑定同一名字，任一端漂移即断言失败
  ok(routesSrc.includes("send(ctx.res, 200, { ok: true, heartbeat });"),
    '后端 GET /api/schedule/heartbeat 响应键为 heartbeat（maintenance.routes.mjs，与 T22-04 冻结契约一致）');
  ok(html.includes('r.heartbeat != null) ? Number(r.heartbeat)'), 'admin.html tickScheduleHeartbeat 读 r.heartbeat（对齐后端键名）');
  const tickSrc = grabFn('tickScheduleHeartbeat');
  ok(!/\br\.ts\b/.test(tickSrc), 'tickScheduleHeartbeat 函数体无 r.ts 旧键残留（漂移根因写法已清除）');
  // 57.2 直连行为断言：从内联脚本抠出真实函数 + DOM 打桩真实执行（mock kvGet 有值 → 面板应渲染「调度器存活」）
  function grabFn(name) {
    // tickScheduleHeartbeat 是 async 函数：优先带 async 前缀抠取，否则函数体内的 await 会 SyntaxError
    let start = html.indexOf(`async function ${name}(`);
    if (start < 0) start = html.indexOf(`function ${name}(`);
    if (start < 0) throw new Error(`admin.html 未找到函数 ${name}`);
    let depth = 0, opened = false;
    for (let i = html.indexOf('{', start); i < html.length; i++) {
      if (html[i] === '{') { depth++; opened = true; }
      else if (html[i] === '}') { depth--; if (opened && depth === 0) return html.slice(start, i + 1); }
    }
    throw new Error(`函数 ${name} 花括号不配平`);
  }
  const els = {};
  const $ = (id) => (els[id] ?? null);
  for (const id of ['schedState', 'schedLast', 'schedDot']) els[id] = { className: '', textContent: '', style: {} };
  const fmtTime = (ts) => `#${Number(ts)}`; // 打桩：只验证拼接链路，不验证格式化本身
  const SCHED_STALE_MS = 20000; // 与 admin.html SCHED_POLL_MS(10s)×2 同口径
  const runTick = async (resp) => {
    for (const id of ['schedState', 'schedLast', 'schedDot']) { els[id].className = ''; els[id].textContent = ''; }
    const f = new Function('$', 'fmtTime', 'SCHED_STALE_MS', 'token', 'api',
      `${grabFn('renderHeartbeat')}\n${grabFn('tickScheduleHeartbeat')}\nreturn { tickScheduleHeartbeat };`
    )($, fmtTime, SCHED_STALE_MS, 'tok-x', async () => resp);
    await f.tickScheduleHeartbeat();
    return { state: els.schedState.textContent, last: els.schedLast.textContent };
  };
  const alive = await runTick({ ok: true, heartbeat: Date.now() }); // 等价 daemon 刚写 kv 的形态（kvGet 有值）
  ok(alive.state === '调度器存活', `mock heartbeat=当前时间戳 → 面板渲染「调度器存活」（实际「${alive.state}」）`);
  ok(alive.last.startsWith('最后活动：'), '存活态同时展示最后活动时间（fmtTime 拼接链路通）');
  const drifted = await runTick({ ok: true, ts: Date.now() }); // 漂移形态：旧键名 ts 必须落到「未启用」而非存活
  ok(drifted.state === '未启用守护模式', `响应给 ts（漂移键名）→ 面板渲染「未启用守护模式」（实际「${drifted.state}」，证明读键真起作用）`);
  const none = await runTick({ ok: true, heartbeat: null }); // 守护模式未启用：heartbeat=null 是正常状态
  ok(none.state === '未启用守护模式', `heartbeat=null → 「未启用守护模式」（实际「${none.state}」）`);
  const stale = await runTick({ ok: true, heartbeat: Date.now() - 60000 }); // 停摆：最后心跳距今 > 2×轮询间隔
  ok(stale.state === '调度器疑似停摆', `heartbeat 距今 60s（>20s 阈值）→ 「调度器疑似停摆」（实际「${stale.state}」）`);
  ok(els.schedDot.className.includes('is-stale'), '停摆态圆点挂 is-stale 样式类');
}

// ============ 52. 登记可执行性（package.json test:unit 链） ============
console.log('\n== test:unit 登记 ==');
{
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const chain = String(pkg.scripts?.['test:unit'] || '');
  ok(chain.includes('tests/unit-schedule.mjs'), 'test:unit 链含 unit-schedule.mjs（现状回归门禁补登）');
  ok(chain.includes('tests/unit-schedule-strategy.mjs'), 'test:unit 链含 unit-schedule-strategy.mjs（本文件）');
}

await rm(TMP, { recursive: true, force: true });
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
