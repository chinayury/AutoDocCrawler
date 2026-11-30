// queue/限流域单测（A-23 注册表空闲驱逐 + A-24 ratePerMinute=0 不限流 + A-27 probeCacheTtl 作用域）
// 运行：node tests/unit-queue-a.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { DAEMON_HEARTBEAT_KEY, DAEMON_STOP_KEY, DAEMON_TICK_MS, HostRateLimiter, TokenBucket } from '../src/engine/queue.mjs';
import { closeSandbox, createSandbox, pollUntil } from './e2e-harness.mjs';
import { createRunCtx, attempt, RetryBudget, classifyRetryReason } from '../src/engine/pipeline.mjs';
import { beginProbeCacheTtlScope, getProbeCacheTtl, setProbeCacheTtl } from '../src/crawler/recon.mjs';

// P24（T07）起本文件触库（daemonTick/停机链断言）。必须在任何 getDb 之前把单例定向内存库：
// createRunCtx 的 pickCookieFor 在 DB_PATH 存在时会经 pickAccountForHost 触 getDb——不先定向，
// 本文件的 kv 写入/对账清理会落到开发者真实 data/app.db 上（红线：不改 data/）。
const __store = await import('../src/db/store.mjs');
__store.setDbPath(':memory:');

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

await test('A-23: 注册表超阈值触发空闲驱逐，活跃 host 不受影响', async () => {
  const insts = new Map();
  for (let i = 0; i < 200; i++) {
    const inst = HostRateLimiter.forHost(`a23-host-${i}`); // 注册表逐 host 建实例
    inst.forHost(`a23-host-${i}`); // 建桶（每实例 1 桶形态）
    insts.set(`a23-host-${i}`, inst);
  }
  // 全部置为「空闲超时」（驱逐判定基于实例与桶的 lastUseAt；单测直接回拨时钟字段）
  const old = Date.now() - 700000;
  for (const inst of insts.values()) {
    inst.lastUseAt = old;
    for (const b of inst.buckets.values()) b.lastUseAt = old;
  }
  // 活跃 host：新触发一次（最近使用）
  const active = HostRateLimiter.forHost('a23-active');
  active.forHost('a23-active');
  // 触发驱逐：任意新 host 命中静态路径（注册表规模 ≥128 即清扫）
  HostRateLimiter.forHost('a23-trigger');
  // 被驱逐的实例：再次 forHost 返回新对象（旧实例已被删除重建）
  const reborn = HostRateLimiter.forHost('a23-host-0');
  assert2(reborn !== insts.get('a23-host-0'), '空闲超时实例应被驱逐（重建新实例）');
  // 活跃 host 不被驱逐
  const activeAgain = HostRateLimiter.forHost('a23-active');
  assert2(activeAgain === active, '活跃 host 实例不应被驱逐（限流状态/403 半速保留）');
  // 驱逐后注册表规模回落（通过活跃实例存活间接验证：其余 200 个空闲实例大部分被清）
  let kept = 0;
  for (let i = 0; i < 200; i++) {
    const cur = HostRateLimiter.forHost(`a23-host-${i}`);
    if (cur === insts.get(`a23-host-${i}`)) kept++;
  }
  assert2(kept < 20, `空闲实例应大面积被驱逐，仍存活 ${kept} 个`);
});

await test('A-24: TokenBucket ratePerMinute=0/Infinity 恒放行（不限流）', async () => {
  const b0 = new TokenBucket({ ratePerMinute: 0, burst: 1 });
  for (let i = 0; i < 1000; i++) assert2(b0.tryTake(1) === true, `rate=0 第 ${i} 次取用不应被限`);
  const bInf = new TokenBucket({ ratePerMinute: Infinity, burst: 1 });
  for (let i = 0; i < 1000; i++) assert2(bInf.tryTake(1) === true, `rate=Infinity 第 ${i} 次取用不应被限`);
  // halve 不把不限流改成 1/分钟（原实现 Math.max(1, 0/2)=1）
  b0.halve();
  assert2(b0.ratePerMinute === 0, `不限流桶 halve 后仍不限流，实际 ${b0.ratePerMinute}`);
  // 1/120 正常路径不变：burst=1 → 第 2 次取用失败（等待回填）
  const b120 = new TokenBucket({ ratePerMinute: 120, burst: 1 });
  assert2(b120.tryTake(1) === true, '正常桶首取应成功');
  assert2(b120.tryTake(1) === false, '正常桶超 burst 应失败（限流语义保留）');
});

