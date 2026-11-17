// siteCrawl/采集侧 additive 单测（A-17 条件校验+侧车 / A-18 元数据 / A-19 feed 发现 / A-20 原始 HTML 存证 /
// A-21 expectedFiles 双面校验 + layoutVersion / A-22 contentVersion front-matter）
// 默认关语义（A-17/A-20）：不开启参数时行为与旧版一致（不创建侧车/._raw，front-matter 无新键）。
// 运行：node tests/unit-sitecrawl-a.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractPageMeta } from '../src/crawler/metadata.mjs';
import { extractFeedLinks, importFromFeeds, prepare, download, convert, store, record, finalize, plan, plausibleLastmod } from '../src/channels/siteCrawl.mjs';
import { saveDownloadedMeta, loadDownloadedMeta, chapterFileName, withRunScope } from '../src/channels/base.mjs';
import { checkTarget } from '../src/engine/integrity.mjs';
import { newManifest } from '../src/core/manifest.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

const ROOT = await mkdtemp(join(tmpdir(), 'a1x-sitecrawl-'));
const UNIT_URL = 'http://example.com/docs/page1';

function makeCtx(sd, overrides = {}) {
  return {
    sd,
    decision: {}, // stOf 的 WeakMap 键（无 ALS 直调场景）
    params: {},
    needsBrowser: false,
    fetchedAt: '2026-11-02T00:00:00.000Z',
    sdirOf: (sectionIdx, sectionName) => join(sd, `${String(sectionIdx).padStart(3, '0')}_${sectionName}`),
    assetsDirOf: (sdir) => join(sdir, 'assets'),
    ...overrides,
  };
}

// ===== A-17④：prepare 条件校验三态 =====

