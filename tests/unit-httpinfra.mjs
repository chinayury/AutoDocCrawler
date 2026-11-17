// httpInfra 单测（零外网，仅 127.0.0.1 本地夹具；不触 DB、不写 data/）：
//   ① stripUrlCredentials   —— URL 内嵌 user:pass@ 剥离（Node fetch 对带凭据 URL 直接抛错，见集成段）
//   ② detectCharset         —— HTTP 头 → meta → utf-8 严格 → gb18030 → 兜底 的编码探测优先级
//   ③ readCapped            —— 响应体流式读取 + 超限截断（故障/恶意大响应不打满内存）
//   ④ decodeHtmlResponse    —— 读取上限 + 编码探测二合一入口
//   ⑤ 集成                  —— 本地 HTTP 夹具经 fetchHtml/timedFetch 验证 GBK 页解码、凭据 URL 可用性、
//                              重定向跳凭据剥离；extractToc 产物侧凭据剥离
//   ⑥ A-17①/A-26①/A-02     —— fetchHtml 补透 etag/last-modified；timedFetch 外部 signal 监听器用毕即摘
//                              （getEventListeners 探针：请求完成不残留）；fetchHtmlRendered 以 playwright
//                              桩（setPlaywrightOverride）验证 route 装配/unroute 调用序（A-02 遮蔽修复）
// 运行：node tests/unit-httpinfra.mjs；任一断言失败即以非零码退出。
import { createServer } from 'node:http';
import { getEventListeners } from 'node:events';
import {
  stripUrlCredentials, detectCharset, readCapped, decodeHtmlResponse,
  fetchHtml, timedFetch, fetchHtmlRendered, looksChallenge,
  setAccountResolver, setPlaywrightOverride, clearPlaywrightOverride,
} from '../src/crawler/httpInfra.mjs';
import { extractToc } from '../src/crawler/tocExtractor.mjs';

let passed = 0;
const failures = [];
function assert(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

// GBK 字节夹具（GB2312 经典码位）：中=D6D0 文=CEC4 测=B2E2 试=CAD4。
// 夹具自校验：gb18030 解码必须还原「中文测试」——码位写错会在此暴露，不会假通过。
const GBK_BYTES = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]);
assert(new TextDecoder('gb18030').decode(GBK_BYTES) === '中文测试', 'GBK 字节夹具自校验');
const GBK_PAGE = Buffer.concat([
  Buffer.from('<html><body>', 'latin1'), GBK_BYTES, Buffer.from('</body></html>', 'latin1'),
]);
const GBK_PAGE_META = Buffer.concat([
  Buffer.from('<html><head><meta charset="gb2312"></head><body>', 'latin1'),
  GBK_BYTES, Buffer.from('</body></html>', 'latin1'),
]);
const UTF8_PAGE = Buffer.from('<html><body>你好</body></html>', 'utf8');

// ===== ① stripUrlCredentials =====
await test('strip: 剥离 user:pass@', () => {
  assert(stripUrlCredentials('https://user:pass@example.com/a?b=1') === 'https://example.com/a?b=1', 'user:pass 未剥净');
});
await test('strip: 仅 token@ 也剥', () => {
  assert(stripUrlCredentials('https://token@example.com/') === 'https://example.com/', 'token@ 未剥净');
});
await test('strip: 无凭据 URL 原样返回（同一字符串）', () => {
  const u = 'https://example.com/a';
  assert(stripUrlCredentials(u) === u, '无凭据 URL 被改写');
});
await test('strip: 非法 URL 原样返回', () => {
  assert(stripUrlCredentials('not a url') === 'not a url', '非法 URL 被改写');
});
await test('strip: IPv6 字面量与端口保留', () => {
  assert(stripUrlCredentials('http://[::1]:8080/x') === 'http://[::1]:8080/x', 'IPv6 URL 被改写');
});

