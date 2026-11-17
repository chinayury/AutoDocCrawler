// 第三轮同类项目借鉴（R3）落地点单元测试。
// 运行：node tests/unit-r3-borrow.mjs；断言失败即非零退出。
// 覆盖（borrow:R2-6，crawl4ai AsyncUrlSeeder 思路移植——sitemap lastmod 增量失效）：
//   ① sitemapLastmodChanged 纯函数：正常（晚于/早于/等于本地抓取时间）、边界（仅日期 lastmod、
//      带时区对比）、异常安全（缺失/非法输入 → null 回落）；
//   ② importFromSitemap lastmod 透传：正常（同 host URL + lastmod 记录、跨 host 剔除、无 lastmod
//      不记录）、去重（重复 loc 只记一次且保留首个 lastmod）、触发条件（extractionEmpty / 显式
//      sitemapUrl / 默认零开销）；
//   ③ prepare 三层路径：lastmod 已变更→run、未变更→skip(not_newer_lastmod)、有条件头时 304 优先、
//      无侧车/非法 lastmod/revalidate 关闭 → 回落 exists 跳过（默认路径行为不变）。
// 覆盖（borrow:R3-2，Crawlee ThrottlingRequestManager 双时钟借鉴）：
//   ④ attempt：429 独立退避预算（不占普通额度）、Retry-After 优先、非 429 状态口径不变；
//   ⑤ TokenBucket 礼貌钟：429 暂停钟（Retry-After 夹取/指数回退/noteOk 归零）+ crawl-delay 节律钟
//      （首次放行、间隔内拒绝、到期放行、非法值忽略）+ HostRateLimiter 静态接线面；
// 覆盖（borrow:R3-1，doc_crawler allow_paths/deny_patterns 窄口径移植）：
//   ⑥ pathAllowed：目录边界前缀匹配、exclude 优先、空名单全放行、非法 URL 剔除、解码匹配。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sitemapLastmodChanged, importFromSitemap, prepare, pathAllowed } from '../src/channels/siteCrawl.mjs';
import { writeChapter, saveDownloadedMeta } from '../src/channels/base.mjs';
import { attempt } from '../src/engine/pipeline.mjs';
import { TokenBucket, HostRateLimiter } from '../src/engine/queue.mjs';

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok - ${msg}`); }
  else { failed++; console.error(`  FAIL - ${msg}`); }
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(a === e, `${msg}${a === e ? '' : `（期望 ${e}，实际 ${a}）`}`);
}

// ============ ① sitemapLastmodChanged 纯函数 ============
console.log('\n== sitemap lastmod 增量失效判定（borrow:R2-6）==');
{
  const T0 = '2026-01-01T00:00:00.000Z'; // 本地抓取时刻（ISO，引擎 pipeline 口径）
  eq(sitemapLastmodChanged('2026-06-01T00:00:00Z', T0), true, 'lastmod 晚于抓取时间 → 已变更(true)');
  eq(sitemapLastmodChanged('2025-01-01T00:00:00Z', T0), false, 'lastmod 早于抓取时间 → 未变更(false)');
  eq(sitemapLastmodChanged('2026-01-01T00:00:00.000Z', T0), false, 'lastmod 等于抓取时间 → 未变更(false，<=口径)');
  eq(sitemapLastmodChanged('2026-06-01', T0), true, '仅日期 lastmod（按 UTC 0 点解析）→ 已变更');
  eq(sitemapLastmodChanged('2026-06-01T00:00:00+08:00', '2026-05-31T20:00:00.000Z'), false, '带时区 lastmod 折算绝对时刻对比（早于抓取 → false）');
  eq(sitemapLastmodChanged('', T0), null, 'lastmod 缺失 → null（回落既有行为）');
  eq(sitemapLastmodChanged('not-a-date', T0), null, 'lastmod 非法 → null');
  eq(sitemapLastmodChanged('2026-06-01T00:00:00Z', ''), null, 'fetchedAt 缺失 → null');
  eq(sitemapLastmodChanged('2026-06-01T00:00:00Z', 'garbage'), null, 'fetchedAt 非法 → null');
  eq(sitemapLastmodChanged(undefined, undefined), null, '双缺失 → null');
}

// ============ ② importFromSitemap lastmod 透传 ============
console.log('\n== sitemap 导入 lastmod 透传（borrow:R2-6）==');
{
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>https://a.example.com/p1</loc><lastmod>2026-06-01T00:00:00+08:00</lastmod></url>
<url><loc>https://a.example.com/p2</loc><lastmod>2025-01-01</lastmod></url>
<url><loc>https://a.example.com/p3</loc></url>
<url><loc>https://a.example.com/p1</loc><lastmod>2099-09-09</lastmod></url>
<url><loc>https://other.example.com/x</loc><lastmod>2099-01-01</lastmod></url>
</urlset>`;
  const http = { get: async () => ({ html: xml, status: 200 }) };
  const seenUrls = new Set();
  const out = await importFromSitemap({ http, params: {}, baseUrl: 'https://a.example.com/', seenUrls, extractionEmpty: true });
  eq(out.urls.length, 3, '同 host 3 条导入（重复 loc 去重、跨 host 剔除）');
  eq(out.lastmods.get('https://a.example.com/p1'), '2026-06-01T00:00:00+08:00', '重复 loc 去重时保留首个 lastmod');
  eq(out.lastmods.get('https://a.example.com/p2'), '2025-01-01', '仅日期 lastmod 原样记录');
  ok(!out.lastmods.has('https://a.example.com/p3'), '无 lastmod 条目不记录（形状与旧版一致）');
  ok(!out.lastmods.has('https://other.example.com/x'), '跨 host URL 未导入也未记录');
  ok(seenUrls.has('https://a.example.com/p1'), 'seenUrls 同步去重');
  // 触发条件：默认零开销 / 显式 sitemapUrl
  const idle = await importFromSitemap({ http, params: {}, baseUrl: 'https://a.example.com/', seenUrls: new Set(), extractionEmpty: false });
  eq(idle.urls.length, 0, '无触发条件（非空目录 + 无显式 sitemapUrl）零请求零导入');
  const explicit = await importFromSitemap({ http, params: { sitemapUrl: 'https://a.example.com/sitemap.xml' }, baseUrl: 'https://a.example.com/', seenUrls: new Set(), extractionEmpty: false });
  eq(explicit.urls.length, 3, '显式 sitemapUrl 触发导入（lastmod 随行）');
  eq(explicit.lastmods.get('https://a.example.com/p2'), '2025-01-01', '显式链同样透传 lastmod');
}

