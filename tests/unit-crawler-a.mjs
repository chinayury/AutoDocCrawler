// crawler 层单测（A-08 自愈协停落盘 + A-09 classDepthMap 类型守卫 + A-10 apiClient endpoint 守卫）
//   A-08：runAutonomous 首轮协停（cancelled 立即为真）→ _manifest.json 必须落盘（此前早退不落盘，
//     章节产物在而任务索引/补抓计划缺目标记录）。LLM 经本机 OpenAI 兼容 mock 服务（零外网）。
//   A-09：rules.classDepthMap 传入字符串/数组/普通对象三种形态——前两者回落深度策略不抛错
//     （原实现 `c in classDepthMap` TypeError 穿出 extractToc 使 siteCrawl.plan 整体失败）。
//   A-10：api.endpoint 相对路径 → 显式错误（含站点上下文），不再是裸 "Invalid URL" TypeError。
// 运行：node tests/unit-crawler-a.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reload } from '../src/config/config.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

// ===== A-08：本机 OpenAI 兼容 mock =====
const LLM_PORT = 18941;
const llmServer = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'mock-1', object: 'chat.completion', created: Date.now(), model: 'mock',
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
          product: 'MockDoc', officialDomain: '127.0.0.1', docsUrl: `http://127.0.0.1:${LLM_PORT}/docs`, reason: 'mock 决策',
        }) } }],
      }));
    });
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise(r => llmServer.listen(LLM_PORT, '127.0.0.1', r));

// settings 是模块加载时快照——先设 env 再 reload（与 admin 后台保存配置同机制）
process.env.LLM_BASE_URL = `http://127.0.0.1:${LLM_PORT}/v1`;
process.env.LLM_API_KEY = 'unit-test-key';
process.env.LLM_MODEL = 'mock-model';
reload();

await test('A-08: runAutonomous 首轮协停——manifest 已持久化（coStopped 标记）', async () => {
  const { runAutonomous } = await import('../src/crawler/autonomous.mjs'); // env/reload 之后加载
  const out = await mkdtemp(join(tmpdir(), 'a08-costop-'));
  try {
    const result = await runAutonomous({ keyword: 'mock', outputDir: out, cancelled: () => true });
    assert2(result, '应返回 manifest');
    const raw = await readFile(join(out, '_manifest.json'), 'utf8');
    const m = JSON.parse(raw);
    assert2(m.coStopped === true, `协停 manifest 应含 coStopped 标记：${JSON.stringify(m).slice(0, 200)}`);
    assert2(m.keyword === 'mock', `manifest 应带 keyword 溯源：${JSON.stringify(m).slice(0, 200)}`);
    assert2(m.site || m.source, '合成 manifest 应含 site/source');
  } finally { await rm(out, { recursive: true, force: true }).catch(() => {}); }
});

llmServer.close();

// ===== A-09：tocExtractor classDepthMap 类型守卫 =====
import { extractToc } from '../src/crawler/tocExtractor.mjs';
const TOC_HTML = `<html><body><nav class="toc">
  <a href="/p1">Part 1</a>
  <a href="/c1">1.1 Chapter</a>
  <a href="/c2">1.2 Chapter</a>
</nav></body></html>`;
const base = 'http://example.com/';

await test('A-09: classDepthMap 为字符串 → 回落深度策略不抛错', () => {
  const r = extractToc({ html: TOC_HTML, url: base, rules: { classDepthMap: 'part,chapter' } });
  assert2(Array.isArray(r.sections), '应正常返回 sections');
  assert2(r.strategy !== 'class', `非法形态应回落深度策略，实际 ${r.strategy}`);
});
await test('A-09: classDepthMap 为数组 → 回落深度策略不抛错', () => {
  const r = extractToc({ html: TOC_HTML, url: base, rules: { classDepthMap: ['part', 'chapter'] } });
  assert2(Array.isArray(r.sections), '应正常返回 sections');
  assert2(r.strategy !== 'class', `非法形态应回落深度策略，实际 ${r.strategy}`);
});
await test('A-09: classDepthMap 为普通对象 → 走 class 策略', () => {
  const html = `<html><body><nav class="toc">
    <div class="part"><a href="/p1">Part 1</a>
      <div class="chapter"><a href="/c1">Chapter</a></div>
    </div></nav></body></html>`;
  const r = extractToc({ html, url: base, rules: { classDepthMap: { part: 0, chapter: 1 } } });
  assert2(r.strategy === 'class', `合法对象应走 class 策略，实际 ${r.strategy}`);
  assert2(r.sections.length >= 1, '应产出栏目');
});