// ===== ② detectCharset =====
await test('charset: HTTP 头优先于 meta', () => {
  // 头声明 utf-8、meta 声明 gb2312 → 取头（页面作者以头为准）
  assert(detectCharset(GBK_PAGE_META, 'text/html; charset=utf-8') === 'utf-8', '头未优先于 meta');
});
await test('charset: meta 生效（头无 charset）', () => {
  assert(detectCharset(GBK_PAGE_META, 'text/html') === 'gb2312', 'meta 未生效');
});
await test('charset: latin-1 历史默认值被跳过，落到严格 utf-8', () => {
  assert(detectCharset(UTF8_PAGE, 'text/html; charset=iso-8859-1') === 'utf-8', 'latin-1 未被跳过');
});
await test('charset: 未知标签被跳过', () => {
  assert(detectCharset(UTF8_PAGE, 'text/html; charset=x-unknown-xyz') === 'utf-8', '未知标签未被跳过');
});
await test('charset: 无声明 GBK 字节 → gb18030 统计兜底', () => {
  assert(detectCharset(GBK_PAGE, 'text/html') === 'gb18030', 'GBK 无声明未落 gb18030');
});
await test('charset: 无声明 UTF-8 → utf-8', () => {
  assert(detectCharset(UTF8_PAGE, 'text/html') === 'utf-8', 'UTF-8 未识别');
});

// ===== ③ readCapped =====
await test('readCapped: 小响应体完整读取', async () => {
  const { buffer, truncated } = await readCapped(new Response(Buffer.alloc(1024)));
  assert(!truncated && buffer.byteLength === 1024, '小响应被截断或长度不符');
});
await test('readCapped: 超限截断且长度恰为上限', async () => {
  const limit = 1024 * 1024;
  const { buffer, truncated } = await readCapped(new Response(Buffer.alloc(3 * limit)), limit);
  assert(truncated && buffer.byteLength === limit, `截断标志/长度不符（truncated=${truncated}, len=${buffer.byteLength}）`);
});
await test('readCapped: 无 body（HEAD/204）返回空缓冲不抛错', async () => {
  const { buffer, truncated } = await readCapped(new Response(null));
  assert(!truncated && buffer.byteLength === 0, '空 body 处理异常');
});

// ===== ④ decodeHtmlResponse =====
await test('decode: 头声明 gb2312 → 中文正确还原', async () => {
  const r = new Response(GBK_PAGE, { headers: { 'content-type': 'text/html; charset=gb2312' } });
  const { html, encoding } = await decodeHtmlResponse(r);
  assert(encoding === 'gb2312' && html.includes('中文测试'), `解码结果异常（encoding=${encoding}）`);
});
await test('decode: 仅 meta 声明 gb2312 → 中文正确还原', async () => {
  const r = new Response(GBK_PAGE_META, { headers: { 'content-type': 'text/html' } });
  const { html, encoding } = await decodeHtmlResponse(r);
  assert(encoding === 'gb2312' && html.includes('中文测试'), `meta 路径解码异常（encoding=${encoding}）`);
});
await test('decode: 无声明 GBK → gb18030 兜底还原', async () => {
  const r = new Response(GBK_PAGE, { headers: { 'content-type': 'text/html' } });
  const { html, encoding } = await decodeHtmlResponse(r);
  assert(encoding === 'gb18030' && html.includes('中文测试'), `兜底路径解码异常（encoding=${encoding}）`);
});
await test('decode: UTF-8 页恒等', async () => {
  const r = new Response(UTF8_PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  const { html } = await decodeHtmlResponse(r);
  assert(html.includes('你好'), 'UTF-8 页内容异常');
});

// ===== ⑤ 集成：本地 HTTP 夹具 =====
// 38000+ 段：避开 Windows netsh 保留段（原 18923 落在排除段内，bind 127.0.0.1 报 EACCES）
const PORT = 38001;
const authSeen = new Map(); // path -> authorization header（缺失即未发凭据）
const cookieSeen = new Map(); // path -> cookie header（T12① 凭据恢复闸观测面）
const server = createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/redir-cred') {
    // Location 带凭据： timedFetch 逐跳剥离后，/final 不应收到 Authorization
    res.writeHead(302, { Location: `http://user:pass@127.0.0.1:${PORT}/final` });
    res.end();
    return;
  }
  // T12① 夹具：跨 origin 跳转链（127.0.0.1 → localhost → 相对路径同域）——127.0.0.1 与 localhost
  // 是两个 origin，同机即可复现「A 302 跨域 B、B 内部再 302 同域」泄漏链。
  if (u.pathname === '/leak1') {
    cookieSeen.set('/leak1', req.headers.cookie || '');
    authSeen.set('/leak1', req.headers.authorization || '');
    res.writeHead(302, { Location: `http://localhost:${PORT}/leak2` });
    res.end();
    return;
  }
  if (u.pathname === '/leak2') {
    cookieSeen.set('/leak2', req.headers.cookie || '');
    authSeen.set('/leak2', req.headers.authorization || '');
    res.writeHead(302, { Location: '/leak3' }); // B 内部同域跳转
    res.end();
    return;
  }
  if (u.pathname === '/leak3') {
    cookieSeen.set('/leak3', req.headers.cookie || '');
    authSeen.set('/leak3', req.headers.authorization || '');
    res.writeHead(200); res.end('leak chain end');
    return;
  }
  // T12② 夹具：200 反爬挑战页（Cloudflare challenge 特征）与 Link 头声明 markdown 变体页
  if (u.pathname === '/challenge-page') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body><iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/x"></iframe></body></html>');
    return;
  }
  if (u.pathname === '/link-page') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Link: '</docs/a.md>; rel="alternate"; type="text/markdown"' });
    res.end(UTF8_PAGE);
    return;
  }
  authSeen.set(u.pathname, req.headers.authorization || '');
  if (u.pathname === '/final') { res.writeHead(200); res.end('final ok'); return; }
  if (u.pathname === '/gbk-header') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=gb2312' });
    res.end(GBK_PAGE);
    return;
  }
  if (u.pathname === '/gbk-meta') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(GBK_PAGE_META);
    return;
  }
  if (u.pathname === '/etag-page') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ETag: 'W/"abc123"', 'Last-Modified': 'Wed, 01 Jan 2025 00:00:00 GMT' });
    res.end(UTF8_PAGE);
    return;
  }
  res.writeHead(404); res.end('not found');
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