// ============ ③ prepare 三层路径（真实 fs 沙箱） ============
console.log('\n== prepare lastmod 增量失效三层路径（borrow:R2-6）==');
const root = await mkdtemp(join(tmpdir(), 'adc-r3-'));
try {
  const sdir = join(root, '01_测试栏目');
  const mkUnit = (name, url, lastmod, chapterIdx = 1) => ({
    seq: 0, sectionIdx: 1, chapterIdx, sectionName: '测试栏目', name, url,
    ...(lastmod ? { lastmod } : {}),
  });
  const mkCtx = (params) => ({
    params: { revalidate: true, ...params },
    needsBrowser: false,
    sd: root,
    sdirOf: () => sdir,
  });
  // 盘上先落三个章节文件（exists 命中前提）
  await writeChapter(sdir, '001.001_页面A.md', { title: '页面A', markdown: '# A', url: 'https://a.example.com/a', channel: 'crawl', fetchedAt: '2026-01-01T00:00:00.000Z' });
  await writeChapter(sdir, '001.002_页面B.md', { title: '页面B', markdown: '# B', url: 'https://a.example.com/b', channel: 'crawl', fetchedAt: '2026-01-01T00:00:00.000Z' });
  await writeChapter(sdir, '001.003_页面C.md', { title: '页面C', markdown: '# C', url: 'https://a.example.com/c', channel: 'crawl', fetchedAt: '2026-01-01T00:00:00.000Z' });
  await writeChapter(sdir, '001.004_页面D.md', { title: '页面D', markdown: '# D', url: 'https://a.example.com/d', channel: 'crawl', fetchedAt: '2026-01-01T00:00:00.000Z' });
  await writeChapter(sdir, '001.005_页面E.md', { title: '页面E', markdown: '# E', url: 'https://a.example.com/e', channel: 'crawl', fetchedAt: '2026-01-01T00:00:00.000Z' });
  // 侧车：A/B 无条件头（lastmod 判定生效面），C 带 etag（304 优先），D 无侧车行
  await saveDownloadedMeta(root, { url: 'https://a.example.com/a', fetchedAt: '2026-01-01T00:00:00.000Z', sha256: null, bytes: 0, etag: null, lastModified: null });
  await saveDownloadedMeta(root, { url: 'https://a.example.com/b', fetchedAt: '2026-01-01T00:00:00.000Z', sha256: null, bytes: 0, etag: null, lastModified: null });
  await saveDownloadedMeta(root, { url: 'https://a.example.com/c', fetchedAt: '2026-01-01T00:00:00.000Z', sha256: null, bytes: 0, etag: 'e1', lastModified: null });

  // 304 优先验证：C 有 etag + lastmod 已变更，但源端 304 → 仍按 not_modified 跳过（条件 GET 权威）
  let httpCalls = 0;
  const ctx304 = mkCtx();
  ctx304.http = { get: async () => { httpCalls++; return { status: 304 }; } };
  const r304 = await prepare(mkUnit('页面C', 'https://a.example.com/c', '2099-01-01T00:00:00Z', 3), ctx304);
  eq(r304, { action: 'skip', reason: 'not_modified' }, '有条件头时 304 优先于 lastmod（源端权威）');
  eq(httpCalls, 1, '条件 GET 恰好发起一次');

  // A：lastmod 已变更（无条件头）→ run（重抓）
  const rChanged = await prepare(mkUnit('页面A', 'https://a.example.com/a', '2026-06-01T00:00:00Z'), mkCtx());
  eq(rChanged, { action: 'run' }, 'lastmod 晚于抓取时间且无条件头 → run（重抓）');

  // B：lastmod 未变更（无条件头）→ skip(not_newer_lastmod)
  const rSame = await prepare(mkUnit('页面B', 'https://a.example.com/b', '2025-01-01T00:00:00Z', 2), mkCtx());
  eq(rSame, { action: 'skip', reason: 'not_newer_lastmod' }, 'lastmod 早于抓取时间 → skip(not_newer_lastmod)');

  // D：无侧车行 → 回落 exists 跳过（现行为）
  const rNoMeta = await prepare(mkUnit('页面D', 'https://a.example.com/d', '2099-01-01T00:00:00Z', 4), mkCtx());
  eq(rNoMeta, { action: 'skip', reason: 'exists' }, '无侧车记录 → 回落 exists 跳过');

  // E：lastmod 非法（null 判定）→ 回落 exists 跳过
  const rBadLm = await prepare(mkUnit('页面E', 'https://a.example.com/e', 'not-a-date', 5), mkCtx());
  eq(rBadLm, { action: 'skip', reason: 'exists' }, 'lastmod 非法 → 回落 exists 跳过');

  // F：revalidate 关闭（默认路径）→ exists 跳过，零 http 调用（行为不变）
  const ctxOff = mkCtx({});
  ctxOff.params = {}; // revalidate 关闭
  ctxOff.http = { get: async () => { httpCalls++; return { status: 200, html: '<p>x</p>' }; } };
  const rOff = await prepare(mkUnit('页面A', 'https://a.example.com/a', '2099-01-01T00:00:00Z'), ctxOff);
  eq(rOff, { action: 'skip', reason: 'exists' }, 'revalidate 关闭 → 默认 exists 跳过（行为不变）');
  eq(httpCalls, 1, '默认路径零额外 http 请求');
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

// ============ ④ attempt：429 独立退避预算（borrow:R3-2） ============
console.log('\n== attempt 429 独立预算与 Retry-After（borrow:R3-2）==');
{
  // attempt 的退避定时器带 unref()（不拖住生产进程退出）；纯测试进程事件循环会因此提前收殓，
  // 故本段用 ref'd 空定时器临时托住事件循环，段末清理。
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const err429 = (retryAfterMs) => Object.assign(new Error('HTTP 429'), { status: 429, retryAfterMs: retryAfterMs ?? null });
    const errSt = (st) => Object.assign(new Error(`HTTP ${st}`), { status: st });
    // 正常：429 ×3 后成功——独立预算内成功，不占普通额度（retries=0 仍能重试 3 次）
    let n = 0;
    const r1 = await attempt(async () => { n++; if (n <= 3) throw err429(); return 'ok'; }, { retries: 0, retryBaseMs: 10, label: 't' });
    eq(r1, 'ok', '429 ×3 后成功（retries=0 仍走独立预算）');
    eq(n, 4, '共尝试 4 次（1 首发 + 3 独立退避）');
    // 边界：429 ×4 且 retries=0 → 独立预算耗尽 + 普通预算为 0 → 抛出
    let n2 = 0;
    let threw = false;
    try { await attempt(async () => { n2++; throw err429(); }, { retries: 0, retryBaseMs: 10, label: 't' }); }
    catch { threw = true; }
    ok(threw, '429 ×4 且 retries=0 → 最终抛出');
    eq(n2, 4, '共尝试 4 次（1 + 3 独立预算）');
    // 边界：Retry-After 优先——429 携带 retryAfterMs=1ms → 夹取 200ms，成功路径耗时 ≥190ms
    const t0 = Date.now();
    const r2 = await attempt(async () => { throw err429(1); return 0; }, { retries: 0, retryBaseMs: 10, label: 't' }).catch(() => 'thrown');
    const el = Date.now() - t0;
    eq(r2, 'thrown', 'Retry-After=1ms 的 429 在预算内仍耗尽抛出');
    ok(el >= 190, `Retry-After 夹取下限生效（实测 ${el}ms ≥ 190ms）`);
    // 口径不变：500（普通预算）在 retries=0 下不重试直接抛；404 不可重试立即抛
    let n3 = 0;
    await attempt(async () => { n3++; throw errSt(500); }, { retries: 0, retryBaseMs: 10, label: 't' }).catch(() => {});
    eq(n3, 1, '500 且 retries=0 → 不重试（普通预算口径不变）');
    let n4 = 0;
    await attempt(async () => { n4++; throw errSt(404); }, { retries: 5, retryBaseMs: 10, label: 't' }).catch(() => {});
    eq(n4, 1, '404 不可重试 → 1 次即停（口径不变）');
    // 口径不变：nonRetryable 标记立即终止
    let n5 = 0;
    await attempt(async () => { n5++; throw Object.assign(new Error('x'), { nonRetryable: true }); }, { retries: 5, retryBaseMs: 10, label: 't' }).catch(() => {});
    eq(n5, 1, 'nonRetryable → 1 次即停（口径不变）');
    // 口径不变：普通失败成功路径（retries=1，两次后成功）
    let n6 = 0;
    const r3 = await attempt(async () => { n6++; if (n6 <= 2) throw errSt(503); return 'ok'; }, { retries: 2, retryBaseMs: 5, label: 't' });
    eq(r3, 'ok', '503 ×2 后成功（普通预算口径不变）');
    eq(n6, 3, '共尝试 3 次');
  } finally {
    clearInterval(keepAlive);
  }
}