await test('A-24: createRunCtx ratePerMinute=0 → 私有无限流门（本机 50 连发即时完成）', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'a24-ctx-'));
  const { createServer } = await import('node:http');
  const srv = createServer((q, s2) => { s2.writeHead(200); s2.end('ok'); });
  await new Promise(r => srv.listen(18971, '127.0.0.1', r));
  const beforeDefaults = JSON.stringify(HostRateLimiter.sharedDefaults());
  const ctx = createRunCtx(null, { params: { ratePerMinute: 0, rateBurst: 5, retries: 0, requestTimeoutMs: 5000 }, outputDir: outDir, decision: {} });
  assert2(Number.isFinite(ctx.params.ratePerMinute) && ctx.params.ratePerMinute === 0, 'params 应保留 0');
  const t0 = Date.now();
  for (let i = 0; i < 50; i++) await ctx.http.get(`http://127.0.0.1:18971/a24-${i}`); // 50 连发快速通过
  const ms = Date.now() - t0;
  assert2(ms < 1000, `0 配置下 50 次 get 应即时完成（无 120/min 限流），实际 ${ms}ms`);
  assert2(JSON.stringify(HostRateLimiter.sharedDefaults()) === beforeDefaults, '无限流私有门不应触碰注册表兜底 defaults（无漂移）');
  srv.close();
  await new Promise(r => srv.close(r));
  void 0;
  // 尾注：注册表兜底写入仅在共享门路径（rate>0）；0 走私有门故 defaults 不被 0 污染也不随历史漂移
  // 注册表兜底不被 0 污染、也不被上次有效值漂移：setDefaults(0) 后共享 defaults = 0（不限流写入合法化）
  HostRateLimiter.setDefaults({ ratePerMinute: 0, burst: 5 });
  assert2(HostRateLimiter.sharedDefaults().ratePerMinute === 0, 'setDefaults(0) 应生效（0=不限流）');
  HostRateLimiter.setDefaults({ ratePerMinute: 120, burst: 5 }); // 还原，不影响其他用例
});

await test('A-27: probeCacheTtl 栈式作用域——并发嵌套还原顺序正确', async () => {
  const before = getProbeCacheTtl();
  const endA = beginProbeCacheTtlScope(1000);
  assert2(getProbeCacheTtl() === 1000, '挂载 A(1000) 后生效值 = 1000');
  const endB = beginProbeCacheTtlScope(5000);
  assert2(getProbeCacheTtl() === 1000, '并发嵌套取活跃声明最小值（短 TTL 优先防污染）');
  endB();
  assert2(getProbeCacheTtl() === 1000, 'B 摘除后仍为 A 的 1000（先结束者不污染后到者）');
  endA();
  assert2(getProbeCacheTtl() === before, `全部摘除后还原全局缺省：${getProbeCacheTtl()}`);
  // 单目标场景行为不变：单作用域即其声明值
  const endC = beginProbeCacheTtlScope(7000);
  assert2(getProbeCacheTtl() === 7000, '单作用域生效值 = 声明值');
  endC();
  assert2(getProbeCacheTtl() === before, '摘除后还原');
  // 非法值 no-op ender
  const endBad = beginProbeCacheTtlScope(-1);
  endBad();
  assert2(getProbeCacheTtl() === before, '非法 TTL 应为 no-op');
  // 兼容面：setProbeCacheTtl 仍可设全局缺省（无活跃作用域时生效）
  setProbeCacheTtl(1234);
  assert2(getProbeCacheTtl() === 1234, '无作用域时 setProbeCacheTtl 兼容生效');
  setProbeCacheTtl(before);
});