await test('集成: fetchHtml 解头声明 GBK 页', async () => {
  const p = await fetchHtml(`http://127.0.0.1:${PORT}/gbk-header`);
  assert(p.status === 200 && p.encoding === 'gb2312' && p.html.includes('中文测试'), `头声明路径异常（encoding=${p.encoding}）`);
});
await test('集成: fetchHtml 解仅 meta 声明 GBK 页', async () => {
  const p = await fetchHtml(`http://127.0.0.1:${PORT}/gbk-meta`);
  assert(p.status === 200 && p.encoding === 'gb2312' && p.html.includes('中文测试'), `meta 路径异常（encoding=${p.encoding}）`);
});
await test('集成: 带凭据 URL 经 fetchHtml 可用（剥离后 fetch 不再被 Node 拒绝）', async () => {
  // 未剥离时 Node fetch 直接抛 "Request cannot be constructed from a URL that includes credentials"
  const p = await fetchHtml(`http://user:pass@127.0.0.1:${PORT}/gbk-header`);
  assert(p.status === 200 && p.html.includes('中文测试'), '带凭据 URL 抓取失败');
  assert(authSeen.get('/gbk-header') === '', '服务端收到了 Authorization 头（凭据外泄）');
});
await test('集成: 重定向跳 Location 凭据被剥离', async () => {
  const r = await timedFetch(`http://127.0.0.1:${PORT}/redir-cred`, { method: 'GET' });
  assert(r.status === 200, `重定向后状态异常（${r.status}）`);
  const { buffer } = await readCapped(r);
  assert(buffer.toString('utf8') === 'final ok', '重定向终页内容异常');
  assert(authSeen.get('/final') === '', '重定向终页收到了 Authorization 头（凭据外泄）');
});
await test('集成: extractToc 产物侧剥离目录链接凭据', () => {
  const toc = extractToc({
    html: '<html><body><a href="https://user:pass@docs.example.com/guide">指南</a></body></html>',
    url: 'https://docs.example.com/',
  });
  const url = toc.sections[0]?.chapters[0]?.url || toc.sections[0]?.url || '';
  assert(url === 'https://docs.example.com/guide', `目录链接凭据未剥净（${url}）`);
});

// ===== ⑥ A-17① / A-26① / A-02 =====