// ===== A-10：apiClient endpoint 守卫 =====
import { plan as apiPlan } from '../src/channels/apiClient.mjs';

function makeApiCtx(strategy, api) {
  return {
    decision: { channel: 'api', strategy, api, url: 'http://example.com/docs' },
    params: {}, url: 'http://example.com/docs', cancelled: () => false,
    http: { get: async () => { throw new Error('不应触网'); } },
  };
}
async function expectReject(promise, re, label) {
  try { await promise; } catch (e) {
    assert2(re.test(String(e.message)) && !(e instanceof TypeError), `${label}，实际：${e && e.constructor.name}: ${e.message}`);
    return;
  }
  assert2(false, `${label}：应抛错但正常返回`);
}
await test('A-10: recursive_tree 相对端点 → 显式错误（含站点上下文）', async () => {
  await expectReject(apiPlan(makeApiCtx('recursive_tree', { endpoint: '/api/list' })),
    /api\.endpoint 非法[\s\S]*example\.com/, '应抛含站点上下文的显式错误');
});
await test('A-10: single_call 相对端点 → 显式错误', async () => {
  await expectReject(apiPlan(makeApiCtx('single_call', { endpoint: '/x' })), /api\.endpoint 非法/, '应抛显式错误');
});
await test('A-10: 非法协议端点 → 显式错误；合法绝对端点不触发守卫（直穿到后续逻辑）', async () => {
  await expectReject(apiPlan(makeApiCtx('single_call', { endpoint: 'ftp://example.com/api' })), /仅支持 http\/https/, '非法协议应显式报错');
  // 合法端点：ctx.http.get 返回非 JSON → 走到「响应非 JSON」错误（证明守卫未误伤透传链）
  const ctx = makeApiCtx('single_call', { endpoint: 'http://127.0.0.1:9/api' });
  ctx.http = { get: async () => ({ html: 'not-json', status: 200 }) };
  await expectReject(apiPlan(ctx), /非 JSON/, '合法端点应直穿到 JSON 解析错误');
});

// ===== BP-01/BP-02：llms.txt解析 + .md变体线索 =====
await test('BP-01: parseLlmsTxt解析标题/摘要/分节清单，Optional小节排除', async () => {
 const { parseLlmsTxt } = await import('../src/crawler/recon.mjs');
 const txt = [
 '#示例文档',
 '',
 '>面向 LLM的页面清单',
 '',
 '##指南',
 '- [快速开始](https://docs.example.com/start):五分钟上手',
 '- [安装](https://docs.example.com/install)',
 '',
 '## Optional',
 '- [更新日志](https://docs.example.com/changelog)',
 ].join('\n');
 const r = parseLlmsTxt(txt, 'https://docs.example.com/llms.txt');
 assert2(r.title === '示例文档', 'H1标题');
 assert2(r.summary === '面向 LLM的页面清单', '引用块摘要');
 assert2(r.sections.length ===1 && r.sections[0].name === '指南', 'Optional小节应被排除');
 assert2(r.pages.length ===2, `权威清单2条，实际 ${r.pages.length}`);
 assert2(r.pages[0].desc === '五分钟上手', '条目说明');
 assert2(r.pages[1].url === 'https://docs.example.com/install', '相对链接绝对化');
});

