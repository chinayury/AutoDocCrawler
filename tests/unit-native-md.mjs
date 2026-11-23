// P50：站点原生 Markdown 内容协商 additive 单测（默认关零漂移 / 命中直采 / 回退 / 指纹与台账）
// 运行：node tests/unit-native-md.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { download, convert, store, finalize } from '../src/channels/siteCrawl.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

const ROOT = await mkdtemp(join(tmpdir(), 'p50-native-md-'));
const UNIT_URL = 'http://example.com/docs/page1';
const UNIT = { sectionIdx: 1, chapterIdx: 1, sectionName: 'sec', name: 'page1', url: UNIT_URL, seq: 0, key: '1:1:u' };
// WP.org 实测形态：元数据头 + '---' 分隔 + 语义化正文
const MD_BODY = 'Title: 测试页\nAuthor: 某人\nPublished: March 8, 2021\n\n---\n\n# 测试页\n\n正文段落。\n\n| a | b |\n|---|---|\n| 1 | 2 |\n';
const HTML_BODY = '<html><body><article><h1>测试页</h1><p>正文段落。</p></article></body></html>';

function makeCtx(sd, overrides = {}) {
  return {
    sd,
    siteName: '测试站',
    decision: {}, // stOf 的 WeakMap 键
    params: {},
    needsBrowser: false,
    fetchedAt: '2026-11-23T00:00:00.000Z',
    sdirOf: (sectionIdx, sectionName) => join(sd, `${String(sectionIdx).padStart(3, '0')}_${sectionName}`),
    assetsDirOf: (sdir) => join(sdir, 'assets'),
    ...overrides,
  };
}

await test('P50-1 默认关：请求不带 Accept 扩展位，走 HTML 管线（零漂移）', async () => {
  const sd = join(ROOT, 'p50-off');
  const calls = [];
  const ctx = makeCtx(sd, {
    http: { get: async (url, opts) => { calls.push(opts); return { status: 200, contentType: 'text/html; charset=utf-8', html: HTML_BODY }; } },
  });
  const dl = await download(UNIT, ctx);
  assert2(calls.length === 1 && calls[0] === undefined, `默认关时不应传任何 opts，实际 ${JSON.stringify(calls[0])}`);
  assert2(!dl.nativeMd && dl.html === HTML_BODY, '默认关应走 HTML 形状');
});

await test('P50-2 任务参数开启：请求带 Accept 协商，命中直采（convert 旁路 + nmd1 指纹 + 元数据转写）', async () => {
  const sd = join(ROOT, 'p50-hit');
  const calls = [];
  const ctx = makeCtx(sd, {
    params: { nativeMarkdown: true },
    http: { get: async (url, opts) => { calls.push(opts); return { status: 200, contentType: 'text/markdown; charset=utf-8', html: MD_BODY, etag: 'W/"m1"', lastModified: 'Thu, 02 Jan 2025 00:00:00 GMT' }; } },
  });
  const dl = await download(UNIT, ctx);
  assert2(calls[0] && calls[0].accept === 'text/markdown, text/html;q=0.9, */*;q=0.8', `协商开启应传 Accept 头：${JSON.stringify(calls[0])}`);
  assert2(dl.nativeMd === true && dl.html === '' && dl.mdBody === MD_BODY, '命中应返回原生 MD 形状');
  const doc = await convert(UNIT, dl, ctx);
  assert2(doc.title === '测试页', `元数据头 Title 应转写 title，实际 ${JSON.stringify(doc.title)}`);
  assert2(doc.meta && doc.meta.author === '某人' && doc.meta.date === 'March 8, 2021', `Author/Published 应转写 meta：${JSON.stringify(doc.meta)}`);
  assert2(doc.markdown.startsWith('# 测试页') && !doc.markdown.includes('Title:'), '元数据头应剥离，正文保留');
  assert2(typeof doc.contentVersion === 'string' && doc.contentVersion.startsWith('nmd1-'), `指纹应为 nmd1 前缀：${doc.contentVersion}`);
  assert2(doc.rawHtml === MD_BODY, 'rawHtml 应为 MD 本体（条件 GET 账本指向 MD 资源）');
  assert2(doc.images.length === 0 && doc.raw === '', '原生 MD 无图片/无 raw 存证');
  const out = await store(UNIT, doc, ctx);
  const md = await readFile(out.path, 'utf8');
  const tokens = ['title: "page1"', 'author: "某人"', 'date: "March 8, 2021"', 'contentVersion: "nmd1-'];
  const missing = tokens.filter(t => !md.includes(t));
  assert2(missing.length === 0, `front-matter 缺失 ${JSON.stringify(missing)}`);
  assert2(md.includes('# 测试页') && !md.includes('Published:'), '正文应为剥离元数据头后的 MD');
  const m = await finalize(ctx);
  assert2(m.stats.nativeMdHits === 1, `finalize 应记 nativeMdHits=1：${JSON.stringify(m.stats)}`);
});