// ===== P05 URL 变体归并去重（borrow:firecrawl normalizeURL/generateURLPermutations）=====
await test('P05: 归一感知 Set 包装——四类变体 add 后 has 原串/任一变体均命中（变体归并矩阵）', async () => {
  const { NormalizedUrlSet, normalizeUrl } = await import('../src/engine/queue.mjs');
  const s = new NormalizedUrlSet();
  s.add('https://www.example.com/docs/getting-started');
  // ① www/非 www ② http/https ③ index.html ④ 尾斜杠
  const variants = [
    'https://example.com/docs/getting-started',
    'http://www.example.com/docs/getting-started',
    'http://example.com/docs/getting-started',
    'https://example.com/docs/getting-started/',
    'https://www.example.com/docs/getting-started/',
    'https://example.com/docs/getting-started/index.html',
    'https://example.com/docs/getting-started/index.htm',
    'https://example.com/docs/getting-started/index.php',
  ];
  for (const v of variants) assert2(s.has(v) === true, `变体 ${v} 应命中已归并键（add www 形态后）`);
  assert2(s.size === 1, `四类变体应归并为一个 lockTarget，实际 size=${s.size}`);
  // 反向：add 裸形态，has www 形态同样命中（双向归一）
  const s2 = new NormalizedUrlSet();
  s2.add('http://example.com/a/b');
  assert2(s2.has('https://www.example.com/a/b/') === true, '反向 add 裸形态后 has www/https/斜杠变体应命中');
  // 不同 URL 不误并
  assert2(s.has('https://example.com/docs/other') === false, '不同路径不得误并');
  // query 保留：带 query 与不带是两个键（分页 ?page=N 不被裸路径吞并）
  const s3 = new NormalizedUrlSet();
  s3.add('http://example.com/list');
  assert2(s3.has('http://example.com/list?page=2') === false, 'query 不得被剥除（分页 URL 语义）');
  s3.add('http://example.com/list?page=2');
  assert2(s3.size === 2, `query 变体应独立计数，实际 ${s3.size}`);
  // hash 路由（#/ 与 #!/）整体保留
  assert2(normalizeUrl('https://x.com/#/docs/a') === 'https://x.com/#/docs/a', 'hash 路由应整体保留');
  assert2(normalizeUrl('https://x.com/page#frag') === 'https://x.com/page', '普通锚点 hash 应剥除');
  // 迭代面输出原始值（首个 add 的原串保序）
  assert2([...s][0] === 'https://www.example.com/docs/getting-started', `迭代面应输出首个原始串，实际 ${[...s][0]}`);
});