await test('BP-01:坏格式/空输入不抛异常；discoverLlmsTxt失败安全回退 null', async () => {
 const { parseLlmsTxt, discoverLlmsTxt } = await import('../src/crawler/recon.mjs');
 const bad = parseLlmsTxt('###无 H1\n- [坏链接](ht tp://x)\n-普通文本\n', 'https://a.example/');
 assert2(bad.title === '' && bad.pages.length ===0, '坏格式应得到空结构而非抛错');
 assert2(parseLlmsTxt(null).pages.length ===0, 'null输入返回空结构');
 const none = await discoverLlmsTxt('http://127.0.0.1:9/docs', { fetchImpl: async () => ({ ok: false, status:404 }) });
 assert2(none === null, '探测失败应返回 null（调用方回退 sitemap/导航）');
 const thrown = await discoverLlmsTxt('http://127.0.0.1:9/docs', { fetchImpl: async () => { throw new Error('net'); } });
 assert2(thrown === null, '网络异常应静默回退 null');
 assert2(await discoverLlmsTxt('not-a-url', { fetchImpl: async () => null }) === null, '非法起始 URL回退 null');
});

await test('BP-02: parseMarkdownAlternate读取 Link头与 <link rel=alternate>', async () => {
 const { parseMarkdownAlternate } = await import('../src/crawler/recon.mjs');
 const headers = new Map([['link', '</docs/a.md>; rel="alternate"; type="text/markdown", </x.css>; rel="stylesheet"']]);
 const h = { get: (k) => headers.get(String(k).toLowerCase()) || null };
 const fromHeader = parseMarkdownAlternate(h, '', 'https://docs.example.com/a.html');
 assert2(fromHeader.length ===1 && fromHeader[0] === 'https://docs.example.com/docs/a.md', 'Link头解析');
 const html = '<link rel="alternate" type="text/markdown" href="a.md">';
 const fromHtml = parseMarkdownAlternate(null, html, 'https://docs.example.com/dir/page.html');
 assert2(fromHtml.length ===1 && fromHtml[0] === 'https://docs.example.com/dir/a.md', 'HTML alternate解析');
 assert2(parseMarkdownAlternate(null, '<p>x</p>', 'https://a/').length ===0, '无变体返回空数组');
});

// ===== T13：assets 图片链（变体归并 / srcset 最大图 / magic-bytes 守卫 / data: URI 本地化）=====
// 零外网：图片下载经 fetchImpl 注入桩（SSRF 闸对 127.0.0.1 环回放行，真实网络零请求）。
import { convertPage } from '../src/crawler/converter.mjs';
import { downloadImage, imageBaseKey, imagePixelScore, parseSrcset, MAX_DATA_URI_BYTES } from '../src/crawler/assets.mjs';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

await test('T13①②: imageBaseKey/imagePixelScore/parseSrcset 纯函数', () => {
  assert2(imageBaseKey('http://h/p/photo-150x150.jpg?v=2') === 'h/p/photo.jpg', '剥 -WxH.ext + 去 query');
  assert2(imageBaseKey('http://h/p/photo-scaled.jpg') === 'h/p/photo.jpg', '剥 -scaled');
  assert2(imageBaseKey('http://h/p/photo.jpg') === 'h/p/photo.jpg', '原图 base key 不变');
  assert2(imagePixelScore('http://h/p/photo-150x150.jpg') === 150 * 150, '像素评分 W×H');
  assert2(imagePixelScore('http://h/p/photo.jpg') === Number.MAX_SAFE_INTEGER, '无尺寸视为原图（原图优先）');
  assert2(JSON.stringify(parseSrcset('a.jpg 300w, b.jpg 2x, c.jpg')) === JSON.stringify([{ url: 'a.jpg', w: 300 }, { url: 'b.jpg', w: 2000 }, { url: 'c.jpg', w: 1 }]), 'srcset 解析（宽度/密度/无描述符）');
  assert2(parseSrcset('').length === 0, '空 srcset 安全');
});