// ============ ⑤ TokenBucket 礼貌钟（borrow:R3-2） ============
console.log('\n== 令牌桶 429 暂停钟与 crawl-delay 节律钟（borrow:R3-2）==');
{
  // 429 暂停钟：Retry-After 夹取上限
  const b1 = new TokenBucket({ ratePerMinute: 0 }); // 不限流桶：令牌钟恒过，礼貌钟独立生效
  b1.note429(600000);
  ok(b1.pauseUntil - Date.now() <= 60000 + 50, 'Retry-After 夹取上限 60s');
  ok(b1.tryTake() === false, '暂停钟未到期不放行');
  b1.pauseUntil = Date.now() - 1;
  ok(b1.tryTake() === true, '暂停钟过期后放行（不限流桶）');
  // 429 指数回退（缺省 Retry-After）与 noteOk 归零
  const b2 = new TokenBucket({ ratePerMinute: 0 });
  b2.note429(null);
  ok(b2.pauseUntil - Date.now() >= 1900, '首次 429 缺省退避 ≈2s');
  b2.noteOk();
  b2.note429(null);
  ok(b2.pauseUntil - Date.now() <= 2100, 'noteOk 归零后回退档位重置为 2s');
  // crawl-delay 节律钟：首过、间隔内拒、到期放行、非法值忽略
  const b3 = new TokenBucket({ ratePerMinute: 0 });
  b3.applyCrawlDelay(1);
  ok(b3.tryTake() === true, '节律钟首次放行');
  ok(b3.tryTake() === false, '间隔内第二次拒绝');
  b3.lastTakeAt = Date.now() - 1500;
  ok(b3.tryTake() === true, '间隔到期后放行');
  const b4 = new TokenBucket({ ratePerMinute: 0 });
  b4.applyCrawlDelay(0); b4.applyCrawlDelay(-1); b4.applyCrawlDelay('x');
  eq(b4.minIntervalMs, 0, '非法 crawl-delay 一律忽略');
  b4.applyCrawlDelay(2); b4.applyCrawlDelay(1);
  eq(b4.minIntervalMs, 2000, '多次声明取更严者（2s）');
  // HostRateLimiter 静态接线面（URL 串/host 名兼容）
  HostRateLimiter.note429('https://r3-host-a.example.com/a', 500);
  ok(HostRateLimiter.bucketFor('r3-host-a.example.com').consec429 >= 1, 'note429(URL 串) 落到共享桶');
  HostRateLimiter.noteOk('https://r3-host-a.example.com/a');
  eq(HostRateLimiter.bucketFor('r3-host-a.example.com').consec429, 0, 'noteOk 归零');
  HostRateLimiter.applyCrawlDelay('https://r3-host-b.example.com/', 2);
  eq(HostRateLimiter.bucketFor('r3-host-b.example.com').minIntervalMs, 2000, 'applyCrawlDelay(URL 串) 落到共享桶');
  HostRateLimiter.note429('', null); HostRateLimiter.noteOk(''); HostRateLimiter.applyCrawlDelay('', 1); // 空入参安全
  ok(true, '空入参不抛错');
}