await test('P05: sitemap 导入场景——TOC 已规划 www 形态后，sitemap 的非 www 变体不再重复导入', async () => {
  const { NormalizedUrlSet } = await import('../src/engine/queue.mjs');
  const { importFromSitemap } = await import('../src/channels/siteCrawl.mjs');
  const seenUrls = new NormalizedUrlSet();
  seenUrls.add('https://www.example.com/docs'); // 目录抽取已规划的 www 形态
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>http://example.com/docs</loc></url>
  <url><loc>http://example.com/docs/index.html</loc></url>
  <url><loc>http://example.com/docs2</loc></url>
</urlset>`;
  const http = { get: async () => ({ status: 200, html: xml }) };
  const out = await importFromSitemap({
    http, params: { sitemapUrl: 'http://example.com/sitemap.xml' },
    baseUrl: 'http://example.com/', seenUrls, extractionEmpty: false,
  });
  assert2(!out.urls.includes('http://example.com/docs'), `www 变体（TOC 已规划）不得重复导入：${JSON.stringify(out.urls)}`);
  assert2(!out.urls.includes('http://example.com/docs/index.html'), `index.html 变体不得重复导入：${JSON.stringify(out.urls)}`);
  assert2(out.urls.includes('http://example.com/docs2'), `新 URL 应正常导入：${JSON.stringify(out.urls)}`);
  assert2(out.urls.length === 1, `变体归并后应只导入 1 条，实际 ${JSON.stringify(out.urls)}`);
  // 对照：原生 Set（合成 ctx 回落形态）下同场景会重复导入两条变体
  const plainSeen = new Set();
  plainSeen.add('https://www.example.com/docs');
  const outPlain = await importFromSitemap({
    http, params: { sitemapUrl: 'http://example.com/sitemap.xml' },
    baseUrl: 'http://example.com/', seenUrls: plainSeen, extractionEmpty: false,
  });
  assert2(outPlain.urls.length === 3, `原生 Set 对照应重复导入全部 3 条变体（缺陷形态复现），实际 ${JSON.stringify(outPlain.urls)}`);
});

await test('P05: expandPagination 判重语义护栏——同串 add 后 has 必命中（包装 has/add 同一归一函数）', async () => {
  const { NormalizedUrlSet } = await import('../src/engine/queue.mjs');
  const { importFromFeeds } = await import('../src/channels/siteCrawl.mjs');
  const s = new NormalizedUrlSet();
  const urls = ['http://example.com/a', 'http://example.com/b?x=1', 'https://example.com/c#/route'];
  for (const u of urls) s.add(u);
  for (const u of urls) assert2(s.has(u) === true, `同串 has 必命中（语义护栏）：${u}`);
  // feed 导入：seenUrls 已登记的 URL（含变体）不再导入
  const seen = new NormalizedUrlSet();
  seen.add('https://www.example.com/feed-item-1');
  const html = `<html><body>
    <link rel="alternate" type="application/rss+xml" href="/feed.xml">
  </body></html>`;
  const feedXml = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><link>http://example.com/feed-item-1</link></item>
    <item><link>http://example.com/feed-item-2</link></item>
  </channel></rss>`;
  const http = { get: async () => ({ status: 200, html: feedXml }) };
  const out = await importFromFeeds({ http, indexHtml: html, baseUrl: 'http://example.com/', seenUrls: seen });
  assert2(out.urls.includes('http://example.com/feed-item-2'), `新 URL 应导入：${JSON.stringify(out.urls)}`);
  assert2(out.urls.filter(u => u.includes('feed-item-1')).length === 0, `www 变体（已登记）不得重复导入：${JSON.stringify(out.urls)}`);
});

// ===== T04/P17 分类重试预算（borrow:firecrawl RetryTracker）=====
await test('P17: 失败原因分类——超时/挑战页共享 fetch 桶，429 独立，通用失败归 parse', async () => {
  assert2(classifyRetryReason({ timeout: true }) === 'fetch', `超时应归 fetch，实际 ${classifyRetryReason({ timeout: true })}`);
  assert2(classifyRetryReason({ challenge: true }) === 'fetch', '渲染回退（200 挑战页软失败）应与超时共享 fetch 桶（防每种各一份额度）');
  assert2(classifyRetryReason({ status: 429 }) === 'rate429', '429 限流应独立计桶');
  assert2(classifyRetryReason(Object.assign(new Error('x'), { status: 503 })) === 'parse', '无结构标记的 5xx 应归 parse 桶');
  assert2(classifyRetryReason(new Error('ECONNRESET')) === 'parse', '通用网络异常应归 parse 桶');
});