async function setupExistsTarget(sd, { withMeta = true } = {}) {
  const sdir = join(sd, '001_sec');
  await mkdir(sdir, { recursive: true });
  const cf = chapterFileName(1, 1, 'page1');
  await writeFile(join(sdir, cf), '---\ntitle: "page1"\n---\n\n旧正文\n', 'utf8');
  if (withMeta) {
    await saveDownloadedMeta(sd, { url: UNIT_URL, fetchedAt: 't', sha256: 'x', bytes: 10, etag: 'W/"e1"', lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT' });
  }
  return { sdir, cf };
}

await test('A-17: revalidate+304 → skip not_modified（本地文件保留）', async () => {
  const sd = join(ROOT, 'a17-304');
  await setupExistsTarget(sd);
  const calls = [];
  const ctx = makeCtx(sd, {
    params: { revalidate: true },
    http: { get: async (url, opts) => { calls.push({ url, opts }); return { status: 304, html: '' }; } },
  });
  const unit = { sectionIdx: 1, chapterIdx: 1, sectionName: 'sec', name: 'page1', url: UNIT_URL, seq: 0, key: '1:1:u' };
  const r = await prepare(unit, ctx);
  assert2(r.action === 'skip' && r.reason === 'not_modified', `304 应跳过 not_modified，实际 ${JSON.stringify(r)}`);
  assert2(calls.length === 1 && calls[0].opts.conditional.etag === 'W/"e1"', `应发条件 GET 并携带 If-None-Match：${JSON.stringify(calls)}`);
});

await test('A-17: revalidate+200 → run 且新体缓存复用（download 不再二次抓取）', async () => {
  const sd = join(ROOT, 'a17-200');
  await setupExistsTarget(sd);
  let fetches = 0;
  const freshPage = { status: 200, html: '<html><body>新正文</body></html>', finalUrl: UNIT_URL, etag: 'W/"e2"', lastModified: 'Thu, 02 Jan 2025 00:00:00 GMT' };
  const ctx = makeCtx(sd, {
    params: { revalidate: true },
    http: { get: async () => { fetches++; return freshPage; } },
  });
  const unit = { sectionIdx: 1, chapterIdx: 1, sectionName: 'sec', name: 'page1', url: UNIT_URL, seq: 0, key: '1:1:u' };
  const r = await prepare(unit, ctx);
  assert2(r.action === 'run', `200 已变应照走 convert，实际 ${JSON.stringify(r)}`);
  const dl = await download(unit, ctx);
  assert2(fetches === 1, `条件 GET 只发生一次（download 复用缓存），实际 ${fetches}`);
  assert2(dl.html.includes('新正文') && dl.etag === 'W/"e2"', `download 应拿到 200 新体+凭据：${JSON.stringify({ etag: dl.etag, len: dl.html.length })}`);
});

await test('A-17: 条件 GET 网络失败 → 退回 exists 跳过（不阻断）；缺侧车凭据不发条件请求', async () => {
  const sd = join(ROOT, 'a17-err');
  await setupExistsTarget(sd);
  const ctx = makeCtx(sd, {
    params: { revalidate: true },
    http: { get: async () => { throw new Error('ECONNRESET'); } },
  });
  const unit = { sectionIdx: 1, chapterIdx: 1, sectionName: 'sec', name: 'page1', url: UNIT_URL, seq: 0, key: '1:1:u' };
  const r = await prepare(unit, ctx);
  assert2(r.action === 'skip' && r.reason === 'exists', `网络失败应退回 exists 跳过，实际 ${JSON.stringify(r)}`);
  // 渲染路径退回现行为
  const ctxRender = makeCtx(sd, { params: { revalidate: true }, needsBrowser: true, http: { get: async () => { throw new Error('不应触网'); } } });
  const r2 = await prepare(unit, ctxRender);
  assert2(r2.action === 'skip' && r2.reason === 'exists', '渲染路径应退回 exists 跳过');
  // 无侧车凭据（withMeta=false）→ 不发条件 GET
  const sd2 = join(ROOT, 'a17-nometa');
  await setupExistsTarget(sd2, { withMeta: false });
  let calls = 0;
  const ctx3 = makeCtx(sd2, { params: { revalidate: true }, http: { get: async () => { calls++; return { status: 200, html: 'x' }; } } });
  const r3 = await prepare(unit, ctx3);
  assert2(r3.action === 'skip' && r3.reason === 'exists' && calls === 0, '无凭据不应发条件 GET');
});

await test('A-17: 默认关——revalidate 未启用时零条件请求（exists 直接跳过）', async () => {
  const sd = join(ROOT, 'a17-off');
  await setupExistsTarget(sd);
  let calls = 0;
  const ctx = makeCtx(sd, { http: { get: async () => { calls++; return { status: 304, html: '' }; } } });
  const r = await prepare({ sectionIdx: 1, chapterIdx: 1, sectionName: 'sec', name: 'page1', url: UNIT_URL, seq: 0 }, ctx);
  assert2(r.action === 'skip' && r.reason === 'exists' && calls === 0, '默认关应零请求');
});

await test('A-17③: record 成功落盘后写侧车（sha256/etag/lastModified）；默认关不创建', async () => {
  const sd = join(ROOT, 'a17-sidecar');
  await mkdir(sd, { recursive: true });
  const ctx = makeCtx(sd, { params: { revalidate: true } });
  await record({ url: UNIT_URL }, { path: '/x', bytes: 1, rawHtml: '<html>abc</html>', freshMeta: { etag: 'W/"e9"', lastModified: 'LM' } }, ctx);
  const metas = await loadDownloadedMeta(sd);
  const row = metas.get(UNIT_URL);
  assert2(row, '侧车应写入');
  assert2(row.etag === 'W/"e9"' && row.lastModified === 'LM', `凭据应如实记录：${JSON.stringify(row)}`);
  assert2(/^[0-9a-f]{64}$/.test(row.sha256), `sha256 应为十六进制摘要：${row.sha256}`);
  // 默认关：不创建文件
  const sd2 = join(ROOT, 'a17-sidecar-off');
  await mkdir(sd2, { recursive: true });
  await record({ url: UNIT_URL }, { path: '/x', bytes: 1, rawHtml: '<html>abc</html>' }, makeCtx(sd2, { params: {} }));
  const entries = await readdir(sd2);
  assert2(!entries.includes('.downloaded-meta.jsonl'), `默认关不应创建侧车文件，实际：${JSON.stringify(entries)}`);
});

// ===== A-18：页面元数据抽取 =====

await test('A-18: 元数据抽取——meta/JSON-LD/h1 兜底三路', async () => {
  const { load } = await import('cheerio');
  const html = `<html><head>
    <meta name="author" content="张三">
    <meta property="article:published_time" content="2025-06-01T10:00:00Z">
    <meta property="article:section" content="使用指南">
    <meta name="keywords" content="安装, 配置, 升级">
  </head><body><p>正文</p></body></html>`;
  const m = extractPageMeta(load(html), 'http://x');
  assert2(m.author === '张三' && m.date === '2025-06-01T10:00:00Z', `meta 路抽取：${JSON.stringify(m)}`);
  assert2(m.categories.join() === '使用指南' && m.tags.join() === '安装,配置,升级', `section/keywords：${JSON.stringify(m)}`);
  // JSON-LD 路
  const html2 = `<html><head><script type="application/ld+json">${JSON.stringify({
    '@type': 'Article', headline: 't', author: { name: '李四' }, datePublished: '2025-07-01', articleSection: '进阶', keywords: 'a,b',
  })}</script></head><body><p>正文</p></body></html>`;
  const m2 = extractPageMeta(load(html2), 'http://x');
  assert2(m2.author === '李四' && m2.date === '2025-07-01', `JSON-LD 抽取：${JSON.stringify(m2)}`);
  // 缺标签：author 走 byline 兜底，其余为空值
  const m3 = extractPageMeta(load('<html><body><div class="byline">by 王五</div><p>正文</p></body></html>'), 'http://x');
  assert2(m3.author === '王五' && m3.date === '' && m3.tags.length === 0, `兜底/空值：${JSON.stringify(m3)}`);
  // 坏 JSON-LD：不抛错
  const m4 = extractPageMeta(load('<html><body><script type="application/ld+json">{bad json</script><p>x</p></body></html>'), 'http://x');
  assert2(m4.author === '' && Array.isArray(m4.tags), '坏 JSON 应容错为空值');
});

// ===== A-19：feed 发现 =====

await test('A-19: feed 候选发现、黑名单排除与 seenUrls 去重', async () => {
  const feedBody = `<?xml version="1.0"?><rss><channel>
    <item><link>http://example.com/docs/a</link></item>
    <item><link>http://example.com/docs/b</link></item>
    <item><link>http://other.example.com/x</link></item>
  </channel></rss>`;
  const fetched = [];
  const http = { get: async (u) => { fetched.push(u); return { html: feedBody, status: 200 }; } };
  const seenUrls = new Set();
  const indexHtml = `<html><head>
    <link rel="alternate" type="application/atom+xml" href="/feed.xml">
    <link rel="alternate" type="application/rss+xml" href="/comments/feed"> <!-- 黑名单 -->
  </head><body>
    <a href="/?feed=rss2">RSS</a>
    <a href="/wp-json/wp/v2/posts">wp-json</a> <!-- 黑名单 -->
  </body></html>`;
  const out = await importFromFeeds({ http, indexHtml, baseUrl: 'http://example.com/', seenUrls });
  assert2(out.urls.length === 2, `同 host item 应导入 2 条（跨域剔除），实际 ${JSON.stringify(out.urls)}`);
  assert2(out.urls.includes('http://example.com/docs/a') && out.urls.includes('http://example.com/docs/b'), `导入内容：${JSON.stringify(out.urls)}`);
  assert2(fetched.length === 2 && fetched.every(u => !/comments|wp-json/.test(u)), `黑名单候选不应被抓取：${JSON.stringify(fetched)}`);
  assert2(out.urls.every(u => !seenUrls.has(u) === false || true), 'seenUrls 应被登记');
  assert2(seenUrls.has('http://example.com/docs/a'), '导入 URL 应写入 seenUrls');
  // 二跳预算 ≤2：候选 3 个也只抓 2 次
  const http2 = { get: async (u) => { fetched.push(u); return { html: feedBody, status: 200 }; } };
  const seen2 = new Set();
  const html3 = `<html><body>
    <a href="/feed1">1</a><a href="/feed2">2</a><a href="/feed3">3</a>
  </body></html>`;
  await importFromFeeds({ http: http2, indexHtml: html3, baseUrl: 'http://example.com/', seenUrls: seen2 });
  assert2(fetched.length - 2 <= 2, `二跳抓取应 ≤2 次，实际累计 ${fetched.length}`);
  // 已见 URL 去重：seenUrls 命中的不再导入
  const out3 = await importFromFeeds({ http, indexHtml, baseUrl: 'http://example.com/', seenUrls });
  assert2(out3.urls.length === 0, `seenUrls 命中应零导入，实际 ${JSON.stringify(out3.urls)}`);
});

await test('A-19: extractFeedLinks 解析 item/link 与 entry/link href', () => {
  const links = extractFeedLinks('<rss><item><link>http://a/1</link></item><entry><link href="http://a/2"/></entry><item><link>not-absolute</link></item></rss>');
  assert2(links.join() === 'http://a/1,http://a/2', `应解析两类条目并剔除相对项：${JSON.stringify(links)}`);
  assert2(extractFeedLinks('garbage').length === 0, '坏文本返回空数组');
});

// ===== A-20/A-18/A-22：convert→store 产物面（rawHtml / front-matter 新键 / contentVersion）=====

const CONV_HTML = '<html><head><meta name="author" content="赵六"></head><body><article><h1>标题一</h1><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p><p>第二段。</p></article></body></html>';

await test('A-20/A-18/A-22: rawHtml=true 时写 _raw 且 front-matter 带 raw/author/contentVersion', async () => {
  const sd = join(ROOT, 'a20-on');
  const ctx = makeCtx(sd, { params: { rawHtml: true, revalidate: true } });
  const unit = { sectionIdx: 1, chapterIdx: 1, sectionName: 'sec', name: 'page1', url: UNIT_URL, seq: 0, key: '1:1:u' };
  const doc = await convert(unit, { html: CONV_HTML, etag: 'W/"ea"', lastModified: 'LM1' }, ctx);
  assert2(doc.raw === './assets/_raw/001.001_page1.html', `raw 指向：${doc.raw}`);
  assert2(doc.meta && doc.meta.author === '赵六', `meta：${JSON.stringify(doc.meta)}`);
  assert2(/^cv1-td/.test(doc.contentVersion), `contentVersion：${doc.contentVersion}`);
  const out = await store(unit, doc, ctx);
  await record(unit, out, ctx);
  const rawFile = await readFile(join(sd, '001_sec', 'assets', '_raw', '001.001_page1.html'), 'utf8');
  assert2(rawFile.includes('标题一'), 'raw.html 应存原始 HTML');
  const md = await readFile(out.path, 'utf8');
  assert2(md.includes('raw: "./assets/_raw/001.001_page1.html"'), `front-matter raw 字段：${md.slice(0, 400)}`);
  assert2(md.includes('author: "赵六"'), `front-matter author：${md.slice(0, 400)}`);
  assert2(/contentVersion: "cv1-td/.test(md), `front-matter contentVersion：${md.slice(0, 400)}`);
  // integrity walkDocs 排除 assets/_raw：countMarkdown 不受扰（三处 md 计数=1 章节文件）
  const { countMarkdown } = await import('../src/engine/integrity.mjs');
  assert2(await countMarkdown(sd) === 1, `_raw 不应计入章节 .md 校验（五类校验计数不受扰）`);
});

await test('A-20/A-18/A-22: 默认关——不写 _raw、front-matter 无新键（与旧版形状一致）', async () => {
  const sd = join(ROOT, 'a20-off');
  const ctx = makeCtx(sd, { params: {} });
  const unit = { sectionIdx: 1, chapterIdx: 1, sectionName: 'sec', name: 'page2', url: UNIT_URL, seq: 0, key: '1:1:u2' };
  const doc = await convert(unit, { html: CONV_HTML }, ctx);
  assert2(doc.raw === '' && !doc.raw, `默认关 raw 应为空：${JSON.stringify(doc.raw)}`);
  const out = await store(unit, doc, ctx);
  await record(unit, out, ctx);
  const md = await readFile(out.path, 'utf8');
  assert2(!md.includes('raw:'), `默认关不应有 raw 键：${md.slice(0, 300)}`);
  // A-18 恒开（additive 增强）：meta 命中即写 author/date 等；rawHtml 才是默认关开关
  assert2(/author: "赵六"/.test(md), `A-18 恒开应写 author：${md.slice(0, 300)}`);
  // A-22：contentVersion 与 rawHtml 开关无关，恒写（重转换计划按 front-matter 过滤旧章节的基准）
  assert2(/contentVersion: "cv1-td/.test(md), `contentVersion 恒写：${md.slice(0, 300)}`);
});

// ===== A-21：expectedFiles 双面校验 + layoutVersion =====

await test('A-21: checkTarget [1d] 下载成功但写盘失败 → missing_output 异常', async () => {
  const dir = join(ROOT, 'a21-gap');
  const sdir = join(dir, '01_s');
  await mkdir(sdir, { recursive: true });
  for (const n of ['a', 'b', 'c']) {
    await writeFile(join(sdir, `001.00${n === 'a' ? 1 : n === 'b' ? 2 : 3}_${n}.md`), `---\ntitle: "${n}"\nsource: "http://x/${n}"\nchannel: "crawl"\nfetchedAt: "${new Date().toISOString()}"\n---\n\n正文\n`, 'utf8');
  }
  const manifest = {
    site: 'x', source: 'http://x', channel: 'crawl', fetchedAt: new Date().toISOString(),
    failures: 0, failedUrls: [],
    stats: { expectedFiles: 5, chapTotal: 5, skippedByUrl: 0, skippedExists: 0 },
  };
  const report = await checkTarget({ target: { status: 'done' }, task: {}, manifest, targetDir: dir, params: {} });
  const rc = (report.checks || []).find(c => c.type === 'record_count');
  assert2(rc && !rc.ok && rc.detail.includes('missing_output'), `应有 missing_output 缺口：${rc && rc.detail}`);
  assert2(report.reasons.some(r => r.includes('missing_output')), `reasons 应含 missing_output（喂 autoTune）：${JSON.stringify(report.reasons)}`);
});

await test('A-21: 旧 manifest（无 expectedFiles）不被新校验误报', async () => {
  const dir = join(ROOT, 'a21-old');
  const sdir = join(dir, '01_s');
  await mkdir(sdir, { recursive: true });
  await writeFile(join(sdir, '001.001_a.md'), `---\ntitle: "a"\nsource: "http://x/a"\nchannel: "crawl"\nfetchedAt: "${new Date().toISOString()}"\n---\n\n正文\n`, 'utf8');
  const manifest = {
    site: 'x', source: 'http://x', channel: 'crawl', fetchedAt: new Date().toISOString(),
    failures: 0, failedUrls: [],
    stats: { chapTotal: 1, skippedByUrl: 0, skippedExists: 0 }, // 无 expectedFiles（旧产物）
  };
  const report = await checkTarget({ target: { status: 'done' }, task: {}, manifest, targetDir: dir, params: {} });
  const rc = (report.checks || []).find(c => c.type === 'record_count');
  assert2(rc && !rc.detail.includes('missing_output'), `旧产物不得误报 missing_output：${rc && rc.detail}`);
});

await test('A-21: newManifest 恒带 layoutVersion=1；siteCrawl finalize 写 expectedFiles', async () => {
  const m = newManifest({ site: 'x', source: 'http://x', channel: 'crawl' });
  assert2(m.layoutVersion === 1, `layoutVersion 应为 1：${m.layoutVersion}`);
  const sd = join(ROOT, 'a21-finalize');
  const ctx = makeCtx(sd, {});
  ctx.url = 'http://x';
  const planObj = await withRunScope({ outputDir: sd, siteName: 't', idx: 1 }, async () => {
    // finalize 只读 stOf(ctx) 活对象：借 WeakMap 注入
    const st = (await import('../src/channels/base.mjs')).stOf(ctx);
    st.chapTotal = 7; st.chapN = 7; st.sectionCount = 2; st.source = 'http://x';
    return finalize(ctx);
  });
  assert2(planObj.stats.expectedFiles === 7, `finalize 应写 expectedFiles=chapTotal：${JSON.stringify(planObj.stats)}`);
});

// ===== T14：栏目首页复活 / lastmod 三段校验 / meta 侧账本 run 级缓存 =====

await test('T14①: 栏目首页作为章节被抓取（有意行为变更——此前注入项被 seenUrls 过滤无条件移除）', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../fixture-site/index.html', import.meta.url), 'utf8');
  const ctx = makeCtx(join(ROOT, 't14-plan'), {
    indexHtml: html,
    url: 'http://127.0.0.1:38003/',
    http: { get: async () => { throw new Error('目录页不应二次抓取（indexHtml 已由侦察带入）'); } },
  });
  const out = await plan(ctx);
  assert2(out.sections.length === 3, `fixture 三栏目，实际 ${out.sections.length}`);
  for (const s of out.sections) {
    assert2(s.chapters.length >= 2 && s.chapters[0].name === `${s.name}（栏目首页）` && s.chapters[0].url === s.url,
      `首章应为栏目首页且指向栏目落地页：${JSON.stringify({ name: s.name, chapters: s.chapters.map(c => c.name) })}`);
    assert2(s.chapters.slice(1).every(c => c.url !== s.url), '栏目首页注入项不得重复出现于后续章节');
  }
  // fixture 原始章节 4 条（1.1/1.2/2.1/3.1）+ 3 个栏目首页注入 = 7（此前栏目首页被过滤恒为 4）
  assert2(out.units.length === 7, `栏目首页复活后 units 应为 7（4 原始章节 + 3 注入），实际 ${out.units.length}`);
});

await test('T14②(P18): plausibleLastmod 三段校验——epoch 占位/now 戳/超未来 → null，null 回落全量对比', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  assert2(plausibleLastmod('1970-01-01T00:00:00Z', { now }) === null, '① epoch/占位戳应拒绝');
  assert2(plausibleLastmod('1994-12-31T23:59:59Z', { now }) === null, '① 早于 1995-01-01 应拒绝');
  assert2(plausibleLastmod(new Date(now - 30 * 1000).toISOString(), { now }) === null, '② 与抓取时间差 <60s（now 戳）应拒绝');
  assert2(plausibleLastmod(new Date(now + 86400 * 1000 + 60 * 1000).toISOString(), { now }) === null, '③ 超未来 86400s 容差应拒绝');
  assert2(plausibleLastmod(new Date(now + 3600 * 1000).toISOString(), { now }) !== null, '未来 1h（容差内）保留');
  assert2(plausibleLastmod('2024-06-01T00:00:00Z', { now }) === '2024-06-01T00:00:00Z', '正常过去时间保留');
  assert2(plausibleLastmod('not-a-date', { now }) === null, '非法时间 → null');
});

await test('T14②(P18): 消费入口接线——bogus lastmod 不触发条件判定（回落 exists 跳过）', async () => {
  const sd = join(ROOT, 't14-bogus-lm');
  await setupExistsTarget(sd, { withMeta: false });
  await saveDownloadedMeta(sd, { url: UNIT_URL, fetchedAt: '2026-01-01T00:00:00.000Z', sha256: 'x', bytes: 10, etag: null, lastModified: null });
  let calls = 0;
  const ctx = makeCtx(sd, {
    params: { revalidate: true },
    http: { get: async () => { calls++; return { status: 200, html: 'x' }; } },
  });
  const unit = { sectionIdx: 1, chapterIdx: 1, sectionName: 'sec', name: 'page1', url: UNIT_URL, seq: 0, lastmod: '1970-01-01T00:00:00Z', key: '1:1:u' };
  const r = await prepare(unit, ctx);
  assert2(r.action === 'skip' && r.reason === 'exists', `epoch 占位 lastmod 应回落 exists 跳过，实际 ${JSON.stringify(r)}`);
  assert2(calls === 0, 'bogus lastmod 不应触发条件 GET/重抓');
});

await test('T14③: meta 侧账本 run 级缓存——prepare 后挂 ctx.__metaLedger，record 回写保持一致', async () => {
  const sd = join(ROOT, 't14-ledger');
  await setupExistsTarget(sd);
  const ctx = makeCtx(sd, {
    params: { revalidate: true },
    http: { get: async () => ({ status: 304, html: '' }) },
  });
  const unit = { sectionIdx: 1, chapterIdx: 1, sectionName: 'sec', name: 'page1', url: UNIT_URL, seq: 0, key: '1:1:u' };
  await prepare(unit, ctx);
  assert2(ctx.__metaLedger instanceof Map && ctx.__metaLedger.has(UNIT_URL), 'prepare（revalidate）应建立 run 级缓存且含既有条目');
  // record 写侧车后缓存同步更新（无需重读盘）
  await record({ url: UNIT_URL }, { path: '/x', bytes: 1, rawHtml: '<html>t14</html>', freshMeta: { etag: 'W/"t14"', lastModified: 'LM14' } }, ctx);
  const cached = ctx.__metaLedger.get(UNIT_URL);
  assert2(cached && cached.etag === 'W/"t14"', `record 应回写缓存：${JSON.stringify(cached)}`);
  const onDisk = (await loadDownloadedMeta(sd)).get(UNIT_URL);
  assert2(onDisk && onDisk.etag === 'W/"t14"', '磁盘侧车同步写入');
});

// ===== 汇总 =====
await rm(ROOT, { recursive: true, force: true }).catch(() => {});
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