await test('P50-3 坏协商实现回退：声称 MD 但无结构特征 → 重取 HTML', async () => {
  const sd = join(ROOT, 'p50-badmd');
  const calls = [];
  const ctx = makeCtx(sd, {
    params: { nativeMarkdown: true },
    http: { get: async (url, opts) => { calls.push(opts); return calls.length === 1
      ? { status: 200, contentType: 'text/markdown; charset=utf-8', html: 'x' }
      : { status: 200, contentType: 'text/html; charset=utf-8', html: HTML_BODY }; } },
  });
  const dl = await download(UNIT, ctx);
  assert2(calls.length === 2, `坏 MD 应回退重取一次，实际 ${calls.length} 次`);
  assert2(!dl.nativeMd && dl.html === HTML_BODY, '回退后应走 HTML 形状');
});

await test('P50-4 协商请求失败回退：5xx → 同 URL 普通 HTML 重取成功', async () => {
  const sd = join(ROOT, 'p50-5xx');
  const calls = [];
  const ctx = makeCtx(sd, {
    params: { nativeMarkdown: true },
    http: { get: async (url, opts) => { calls.push(opts); if (calls.length === 1) { const e = new Error('HTTP 503'); e.status = 503; throw e; } return { status: 200, contentType: 'text/html', html: HTML_BODY }; } },
  });
  const dl = await download(UNIT, ctx);
  assert2(calls.length === 2 && !calls[1]?.accept, `回退请求不应带协商头：${JSON.stringify(calls[1])}`);
  assert2(dl.html === HTML_BODY, '回退后应拿到 HTML');
});

await test('P50-5 403 语义冻结：协商开启下 403 仍按空正文口径（无回退）', async () => {
  const sd = join(ROOT, 'p50-403');
  const calls = [];
  const ctx = makeCtx(sd, {
    params: { nativeMarkdown: true },
    http: { get: async (url, opts) => { calls.push(opts); const e = new Error('HTTP 403'); e.status = 403; throw e; } },
  });
  const dl = await download(UNIT, ctx);
  assert2(calls.length === 1 && dl.status === 403 && dl.html === '', '403 应保持既有空正文口径且不回退');
});

await test('P50-6 revalidate 交互：条件 GET 带协商且 200 新体透传 nativeMd 标记', async () => {
  const sd = join(ROOT, 'p50-reval');
  const sdir = join(sd, '001_sec');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { chapterFileName, saveDownloadedMeta } = await import('../src/channels/base.mjs');
  await mkdir(sdir, { recursive: true });
  await writeFile(join(sdir, chapterFileName(1, 1, 'page1')), '---\ntitle: "page1"\n---\n\n旧正文\n', 'utf8');
  await saveDownloadedMeta(sd, { url: UNIT_URL, fetchedAt: 't', sha256: 'x', bytes: 10, etag: 'W/"m0"', lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT' });
  const calls = [];
  const ctx = makeCtx(sd, {
    params: { revalidate: true, nativeMarkdown: true },
    http: { get: async (url, opts) => { calls.push(opts); return { status: 200, contentType: 'text/markdown; charset=utf-8', html: MD_BODY, etag: 'W/"m1"', lastModified: 'Thu, 02 Jan 2025 00:00:00 GMT' }; } },
  });
  const { prepare } = await import('../src/channels/siteCrawl.mjs');
  const r = await prepare(UNIT, ctx);
  assert2(r.action === 'run' && calls[0]?.accept, `条件 GET 应带协商头且判已变更：${JSON.stringify({ r, calls })}`);
  const dl = await download(UNIT, ctx);
  assert2(dl.nativeMd === true && dl.mdBody === MD_BODY, 'download 应复用缓存新体并透传 nativeMd 标记');
});

const total = passed + failures.length;
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) {
  console.error(failures.map(f => ' - ' + f).join('\n'));
  process.exit(1);
}