await test('P17: 共享桶超限错误携带 stats 快照（message + retryStats），不传 budget 行为不变', async () => {
  // attempt 内部退避定时器为 unref（不拖进程退出）；纯单测环境无其他 ref'd 句柄时事件循环会在
  // await 期间清空 → unsettled top-level await 提前退出（unit-manager-a 同款教训）。ref'd 看门定时器撑住循环。
  let keepAlive = setTimeout(() => {}, 10000); // ref'd
  const done = () => { if (keepAlive) { clearTimeout(keepAlive); keepAlive = null; } };
  try {
  // 超时×3 + 挑战×1 → fetch 共享桶（上限 4）超限：第 4 次记录后立即抛快照错误
  const b = new RetryBudget();
  let n = 0;
  let caught = null;
  try {
    await attempt(async () => {
      n++;
      throw n <= 3 ? Object.assign(new Error('t'), { timeout: true }) : Object.assign(new Error('c'), { challenge: true });
    }, { retries: 10, retryBaseMs: 1, budget: b });
  } catch (e) { caught = e; }
  assert2(caught, `fetch 桶超限应抛错，实际第 ${n} 次后仍返回`);
  // 桶语义与既有 429 独立预算对齐（count > cap 才超限）：上限 4 = 容忍 4 次同源失败，第 5 次抛快照中止
  assert2(n === 5, `超限应在第 5 次失败即时中止（不再退避重试），实际 ${n}`);
  assert2(caught.budgetExceeded === true, `错误应带 budgetExceeded 标记：${JSON.stringify(caught.retryStats)}`);
  assert2(caught.retryStats && caught.retryStats.counts.fetch === 5, `快照应含 fetch×5：${JSON.stringify(caught.retryStats)}`);
  assert2(caught.retryStats.total === 5 && caught.retryStats.caps.fetch === 4, `快照应含 total/caps：${JSON.stringify(caught.retryStats)}`);
  assert2(/重试预算超限/.test(caught.message), `message 应带快照文案：${caught.message}`);
  // 对照：不传 budget——普通重试语义不变（跑满 retries+1 次，错误不带预算标记）
  let calls = 0;
  let plain = null;
  try {
    await attempt(async () => { calls++; throw Object.assign(new Error('t'), { timeout: true }); }, { retries: 2, retryBaseMs: 1 });
  } catch (e) { plain = e; }
  assert2(calls === 3, `无 budget 应跑满 retries（1+2 次），实际 ${calls}`);
  assert2(plain && plain.budgetExceeded === undefined, `无 budget 错误不应带预算标记：${JSON.stringify(plain && plain.retryStats)}`);
  // 独立桶不互相透支：429 打满自己的桶不影响 fetch 桶额度
  const b2 = new RetryBudget();
  let m429 = 0;
  try {
    await attempt(async () => { m429++; throw Object.assign(new Error('r'), { status: 429 }); }, { retries: 10, retryBaseMs: 1, budget: b2 });
  } catch (e) { /* 429 桶（上限 3）超限抛出 */ }
  assert2(m429 === 4, `rate429 独立桶超限应在第 4 次中止，实际 ${m429}`);
  assert2(b2.snapshot().counts.fetch === 0, `429 超限不得透支 fetch 桶：${JSON.stringify(b2.snapshot().counts)}`);
  } finally { done(); }
});

// ===== T07/P24 daemon 守护模式：心跳 kv 写入 + 停止标志优雅退出 =====
await test('P24: daemonTick 写心跳 kv + 停止标志命中/未命中两态', async () => {
  const store = await import('../src/db/store.mjs');
  const { daemonTick, DAEMON_HEARTBEAT_KEY, DAEMON_STOP_KEY } = await import('../src/engine/queue.mjs');
  const t1 = await daemonTick({ now: 1699999999999 });
  assert2(t1.heartbeatWritten === true, `心跳应写入成功：${JSON.stringify(t1)}`);
  assert2(t1.stopRequested === false, '未设停止标志时应返回 stopRequested=false');
  assert2(store.kvGet(DAEMON_HEARTBEAT_KEY) === 1699999999999, `心跳时间戳应落 kv（${DAEMON_HEARTBEAT_KEY}），实际 ${JSON.stringify(store.kvGet(DAEMON_HEARTBEAT_KEY))}`);
  // 停止标志：任意真值即命中（T22④ 写时间戳形态 / T25③ boolean 形态）；false/缺席不命中
  for (const v of [true, 1, 'true', Date.now()]) {
    store.kvSet(DAEMON_STOP_KEY, v);
    const t = await daemonTick();
    assert2(t.stopRequested === true, `停止标志 ${JSON.stringify(v)} 应命中，实际 ${JSON.stringify(t)}`);
  }
  store.kvSet(DAEMON_STOP_KEY, false);
  assert2((await daemonTick()).stopRequested === false, 'false 标志不应命中（退出路径消费后清理的回写形态）');
  store.kvSet(DAEMON_STOP_KEY, null);
  assert2((await daemonTick()).stopRequested === false, 'null 标志不应命中');
});