await test('A-17①: fetchHtml 补透 etag/last-modified（缺头为空串）', async () => {
  const withEtag = await fetchHtml(`http://127.0.0.1:${PORT}/etag-page`);
  assert(withEtag.etag === 'W/"abc123"' && withEtag.lastModified === 'Wed, 01 Jan 2025 00:00:00 GMT',
    `条件校验凭据未透出（etag=${withEtag.etag}, lastModified=${withEtag.lastModified}）`);
  const noEtag = await fetchHtml(`http://127.0.0.1:${PORT}/gbk-header`);
  assert(noEtag.etag === '' && noEtag.lastModified === '', '缺头应为空串而非 undefined/null');
});

await test('A-26①: timedFetch 外部 signal 的 abort 监听器用毕即摘（20 次请求零残留）', async () => {
  const ctrl = new AbortController();
  for (let i = 0; i < 20; i++) {
    const r = await timedFetch(`http://127.0.0.1:${PORT}/gbk-header`, { method: 'GET', signal: ctrl.signal });
    assert(r.status === 200, `请求 ${i} 状态异常`);
  }
  const n = getEventListeners(ctrl.signal, 'abort').length;
  assert(n === 0, `abort 监听器残留 ${n} 个（应随请求完成在 finally 移除，不随请求数线性累积）`);
});

// ===== ⑦ T12（security/high 修复 + P02 + headers 透出）=====

await test('T12①: 重定向跨域剥离后不再恢复凭据（A 302 跨域 B → B 内部再 302 同域，泄漏链封死）', async () => {
  const r = await timedFetch(`http://127.0.0.1:${PORT}/leak1`, {
    method: 'GET',
    headers: { Cookie: 'sid=secret', Authorization: 'Bearer x' },
  });
  assert(r.status === 200, `跳转链应到达终页，实际 ${r.status}`);
  assert((cookieSeen.get('/leak1') || '').includes('sid=secret'), '首跳应携带原始凭据（回归保护）');
  assert(!cookieSeen.get('/leak2'), `跨域第二跳（127.0.0.1→localhost）应剥离凭据，实际 ${JSON.stringify(cookieSeen.get('/leak2'))}`);
  assert(!cookieSeen.get('/leak3'), '第三跳（B 内部同域）不得从 baseHeaders 恢复凭据——修复前会恢复');
  assert(!authSeen.get('/leak3'), 'Authorization 同样不恢复');
});

await test('T12②: looksChallenge 特征表 + fetchHtml challenged 标记（200 不再是唯一真相）', async () => {
  assert(looksChallenge('<iframe src="https://challenges.cloudflare.com/turnstile/v0/x"></iframe>') === true, 'Cloudflare 特征');
  assert(looksChallenge('<script src="https://aws-waf.example/awswaf/challenge.js"></script>') === true, 'AWS WAF 特征');
  assert(looksChallenge('<script src="/_Incapsula_Resource?SWEGTG"></script>') === true, 'Incapsula 特征');
  assert(looksChallenge('<html><body>正常页面</body></html>') === false, '正常页面不误报');
  assert(looksChallenge('') === false, '空串不误报');
  const p = await fetchHtml(`http://127.0.0.1:${PORT}/challenge-page`);
  assert(p.status === 200 && p.challenged === true, `200 挑战页应标记 challenged=true：${JSON.stringify({ status: p.status, challenged: p.challenged })}`);
  const ok = await fetchHtml(`http://127.0.0.1:${PORT}/gbk-header`);
  assert(ok.challenged === false, '正常页 challenged=false');
});

await test('T12③: fetchHtml 透出 headers（Link 头可被 recon 消费，修复 pageHeaders 恒 null）', async () => {
  const p = await fetchHtml(`http://127.0.0.1:${PORT}/link-page`);
  assert(p.headers && typeof p.headers.get === 'function', '返回对象应带 headers.get');
  const link = p.headers.get('link');
  assert(link === '</docs/a.md>; rel="alternate"; type="text/markdown"', `Link 头应透出（大小写不敏感）：${JSON.stringify(link)}`);
  const { parseMarkdownAlternate } = await import('../src/crawler/recon.mjs');
  const alts = parseMarkdownAlternate(p.headers, '', 'http://127.0.0.1:9/a.html');
  assert(alts.length === 1 && alts[0] === 'http://127.0.0.1:9/docs/a.md', `recon BP-02 直取优化可消费 Link 头：${JSON.stringify(alts)}`);
  const p2 = await fetchHtml(`http://127.0.0.1:${PORT}/etag-page`);
  assert(p2.headers.get('etag') === 'W/"abc123"', 'headers.get 同样可取 etag');
});