await test('T13③: 变体归组——同 base key 组内只下载一张，两 img 改写同一产物', async () => {
  const out = await mkdtemp(join(tmpdir(), 't13-group-'));
  try {
    const calls = [];
    const html = `<html><body><div id="c"><p>${'正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。'.repeat(2)}</p>
      <img src="http://127.0.0.1:9/p/photo-150x150.jpg">
      <img src="http://127.0.0.1:9/p/photo.jpg" srcset="http://127.0.0.1:9/p/photo-300x300.jpg 300w, http://127.0.0.1:9/p/photo.jpg 1024w">
    </div></body></html>`;
    const r = await convertPage({ html, url: 'http://127.0.0.1:9/page', rules: { content: '#c' }, assetsAbsDir: out, fetchImpl: async (u) => { calls.push(u); return { buffer: PNG_BYTES, status: 200 }; } });
    assert2(calls.length === 1, `同 base key 组应只下载一张，实际下载：${JSON.stringify(calls)}`);
    assert2(calls[0] === 'http://127.0.0.1:9/p/photo.jpg', '组内应取无尺寸信息的原图（MAX_SAFE_INTEGER 优先）');
    assert2(r.images.length === 1, `images 应记 1 张：${JSON.stringify(r.images)}`);
    const mdImgs = r.markdown.match(/!\[[^\]]*\]\(([^)]+)\)/g) || [];
    assert2(mdImgs.length === 2, `两个 img 都应改写：${JSON.stringify(mdImgs)}`);
    const urls = new Set(mdImgs.map(s => s.match(/\(([^)]+)\)/)[1]));
    assert2(urls.size === 1, `-150x150 变体与原图应指向同一产物：${JSON.stringify([...urls])}`);
    assert2([...urls][0].startsWith('./assets/'), '产物为本地相对路径');
  } finally { await rm(out, { recursive: true, force: true }).catch(() => {}); }
});

await test('T13④: 非图片 content-type 拒绝写盘；magic-bytes 嗅探兜底拦 JSON 错误体', async () => {
  const out = await mkdtemp(join(tmpdir(), 't13-guard-'));
  try {
    const json = Buffer.from('{"error":"forbidden"}');
    const r1 = await downloadImage('http://127.0.0.1:9/x/a.png', { assetsAbsDir: out, fetchImpl: async () => ({ buffer: json, status: 200, contentType: 'application/json' }) });
    assert2(r1 === null, 'content-type=application/json 应拒绝（F-07 守卫）');
    const r2 = await downloadImage('http://127.0.0.1:9/x/b.png', { assetsAbsDir: out, fetchImpl: async () => ({ buffer: json, status: 200 }) });
    assert2(r2 === null, '无 content-type（引擎路径形态）时 magic-bytes 嗅探应拒绝 JSON 体');
    const r3 = await downloadImage('http://127.0.0.1:9/x/c.png', { assetsAbsDir: out, fetchImpl: async () => ({ buffer: PNG_BYTES, status: 200 }) });
    assert2(r3 && r3.startsWith('./assets/'), `合法 PNG 应落盘：${r3}`);
  } finally { await rm(out, { recursive: true, force: true }).catch(() => {}); }
});

await test('T13⑤: data: URI 本地化——落盘改写、2MB 上限、非 image/* 拒绝', async () => {
  const out = await mkdtemp(join(tmpdir(), 't13-data-'));
  try {
    const dataUri = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    const html = `<html><body><div id="c"><p>${'正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。'.repeat(2)}</p><img src="${dataUri}"></div></body></html>`;
    const r = await convertPage({ html, url: 'http://127.0.0.1:9/page', rules: { content: '#c' }, assetsAbsDir: out });
    assert2(r.images.length === 1, `data: URI 应本地化：${JSON.stringify(r.images)}`);
    assert2(r.markdown.includes('](./assets/'), 'markdown 应改写为本地相对路径');
    const written = await readFile(join(out, r.images[0].replace('./assets/', '')));
    assert2(written.subarray(0, 4).toString('latin1') === '\x89PNG', '落盘内容应为解码后的 PNG 字节');
    const big = `data:image/png;base64,${Buffer.alloc(MAX_DATA_URI_BYTES + 1).toString('base64')}`;
    assert2(await downloadImage(big, { assetsAbsDir: out }) === null, '解码后超 2MB 应拒绝');
    assert2(await downloadImage('data:text/html;base64,PGh0bWw+PC9odG1sPg==', { assetsAbsDir: out }) === null, '非 data:image/* 前缀应拒绝');
  } finally { await rm(out, { recursive: true, force: true }).catch(() => {}); }
});

// =====汇总 =====
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