await test('P24: 空闲守护进程持续运行，下一次心跳消费停止标志并退出', async () => {
  const sandbox = await createSandbox({ name: 'daemon-cli-' + process.pid });
  let db;
  try {
    const store = await import(pathToFileURL(join(sandbox.root, 'src/db/store.mjs')).href);
    db = store.getDb();
    // 在真实 CLI 子进程登记一个仅靠 unref 退避结束的目标；由父进程回读其完成记录。
    await writeFile(join(sandbox.root, 'pending-target.mjs'), `
      import { TaskManager } from './src/engine/manager.mjs';
      import { kvSet } from './src/db/store.mjs';
      const stop = TaskManager.prototype.stop;
      TaskManager.prototype.stop = function () {
        const promise = new Promise(resolve => {
          setTimeout(() => {
            kvSet('test:target-drained', true);
            resolve();
          }, 1200).unref();
        });
        this.inflight.set('test-backoff', { promise });
        return stop.call(this);
      };
    `);
    const child = spawn(process.execPath, ['--import', './pending-target.mjs', 'run.mjs', 'admin', '--daemon'], { cwd: sandbox.root, stdio: 'ignore' });
    sandbox.proc = child;
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    await pollUntil('守护进程首次心跳', 30000, () => exited() || store.kvGet(DAEMON_HEARTBEAT_KEY));
    const first = store.kvGet(DAEMON_HEARTBEAT_KEY);
    assert.ok(first > 0, '启动后应写入心跳');
    store.kvSet(DAEMON_STOP_KEY, true);
    await pollUntil('守护进程消费停止标志', DAEMON_TICK_MS + 15000, exited);
    assert.equal(child.exitCode, 0);
    assert.ok(store.kvGet(DAEMON_HEARTBEAT_KEY) > first, '空队列应维持到下一轮心跳');
    assert.equal(store.kvGet(DAEMON_STOP_KEY), false);
    assert.equal(store.kvGet('test:target-drained'), true, '退出前必须完成退避中的目标');
  } finally {
    db?.close();
    const cleanup = await closeSandbox(sandbox);
    assert.equal(cleanup.dir, 'removed');
  }
});

await test('P24: 并发停止请求都等待在途目标完成', async () => {
  const { TaskManager } = await import('../src/engine/manager.mjs');
  const manager = new TaskManager({ dbPath: ':memory:' });
  const target = Promise.withResolvers();
  try {
    await pollUntil('引擎启动', 5000, () => manager.started);
    manager.inflight.set('pending-stop-test', { promise: target.promise });
    const first = manager.stop();
    const second = manager.stop();
    assert.equal(manager.stopping, true);
    const completed = [];
    first.then(() => completed.push('first'));
    second.then(() => completed.push('second'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(completed, [], '目标完成前，两次停机都应继续等待');
    target.resolve();
    await Promise.all([first, second]);
    assert.equal(completed.length, 2);
  } finally {
    target.resolve();
    await manager.stop();
  }
});

await test('P24: 优雅退出对齐——manager.stop() 不领取不执行、不留 interrupted 任务残留', async () => {
  const store = await import('../src/db/store.mjs');
  const { TaskManager } = await import('../src/engine/manager.mjs');
  const task = store.createTask({ name: 'T07-daemon-stop', mode: 'url', outputDir: '/tmp/t07-out' });
  const target = store.createTarget({ taskId: task.id, seq: 1, type: 'url', target: 'http://example.com/t07', dedupKey: 'url|http://example.com/t07' });
  await store.updateTask(task.id, { status: 'canceled' }); // 对账不触碰 canceled 任务、领取闸不放行（隔离执行面，纯验停机链无状态改写）
  // 同款守护退出路径：构造后立即 stop()——stopping 先于 runLoop 首轮领取置位（确定性，无网络执行）
  const manager = new TaskManager({ dbPath: ':memory:', targetConcurrency: 2, pollIntervalMs: 50 });
  await manager.stop();
  await new Promise(r => setTimeout(r, 300)); // ref'd 观察窗：误领取/误改写会在此暴露
  assert2(store.getTask(task.id).status === 'canceled', `停机链不得改写任务行（无 interrupted 残留），实际 ${store.getTask(task.id).status}`);
  assert2(store.getTarget(target.id).status === 'pending', `停机链不得领取/改写目标行（无 interrupted 残留），实际 ${store.getTarget(target.id).status}`);
  assert2(!store.getTarget(target.id).leaseOwner && !store.getTarget(target.id).leaseExpiresAt, '停机后目标行不得残留租约');
});

// ===== 汇总 =====
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