// ============ ⑥ pathAllowed 抓取范围路径过滤（borrow:R3-1） ============
console.log('\n== 路径白名单/黑名单过滤（borrow:R3-1）==');
{
  eq(pathAllowed('https://s.com/docs', { include: ['/docs'] }), true, 'include 前缀等值命中');
  eq(pathAllowed('https://s.com/docs/x', { include: ['/docs'] }), true, 'include 目录子路径命中');
  eq(pathAllowed('https://s.com/docsx', { include: ['/docs'] }), false, '目录边界：/docsx 不命中 /docs');
  eq(pathAllowed('https://s.com/docs?x=1', { include: ['/docs'] }), true, 'query 不参与匹配');
  eq(pathAllowed('https://s.com/docs/', { include: ['/docs/'] }), true, '尾随斜杠前缀归一命中');
  eq(pathAllowed('https://s.com/other', { include: ['/docs'] }), false, 'include 未命中剔除');
  eq(pathAllowed('https://s.com/docs/x', { include: [], exclude: [] }), true, '空名单全放行（默认行为不变）');
  eq(pathAllowed('https://s.com/docs/secret/x', { include: ['/docs'], exclude: ['/docs/secret'] }), false, 'exclude 优先于 include');
  eq(pathAllowed('https://s.com/docs/ok', { include: ['/docs'], exclude: ['/other'] }), true, 'exclude 未命中不影响');
  eq(pathAllowed('https://s.com/%E4%B8%AD%E6%96%87', { include: ['/中文'] }), true, 'pathname 解码后匹配');
  eq(pathAllowed('https://s.com/docs', { include: ['docs'] }), true, '缺前导斜杠自动补齐');
  eq(pathAllowed('not-a-url', {}), false, '非法 URL 剔除');
  eq(pathAllowed('', {}), false, '空 URL 剔除');
  const tail = Array(55).fill('/nope'); tail.push('/docs'); // 命中条目排在第 56 位 → 截断后不可见
  eq(pathAllowed('https://s.com/docs', { include: tail }), false, '名单截断至 50：越界条目失效');
  const head = ['/docs', ...Array(54).fill('/nope')]; // 命中条目在前 50 位内 → 正常生效
  eq(pathAllowed('https://s.com/docs', { include: head }), true, '名单截断至 50：界内条目生效');
}

// ============ 结果 ============
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