// —— A-02：playwright 桩验证 fetchHtmlRendered 的 route/unroute 调用序 ——
// playwright-core 已安装但本机 Chromium 二进制缺失（chromium-1243 不在 ms-playwright），真实渲染
// launch 必失败回落静态、无法观测 route/unroute；按验收预案以注入桩验证调用序（见 crossNotes）。
setAccountResolver(() => null); // 防桩路径动态触库（单测不触 DB）
function makeFakePage({ failRoute = false, failGoto = false } = {}) {
  const calls = [];
  const page = {
    calls,
    route: async (pattern) => { calls.push(['route', pattern]); if (failRoute) throw new Error('route 装配失败'); },
    unroute: async (pattern) => { calls.push(['unroute', pattern]); },
    goto: async (u) => { calls.push(['goto', u]); if (failGoto) throw new Error('goto boom'); return { status: () => 200 }; },
    waitForSelector: async () => null,
    waitForTimeout: async () => {},
    content: async () => '<html><body>ok</body></html>',
    url: () => 'http://127.0.0.1:9/x',
  };
  return page;
}
function installFakePw(pageFactory) {
  setPlaywrightOverride({
    chromium: { launch: async () => ({
      newContext: async () => ({
        addCookies: async () => {}, cookies: async () => [], newPage: pageFactory, close: async () => {},
      }),
      isConnected: () => false, // 池化路径即收殓，测试间互不污染
    }) },
  });
}
await test('A-02: fetchHtmlRendered 正常路径 route 先装配、finally 对真实 page unroute', async () => {
  const page = makeFakePage();
  installFakePw(async () => page);
  const r = await fetchHtmlRendered('http://127.0.0.1:9/a', { waitMs: 0 });
  assert(r && r.status === 200 && r.html.includes('ok'), `渲染结果异常：${JSON.stringify(r)}`);
  const kinds = page.calls.map(c => c[0]);
  assert(kinds[0] === 'route', `route 应最先装配，实际序：${kinds.join(',')}`);
  assert(kinds.includes('unroute'), `finally 应调用 unroute（A-02 遮蔽修复前恒对 null 调用被吞）：${kinds.join(',')}`);
  assert(page.calls.find(c => c[0] === 'unroute')[1] === '**/*', 'unroute 应针对 **/* 模式');
  const iRoute = kinds.indexOf('route'), iGoto = kinds.indexOf('goto'), iUnroute = kinds.indexOf('unroute');
  assert(iRoute < iGoto && iGoto < iUnroute, `调用序应为 route→goto→unroute，实际：${kinds.join(',')}`);
});
await test('A-02: goto 抛错时 finally 仍对真实 page unroute（不泄漏拦截器）', async () => {
  const page = makeFakePage({ failGoto: true });
  installFakePw(async () => page);
  const r = await fetchHtmlRendered('http://127.0.0.1:9/b', { waitMs: 0 });
  assert(r === null, 'goto 失败应返回 null（F-24 契约）');
  const kinds = page.calls.map(c => c[0]);
  assert(kinds.filter(k => k === 'unroute').length === 1, `异常路径也应恰好 unroute 一次，实际：${kinds.join(',')}`);
});
await test('A-02: route 装配失败时不得调用 unroute（routeGuardBound 未置位）', async () => {
  const page = makeFakePage({ failRoute: true });
  installFakePw(async () => page);
  const r = await fetchHtmlRendered('http://127.0.0.1:9/c', { waitMs: 0 });
  assert(r && r.status === 200, '装配失败应继续渲染（仅闸位降级）');
  assert(!page.calls.some(c => c[0] === 'unroute'), '未装配成功不得 unroute');
});
clearPlaywrightOverride();
setAccountResolver(null); // 还原注入面

server.close();

console.log(`\n${passed} 通过 / ${failures.length} 失败`);
if (failures.length) {
  console.log('失败明细：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
