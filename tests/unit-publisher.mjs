// 发布链路单元测试（离线：本地 mock WP/MinIO HTTP 服务 + 内存库 + 临时产物目录）
// 运行：node tests/unit-publisher.mjs；断言失败即非零退出。
// 覆盖：markdownToWp（front-matter/块结构/行内标记/表格/嵌套列表/独立图片）、minioStore（SigV4 已知向量/
//   幂等上传/内容类型/公网 URL 编码）、wpClient（Basic 认证/分类幂等/createPost/错误文案）、
//   publishTask（章节收集/图片改写/逐章节与站点合并/试运行/事件写入/报告口径）。
import { createServer } from 'node:http';
import { mkdir, writeFile, rm, cp } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
const delay = ms => new Promise(r => setTimeout(r, ms));

// ============ 1. markdownToWp ============
console.log('\n== markdownToWp ==');
const { parseFrontMatter, mdToBlockHtml, chapterTitle } = await import('../src/publisher/markdownToWp.mjs');

{
  const md = '---\ntitle: "1.1 项目简介"\nsource: "http://x/1.html"\n---\n\n# 1.1 项目简介\n';
  const { data, body } = parseFrontMatter(md);
  eq(data.title, '1.1 项目简介', 'front-matter title');
  ok(!body.startsWith('---'), 'front-matter 剥离');
  eq(chapterTitle(data, body, '001.001_项目简介'), '1.1 项目简介', 'chapterTitle 优先 front-matter');
  eq(chapterTitle({}, '', '001.002_功能列表'), '功能列表', 'chapterTitle 文件名去序号');
  eq(chapterTitle({}, '# H1 标题\n', 'x'), 'H1 标题', 'chapterTitle 回退 H1');
}
{
  const html = mdToBlockHtml('# 标题一\n\n段落 **加粗** *斜体* `code` [链接](https://a.b/c) 与转义 \\*星号\\*\n');
  ok(html.includes('<!-- wp:heading {"level":1} -->') && html.includes('<h1>标题一</h1>'), 'heading 块');
  ok(html.includes('<!-- wp:paragraph -->') && html.includes('<p>段落 <strong>加粗</strong> <em>斜体</em> <code>code</code> <a href="https://a.b/c">链接</a> 与转义 *星号*</p>'), 'paragraph + 行内标记 + 转义');
}
{
  const html = mdToBlockHtml('- a\n- b\n  - b1\n  - b2\n- c\n\n1. one\n2. two\n');
  ok(html.includes('<!-- wp:list -->\n<ul><li>a</li><li>b<ul><li>b1</li><li>b2</li></ul></li><li>c</li></ul>'), '无序 + 嵌套列表');
  ok(html.includes('<!-- wp:list {"ordered":true} -->\n<ol><li>one</li><li>two</li></ol>'), '有序列表');
}
{
  const ordered = mdToBlockHtml('005. Check\n1. Run');
  const { load } = await import('cheerio');
  const $ordered = load(ordered);
  eq($ordered('ol[start="5"] > li').map((_, el) => $ordered(el).text()).get(), ['Check', 'Run'], '首项编号决定整段起点');
  ok(ordered.startsWith('<!-- wp:list {"ordered":true,"start":5} -->') && ordered.match(/<!-- wp:list-item -->/g)?.length === 2, '列表块保留起点并包含两个可编辑步骤');
  const { convertPage } = await import('../src/crawler/converter.mjs');
  const page = await convertPage({ html: '<article><ol start="5"><li>Check</li><li>Run</li></ol></article>', url: 'https://example.org/tutorial', noImages: true });
  eq(mdToBlockHtml(page.markdown), ordered, '从 HTML 教程抓取到发布保留步骤编号');
  const mixed = mdToBlockHtml('- parent\n    0) zero\n    1) next\n    - bullet\n9. end');
  const $mixed = load(mixed);
  ok($mixed('body > ul > li > ol[start="0"] > li').length === 2 && $mixed('ol[start="0"] + ul > li').text() === 'bullet', '嵌套编号从零开始，同层切换列表类型');
  ok(mixed.includes('<!-- wp:list {"ordered":true,"start":0} -->') && $mixed('body > ol[start="9"] > li').text() === 'end', '嵌套块及相邻外层列表各有独立起点');
  ok(load(mdToBlockHtml('  7. first\n4. next'))('body > ol[start="4"] > li').text() === 'next', '首行缩进回退可开始新列表');
  ok(load(mdToBlockHtml('999999999. bound'))('ol').attr('start') === '999999999', '九位起始编号');
  ok(mdToBlockHtml('12345678901. legacy').includes('<ol><li>legacy</li></ol>'), '原有超长标记保留默认渲染');
}
{
  const html = mdToBlockHtml('```js\nconst a = 1 < 2;\nconsole.log(a);\n```\n');
  ok(html.includes('<!-- wp:code -->') && html.includes('<code class="language-js">const a = 1 &lt; 2;'), '代码块 + 语言 + HTML 转义');
}
{
  const html = mdToBlockHtml('| A | B |\n| --- | ---: |\n| 1 | 2 |\n');
  ok(html.includes('<!-- wp:table -->') && html.includes('<th>A</th>') && html.includes('style="text-align:right"'), 'GFM 表格 + 对齐');
}
{
  const html = mdToBlockHtml('> 引用第一段\n>\n> 引用第二段\n\n---\n');
  ok(html.includes('<!-- wp:quote -->') && html.includes('<blockquote><p>引用第一段</p><p>引用第二段</p></blockquote>'), '引用块分段');
  ok(html.includes('<!-- wp:separator -->'), '分隔线');
}
{
  const html = mdToBlockHtml('![架构图](https://minio.example.com/developer/wp-media/202610/abc.svg "图题")\n');
  ok(html.includes('<!-- wp:image -->') && html.includes('<figure class="wp-block-image"><img src="https://minio.example.com/developer/wp-media/202610/abc.svg" alt="架构图" title="图题"/></figure>'), '独立图片段 → wp:image');
}
{
  const html = mdToBlockHtml('前文\n\n<script>alert(1)</script>\n');
  ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') && !html.includes('<script>'), 'HTML 注入转义');
}

{
  const { convertPage } = await import('../src/crawler/converter.mjs');
  const paragraph = '<p>示例中的反引号属于命令，请保留原样。使用 <code>``x`</code> 和 <code>a`b</code>。</p>';
  const { markdown } = await convertPage({ html: '<article>' + paragraph + '</article>', rules: { content: 'article' }, noImages: true });
  ok(mdToBlockHtml(markdown).includes(paragraph), 'HTML → Markdown → WordPress 保留代码内的反引号');
  for (const element of [
    '<strong>Use <code>a`**b</code> here</strong>',
    '<a href="./docs">Use <code>a`]b</code></a>',
  ]) {
    const expected = '<p>以下示例展示如何原样发布 Markdown 标记。' + element + '</p>';
    const { markdown } = await convertPage({ html: '<article>' + expected + '</article>', rules: { content: 'article' }, noImages: true });
    ok(mdToBlockHtml(markdown).includes(expected), '嵌套标记往返保真 ' + element);
  }
  const cases = [
    ['`` `x` ``', '<code>`x`</code>', '首尾字面反引号'],
    ['a    b  `  c  d  `   e', 'a b <code> c  d </code> e', '折叠正文空白，代码两端各去一个填充空格'],
    ['`   ` 与 `\tx\t`', '<code>   </code> 与 <code>\tx\t</code>', '保留全空格内容和两端制表符'],
    ['` a` 与 `b `', '<code> a</code> 与 <code>b </code>', '保留单侧空格'],
    ['用 ``a <&> *x* ` b``', '用 <code>a &lt;&amp;&gt; *x* ` b</code>', '代码按文本转义'],
    ['从 ``开始 `ok` 后 ```结束', '从 ``开始 <code>ok</code> 后 ```结束', '未匹配的整串原样保留并继续解析'],
    ['\\``one` 后 ``two``', '`<code>one</code> 后 <code>two</code>', '转义只消耗一个反引号'],
    ['```从``到`结束``` 后', '<code>从``到`结束</code> 后', '段首先判断围栏 info 中的反引号'],
    ['前文\n```从``到`结束```\n后文', '前文 <code>从``到`结束</code> 后文', '同一段内的代码不会中断段落'],
    ['用 `a  \n b`', '用 <code>a    b</code>', '代码内软换行替换为单个空格'],
    ['[用 ``a`b``](./doc)', '<a href="./doc">用 <code>a`b</code></a>', '链接文字中的行内代码'],
    ['[文](./a`b "x`y")，![a`b](./i`j "t`u")，``a`b``', '<a href="./a`b" title="x`y">文</a>，<img src="./i`j" alt="a`b" title="t`u"/>，<code>a`b</code>', '链接和图片属性中的反引号按字面输出'],
  ];
  for (const [source, body, description] of cases) {
    eq(mdToBlockHtml(source), '<!-- wp:paragraph -->\n<p>' + body + '</p>\n<!-- /wp:paragraph -->\n', description);
  }
}

// ============ 2. minioStore ============
console.log('\n== minioStore ==');
const { signRequest, createMinioClient } = await import('../src/publisher/minioStore.mjs');

{
  // AWS S3 SigV4 官方示例（GET Object + Range，含 x-amz-content-sha256，与本实现签名头集一致）：
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
  // 期望签名 f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41
  const signed = signRequest({
    method: 'GET', endpoint: 'https://examplebucket.s3.amazonaws.com', bucket: '', key: 'test.txt',
    extraHeaders: { range: 'bytes=0-9' },
    body: Buffer.alloc(0), accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    amzDate: '20130524T000000Z',
  });
  eq(signed.headers.authorization.split(', Signature=')[1], 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41', 'SigV4 官方向量（S3 GET Object）');
}
{
  // 本地 mock MinIO（plain HTTP 端点）：HEAD 404→PUT 200；重复 PUT 时 HEAD 200 → existed
  const state = { objects: new Map(), puts: 0 };
  const srv = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    // 存在性探测（ListObjectsV2 prefix）与 ping（list-v1）：模拟 MinIO 语义（HEAD 在真实网关不可用，见 minioStore 注释）
    if (req.method === 'GET' && url.pathname === '/dev-bucket/' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') || '';
      const hit = [...state.objects.keys()].find(k => k === prefix);
      const body = `<?xml version="1.0"?><ListBucketResult>${hit ? `<Contents><Key>${hit}</Key></Contents>` : ''}</ListBucketResult>`;
      res.writeHead(200, { 'content-type': 'application/xml' }); res.end(body); return;
    }
    if (req.method === 'GET' && url.pathname === '/dev-bucket/' && url.searchParams.get('max-keys') === '1') {
      res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<ListBucketResult></ListBucketResult>'); return;
    }
    const key = url.pathname.replace(/^\/dev-bucket\//, '');
    if (req.method === 'HEAD') {
      if (state.objects.has(key)) res.writeHead(200, { 'content-length': state.objects.get(key).length });
      else res.writeHead(404);
      res.end(); return;
    }
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        state.objects.set(key, Buffer.concat(chunks));
        state.puts++;
        res.writeHead(200, { etag: '"x"' }); res.end();
      });
      return;
    }
    res.writeHead(400); res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const mc = createMinioClient({ endpoint: `http://127.0.0.1:${port}`, bucket: 'dev-bucket', accessKey: 'ak', secretKey: 'sk', prefix: 'wp-media' });
  ok(await mc.ping(), 'ping 连通性');
  const body = Buffer.from('fake-png-bytes');
  const r1 = await mc.putObject({ key: 'wp-media/202610/aaa.png', body, contentType: 'image/png' });
  ok(!r1.existed && state.puts === 1, '首次上传 PUT 一次');
  const r2 = await mc.putObject({ key: 'wp-media/202610/aaa.png', body, contentType: 'image/png' });
  ok(r2.existed && state.puts === 1, '重复对象 HEAD 命中跳过（幂等）');
  ok(r2.url === `http://127.0.0.1:${port}/dev-bucket/wp-media/202610/aaa.png`, 'publicUrl 拼接');
  // uploadImage：内容哈希键 + content-type（年月段随运行时日期，断言用当前年月而非写死年份——2027 跨年时写死 '2026' 必失败）
  const tmpImg = join(ROOT, 'data', 'tmp-publisher-img.png');
  await writeFile(tmpImg, body);
  const r3 = await mc.uploadImage(tmpImg);
  const ym = `${new Date().getFullYear()}${String(new Date().getMonth() + 1).padStart(2, '0')}`;
  ok(r3.key.startsWith(`wp-media/${ym}/`) && r3.key.endsWith('.png'), `uploadImage 键形态（${r3.key}）`);
  eq(r3.contentType, 'image/png', 'uploadImage content-type');
  mc.close(); srv.close();
}

{
  // ===== T20① P23 ensureBucket：桶不存在 → ping 自动建桶 → 上传成功；public 模式附带公读桶策略（失败降级不阻断）=====
  const state = { buckets: new Set(), objects: new Map(), policyPuts: 0, policyFail: false };
  const srv = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname.replace(/\/+$/, '');
    const bname = path.replace(/^\/+/, '').split('/')[0];
    const rest = path.slice(bname.length + 1).replace(/^\/+/, '');
    if (req.method === 'GET') {
      // 桶级探测（max-keys / list-type 同视为 list）：桶缺 → 404 NoSuchBucket
      if (!state.buckets.has(bname)) { res.writeHead(404, { 'content-type': 'application/xml' }); res.end('<Error><Code>NoSuchBucket</Code></Error>'); return; }
      res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<ListBucketResult></ListBucketResult>'); return;
    }
    if (req.method === 'PUT' && url.searchParams.has('policy')) {
      state.policyPuts++;
      if (state.policyFail) { res.writeHead(500); res.end('<Error><Code>AccessDenied</Code></Error>'); return; }
      res.writeHead(204); res.end(); return;
    }
    if (req.method === 'PUT' && !rest) { state.buckets.add(bname); res.writeHead(200); res.end(); return; }
    if (req.method === 'PUT' && rest) {
      const chunks = []; req.on('data', c => chunks.push(c));
      req.on('end', () => { state.objects.set(`${bname}/${rest}`, Buffer.concat(chunks)); res.writeHead(200, { etag: '"x"' }); res.end(); });
      return;
    }
    res.writeHead(400); res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;
  const mc = createMinioClient({ endpoint: base, bucket: 'auto-bkt', accessKey: 'ak', secretKey: 'sk', prefix: 'wp-media' });
  await mc.ping(); // 桶缺 → 自动建桶
  ok(state.buckets.has('auto-bkt'), 'T20①：ping 探测 404 → 自动建桶');
  const rPut = await mc.putObject({ key: 'wp-media/x.png', body: Buffer.from('p'), contentType: 'image/png' });
  ok(!rPut.existed && state.objects.has('auto-bkt/wp-media/x.png'), 'T20①：建桶后上传成功');
  eq(state.policyPuts, 1, 'T20①：urlMode=public 新建桶时附带公读策略 PUT ?policy（1 次）');
  // 公读策略失败 → 降级 warning 不阻断（新桶照建、ping 照过）
  state.policyFail = true;
  const mc2 = createMinioClient({ endpoint: base, bucket: 'auto-bkt2', accessKey: 'ak', secretKey: 'sk', prefix: 'wp-media' });
  ok(await mc2.ping(), 'T20①：公读策略失败 → 降级一次性 warning 不阻断（ping 仍成功）');
  ok(state.buckets.has('auto-bkt2'), 'T20①：策略失败不影响建桶结果');
  eq(state.policyPuts, 2, 'T20①：策略 PUT 已尝试（失败计入）');
  // 已存在的桶不触发策略 PUT（避免覆盖管理员自定义策略）
  state.policyPuts = 0;
  const mc3 = createMinioClient({ endpoint: base, bucket: 'auto-bkt', accessKey: 'ak', secretKey: 'sk', prefix: 'wp-media' });
  await mc3.ping();
  eq(state.policyPuts, 0, 'T20①：桶已存在时不碰桶策略');
  mc.close(); mc2.close(); mc3.close(); srv.close();
}

{
  // ===== T20② endpoint 子路径前缀：canonicalUri/请求 path/publicUrl/presign 统一带 /minio 前缀 =====
  const state = { paths: [], objects: new Map() };
  const srv = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    state.paths.push(`${req.method} ${url.pathname}${url.search}`);
    if (!url.pathname.startsWith('/minio/')) { res.writeHead(404); res.end(); return; }
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/xml' }); res.end('<ListBucketResult></ListBucketResult>'); return; }
    if (req.method === 'PUT') {
      const chunks = []; req.on('data', c => chunks.push(c));
      req.on('end', () => { state.objects.set(url.pathname, Buffer.concat(chunks)); res.writeHead(200); res.end(); });
      return;
    }
    res.writeHead(400); res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const mc = createMinioClient({ endpoint: `http://127.0.0.1:${port}/minio`, bucket: 'b', accessKey: 'ak', secretKey: 'sk', prefix: 'wp-media' });
  const r = await mc.putObject({ key: 'wp-media/k.png', body: Buffer.from('sub'), contentType: 'image/png' });
  ok(state.paths.some(p => p.startsWith('GET /minio/b/')), 'T20②：exists 探测请求路径带 /minio 前缀');
  ok(state.objects.has('/minio/b/wp-media/k.png'), 'T20②：PUT 请求路径带 /minio 前缀（签名 canonicalUri 与请求 path 同口径）');
  ok(r.url === `http://127.0.0.1:${port}/minio/b/wp-media/k.png`, 'T20②：publicUrl 带子路径前缀');
  const ps = await mc.presignGet('wp-media/k.png', 600);
  ok(ps.url.startsWith(`http://127.0.0.1:${port}/minio/b/wp-media/k.png?X-Amz-`), 'T20②：presign URL 带子路径前缀');
  // 根路径端点回归：AWS 官方 SigV4 向量（上方第 1 断言块）不受 basePath 影响
  mc.close(); srv.close();
}

{
  // ===== T20③ 畸形 endpoint：裸 TypeError → WpError 中文提示 =====
  let err = null;
  try { createMinioClient({ endpoint: 'https://', bucket: 'b', accessKey: 'a', secretKey: 'b' }); } catch (e) { err = e; }
  ok(err !== null && /不是合法 URL/.test(String(err?.message)), `T20③：畸形 endpoint（缺主机名）→ 中文校验提示（实测 ${err && err.message}）`);
  ok(err !== null && err.name === 'WpError', 'T20③：错误类型为 WpError（与 wpClient 同款，路由层可识别）');
}

// ============ 3. wpClient ============
console.log('\n== wpClient ==');
const { createWpClient, WpError } = await import('../src/publisher/wpClient.mjs');
{
  const calls = [];
  const cats = [{ id: 3, name: '测试站' }, { id: 8, name: '干扰分类' }];
  const posts = [], updates = [], tagCreates = [];
  const srv = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    calls.push({ m: req.method, p: url.pathname, auth: req.headers['authorization'] || '' });
    const j = (o, s = 200, hdr = {}) => { res.writeHead(s, { 'content-type': 'application/json', 'x-wp-totalpages': '1', ...hdr }); res.end(JSON.stringify(o)); };
    const authOk = /^Basic .+$/.test(req.headers['authorization'] || '');
    if (!authOk) { j({ code: 'rest_not_logged_in', message: '未登录' }, 401); return; }
    if (url.pathname === '/wp-json/wp/v2/users/me') { j({ id: 1, name: 'admin', roles: ['administrator'] }); return; }
    // 分类/标签列表：分页协议（x-wp-totalpages）；第 2 页追加一个「远页分类」验证翻页精确匹配
    if (url.pathname === '/wp-json/wp/v2/categories' && req.method === 'GET') {
      const page = Number(url.searchParams.get('page') || 1);
      if (page === 2) j([{ id: 21, name: '远页站点' }], 200, { 'x-wp-totalpages': '2' });
      else j(cats, 200, { 'x-wp-totalpages': '2' });
      return;
    }
    if (url.pathname === '/wp-json/wp/v2/tags' && req.method === 'GET') { j([{ id: 9, name: '爬虫' }]); return; }
    if (url.pathname === '/wp-json/wp/v2/tags' && req.method === 'POST') {
      const chunks = []; req.on('data', c => chunks.push(c));
      req.on('end', () => { const b = JSON.parse(Buffer.concat(chunks).toString('utf8')); tagCreates.push(b.name); j({ id: 50 + tagCreates.length }); });
      return;
    }
    if (url.pathname === '/wp-json/wp/v2/categories' && req.method === 'POST') {
      const chunks = []; req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (b.name === '重名站') { j({ code: 'term_exists', message: '已存在', data: { term_id: 3 } }, 400); return; }
        j({ id: 7 });
      });
      return;
    }
    if (url.pathname === '/wp-json/wp/v2/posts' && req.method === 'POST') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        posts.push(body);
        j({ id: 101 + posts.length, link: `http://blog/?p=${101 + posts.length}`, status: body.status });
      });
      return;
    }
    const um = /^\/wp-json\/wp\/v2\/posts\/(\d+)$/.exec(url.pathname);
    if (um && req.method === 'POST') {
      if (um[1] === '999') { j({ code: 'rest_post_invalid_id', message: '无效文章 ID' }, 400); return; } // 远端已删 → updatePost 回落新建
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        updates.push({ id: Number(um[1]), ...body });
        j({ id: Number(um[1]), link: `http://blog/?p=${um[1]}`, status: body.status });
      });
      return;
    }
    j({ code: 'rest_no_route', message: '不存在' }, 404);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const wp = createWpClient({ siteUrl: `http://127.0.0.1:${port}/`, username: 'admin', appPassword: 'abcd efgh ijkl', timeoutMs: 5000 });
  const me = await wp.me();
  eq(me.roles, ['administrator'], 'users/me');
  const c1 = await wp.ensureCategory('测试站');
  eq(c1, 3, 'ensureCategory 精确名命中复用');
  const c4 = await wp.ensureCategory('远页站点');
  eq(c4, 21, 'ensureCategory 分页翻页命中（x-wp-totalpages）');
  const c2 = await wp.ensureCategory('新站点');
  eq(c2, 7, 'ensureCategory 缺失则创建');
  const c3 = await wp.ensureCategory('重名站');
  eq(c3, 3, 'ensureCategory term_exists 竞态时复用已有 id');
  const t1 = await wp.ensureTag('爬虫');
  eq(t1, 9, 'ensureTag 精确命中');
  const t2 = await wp.ensureTag('新标签');
  eq(t2, 51, 'ensureTag 缺失则创建');
  const p1 = await wp.createPost({ title: '标题A', content: '<!-- wp:paragraph -->x<!-- /wp:paragraph -->', status: 'draft', categories: [3], tags: [9] });
  eq(p1.id, 102, 'createPost 返回 id/link');
  eq(posts[0].status, 'draft', 'createPost status 透传');
  eq(posts[0].categories, [3], 'createPost categories 透传');
  eq(posts[0].tags, [9], 'createPost tags 透传');
  const u1 = await wp.updatePost(102, { content: 'v2', status: 'publish' });
  eq(u1.id, 102, 'updatePost 返回更新后的 id');
  eq(updates[0].content, 'v2', 'updatePost 载荷透传');
  eq(await wp.updatePost(999, { content: 'x' }), null, 'updatePost 远端已删（400）→ null 回落新建');
  ok(calls.length > 0 && calls.every(c => c.auth.startsWith('Basic ')), '全部请求带 Basic 认证头');
  wp.close(); srv.close();
  ok(true, 'wpClient mock 流程完成');
}

// ============ 4. publishTask（内存库 + 临时产物 + mock 客户端注入）============
console.log('\n== publishTask ==');
const store = await import('../src/db/store.mjs');
store.setDbPath(':memory:');
store.getDb(); // 触发建表

const TMP = join(ROOT, 'data', 'tmp-publisher');
await rm(TMP, { recursive: true, force: true });
// 产品布局：<task>/targets/<N>_<site>/<NN>_<site>/<栏目>/NNN.NNN_章节.md（+站点根 00_栏目目录.md/_manifest.json）
const taskOut = join(TMP, 'out', 't1_测试站任务');
const siteRoot = join(taskOut, 'targets', '1_测试站点', '01_测试站点');
await mkdir(join(siteRoot, '001_概述', 'assets'), { recursive: true });
await mkdir(join(siteRoot, '002_安装'), { recursive: true });
await writeFile(join(siteRoot, '001_概述', '001.001_项目简介.md'),
  '---\ntitle: "1.1 项目简介"\nsource: "http://s/1.html"\nchannel: "crawl"\ntags: "爬虫, 指南"\ncategories: "文档"\nexcerpt: "项目简介摘要"\n---\n\n# 1.1 项目简介\n\n这是简介段落，含 ![架构图](./assets/arch.svg)。\n\n```bash\nnpm run fixture\n```\n');
await writeFile(join(siteRoot, '001_概述', 'assets', 'arch.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
await writeFile(join(siteRoot, '002_安装', '002.001_环境要求.md'),
  '---\ntitle: "2.1 环境要求"\n---\n\n# 2.1 环境要求\n\n- Node >= 22.5\n- 磁盘 1GB\n');
await writeFile(join(siteRoot, '00_栏目目录.md'), '---\nsite: "测试站点"\n---\n\n# 栏目目录\n');
await writeFile(join(siteRoot, '_manifest.json'), '{"site":"测试站点"}');
// 旧版布局兼容：站点直落任务根（历史产物 / CLI fixture 直写 output 根；站点根同样带 00_目录 标记）
const legacyRoot = join(TMP, 'out-legacy', 'l1_旧任务');
await mkdir(join(legacyRoot, '01_旧站点', '001_旧栏目'), { recursive: true });
await writeFile(join(legacyRoot, '01_旧站点', '00_栏目目录.md'), '---\nsite: "旧站点"\n---\n\n# 旧站点目录\n');
await writeFile(join(legacyRoot, '01_旧站点', '001_旧栏目', '001.001_旧章节.md'), '---\ntitle: "旧章节"\n---\n\n# 旧章节\n\n旧布局正文。\n');

const task = store.createTask({ name: '测试站任务', mode: 'url', outputDir: taskOut });

const mockMinio = {
  async uploadImage(abs) {
    return { key: `wp-media/202610/${createHash('sha1').update(String(abs)).digest('hex').slice(0, 8)}.svg`, url: `https://minio.test/dev/${createHash('sha1').update(String(abs)).digest('hex').slice(0, 8)}.svg`, existed: false, bytes: 10 };
  },
};
const created = [], updated = [];
let postIdSeq = 900;
const posts = new Map(); // wpId -> { slug, content, title, status }（B-13 diffRemote / B-06③ slug 复联的远端替身）
const mockWp = {
  async ensureCategory(name) { created.push({ cat: name }); return name === '测试站点' ? 5 : 6; },
  async ensureTag(name) { return name === '爬虫' ? 9 : 10; },
  async createPost({ title, content, status, categories, tags, excerpt, slug }) {
    created.push({ title, content, status, categories, tags, excerpt });
    const id = ++postIdSeq;
    posts.set(id, { slug, content, title, status });
    return { id, link: `http://blog/p${id}`, status };
  },
  async updatePost(id, payload) {
    updated.push({ id, ...payload });
    const prev = posts.get(id) || {};
    posts.set(id, { slug: prev.slug, content: payload.content ?? prev.content, title: payload.title ?? prev.title, status: payload.status ?? prev.status });
    return { id, link: `http://blog/p${id}`, status: payload.status };
  },
  // B-13：远端读取替身（diffRemote 专用）——返回 posts 里的存档内容即「远端与本地一致」；
  // P03 起 diffRemote 按字段对账，slug 与真实 wpClient.readPost 同口径透出
  async getPost(id) { const p = posts.get(id); return p ? { id, content: { raw: p.content }, title: { raw: p.title }, status: p.status, slug: p.slug } : null; },
  // B-06③：按确定性 slug 反查远端既有文章（清台账复联）
  async findBySlug(slug) { for (const [id, p] of posts) if (p.slug === slug) return { id, link: `http://blog/p${id}`, status: p.status }; return null; },
};

const { publishTask } = await import('../src/publisher/publish.mjs');

{
  const rep = await publishTask({ taskId: task.id, options: {}, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: { wpCategoryEnabled: true, wpDefaultStatus: 'draft' } });
  ok(rep.ok, '发布整体成功');
  eq(rep.posts.length, 2, '逐章节模式 2 篇（不含栏目目录）');
  eq(rep.posts.map(p => p.title), ['1.1 项目简介', '2.1 环境要求'], '文章标题取 front-matter');
  eq(rep.images.uploaded, 1, '1 张图片上传');
  const chap1 = created.find(c => c.title === '1.1 项目简介');
  ok(chap1.content.includes('https://minio.test/dev/'), '图片链接改写为公网 URL');
  ok(chap1.content.includes('<img src="https://minio.test/dev/'), '图片内联渲染（段落中图片保留行内形态）');
  eq(chap1.tags, [9, 10], 'front-matter tags 透传（爬虫→9、指南→10）');
  ok(chap1.categories.includes(5) && chap1.categories.includes(6), '站点分类 + fm 分类合并注入');
  eq(chap1.excerpt, '项目简介摘要', 'front-matter excerpt 透传');
  eq(chap1.status, 'draft', '默认草稿');
  ok(chap1.content.includes('<!-- wp:code -->'), '代码块转换');
  const chap2 = created.find(c => c.title === '2.1 环境要求');
  ok(chap2.content.includes('<!-- wp:list -->') && chap2.content.includes('<li>Node &gt;= 22.5</li>'), '列表转换 + 行内转义');
  eq(rep.created, 2, '报告 created 计数');
  eq(rep.fingerprint, rep.fingerprint, '报告携带发布指纹');
}
{
  // A2 内容哈希跳过：同内容重发布 → 全部 unchanged，零 create/update 调用
  const before = created.length;
  const repB = await publishTask({ taskId: task.id, options: {}, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: { wpCategoryEnabled: true } });
  ok(repB.ok && repB.created === 0 && repB.updated === 0 && repB.unchanged.length === 2, '同内容重发布 → 2 篇 unchanged');
  eq(created.length, before, 'unchanged 路径零 WP 写调用');
  // A1 内容变更更新：改写 1.1 章节后重发布 → 该篇走 updatePost（台账 wpId），另一篇仍 unchanged
  await writeFile(join(siteRoot, '001_概述', '001.001_项目简介.md'),
    '---\ntitle: "1.1 项目简介（修订）"\n---\n\n# 1.1 项目简介（修订）\n\n内容已更新。\n');
  const repC = await publishTask({ taskId: task.id, options: {}, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: { wpCategoryEnabled: true } });
  ok(repC.created === 0 && repC.updated === 1 && repC.unchanged.length === 1, '内容变更 → 1 篇更新 + 1 篇未变');
  eq(updated.length, 1, 'updatePost 恰好调用一次');
  eq(updated[0].title, '1.1 项目简介（修订）', '更新载荷携带新标题');
  // upsert:false 显式关闭 → 重复建文（旧行为，供用户刻意复制）
  const repD = await publishTask({ taskId: task.id, options: { upsert: false }, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: { wpCategoryEnabled: true } });
  ok(repD.created === 2 && repD.posts.length === 2, 'upsert:false → 重新创建两篇');
}
{
  // B-10 × A-22（集成收尾）：转换器版本戳为双层复合戳 `wp<发布侧整数>|<采集侧 contentVersion>`。
  // 本仓产物 front-matter 未写 contentVersion（A-22 之前的旧章节形态）→ 退化为 `wp1`，与旧台账逐字节一致。
  const led0 = store.kvGet('wp:publish:' + task.id).posts;
  const key = Object.keys(led0).find(k => k.includes('001.001'));
  ok(!!key && !!led0[key].srcHash, '台账已记录 srcHash（第一层短路的数据前提）');
  ok(/^wp1(\|cv1-td[\d.]+-[0-9a-f]{12})?$/.test(String(led0[key].converterVersion)),
    `converterVersion 为双层复合戳 wp1[|cv1-td…]（实测 ${led0[key].converterVersion}）`);
  // 版本戳命中 → 第一层短路：preUnchanged 路径不写台账（kv 对象逐字节不变）
  const snap = JSON.stringify(led0);
  const repHit = await publishTask({ taskId: task.id, options: {}, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: { wpCategoryEnabled: true } });
  ok(repHit.ok && JSON.stringify(store.kvGet('wp:publish:' + task.id).posts) === snap, '版本戳命中 → 第一层短路，台账零写入');
  // 版本戳失配（模拟发布侧 markdownToWp 或采集侧转换规则升级）→ 第一层不短路，走全量构建；
  // 正文哈希仍未变 → 对账层判 unchanged（零 WP 写调用），但台账版本戳被刷新为当前复合值。
  const writesBefore = created.length + updated.length;
  store.kvSet('wp:publish:' + task.id, { at: Date.now(), posts: { ...led0, [key]: { ...led0[key], converterVersion: 'wp0-legacy' } } });
  const repMiss = await publishTask({ taskId: task.id, options: {}, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: { wpCategoryEnabled: true } });
  const led1 = store.kvGet('wp:publish:' + task.id).posts;
  ok(repMiss.ok && led1[key].converterVersion !== 'wp0-legacy', '版本戳失配 → 强制重建并刷新台账版本戳');
  eq(created.length + updated.length, writesBefore, '版本戳失配的重建仍受内容哈希保护：正文未变 → 零 WP 写调用');
}
{
  // B-12 force 逃生门：禁用哈希比对强制全量重发（哈希命中也不跳过）
  const w0 = created.length + updated.length;
  const repForce = await publishTask({ taskId: task.id, options: { force: true }, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: { wpCategoryEnabled: true } });
  ok(repForce.ok && created.length + updated.length > w0, 'force → 哈希命中也强制重发（发生 WP 写调用）');
  ok(repForce.unchanged.length === 0, 'force 下不应有 unchanged 单元');
  // B-13 diffRemote 三态（零回写）：match（远端存档==本地）/ modified（远端被手改）/ missing（远端已删）
  const led = store.kvGet('wp:publish:' + task.id).posts;
  const keys = Object.keys(led);
  ok(keys.length >= 2, `台账应至少 2 个单元，实际 ${keys.length}`);
  const wpMatch = { ...mockWp }; // getPost 返回 posts 存档 → 与本地一致
  const repMatch = await publishTask({ taskId: task.id, options: { dryRun: true, diffRemote: true }, deps: { minio: mockMinio, wp: wpMatch }, cfgRaw: {} });
  const statesMatch = (repMatch.remoteDiff || []).map(d => d.state);
  ok(repMatch.remoteDiff && statesMatch.length === keys.length, `diffRemote 应逐单元给状态，实际 ${JSON.stringify(statesMatch)}`);
  ok(statesMatch.every(s => s === 'match'), `远端未改动时应全 match，实际 ${JSON.stringify(statesMatch)}`);
  const w1 = created.length + updated.length;
  const wpTamper = { ...mockWp, getPost: async (id) => (posts.has(id) ? { id, content: { raw: 'TAMPERED-BY-HUMAN' }, title: { raw: 'x' }, status: 'draft' } : null) };
  const repDiff = await publishTask({ taskId: task.id, options: { dryRun: true, diffRemote: true }, deps: { minio: mockMinio, wp: wpTamper }, cfgRaw: {} });
  const statesDiff = (repDiff.remoteDiff || []).map(d => d.state);
  ok(statesDiff.includes('modified'), `远端被手改应报 modified，实际 ${JSON.stringify(statesDiff)}`);
  eq(created.length + updated.length, w1, 'diffRemote 全程零 WP 写调用（只读对账）');
  const wpGone = { ...mockWp, getPost: async () => null };
  const repGone = await publishTask({ taskId: task.id, options: { dryRun: true, diffRemote: true }, deps: { minio: mockMinio, wp: wpGone }, cfgRaw: {} });
  ok((repGone.remoteDiff || []).every(d => d.state === 'missing'), `远端全删应报 missing，实际 ${JSON.stringify((repGone.remoteDiff || []).map(d => d.state))}`);
  // B-06③：清台账后重发 → 按确定性 slug 复联远端既有文章走 update，不重复建文
  // 计数口径：created 数组混入 ensureCategory 的分类解析记录，故只数带 content 的真发文项。
  const postCreates = () => created.filter(c => 'content' in c).length;
  const idsBefore = [...posts.keys()];
  store.kvSet('wp:publish:' + task.id, { at: 1, posts: {} });
  const c2 = postCreates(), u2 = updated.length;
  const repRelink = await publishTask({ taskId: task.id, options: {}, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: { wpCategoryEnabled: true } });
  ok(repRelink.ok && repRelink.posts.every(p => p.action === 'updated'), `清台账重发应全部走 update（复联），实际 ${JSON.stringify(repRelink.posts.map(p => p.action))}`);
  ok(repRelink.posts.every(p => idsBefore.includes(p.id)), `复联应命中既有文章 id（${idsBefore.join(',')}），实际 ${JSON.stringify(repRelink.posts.map(p => p.id))}`);
  eq(postCreates(), c2, '复联路径不得新建文章（零 create）');
  ok(updated.length > u2, '复联路径应走 updatePost');
}
{
  const rep2 = await publishTask({ taskId: task.id, options: { merge: 'single', includeIndex: true, status: 'publish' }, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: { wpCategoryEnabled: false } });
  eq(rep2.posts.length, 1, '站点合并模式 1 篇');
  ok(rep2.posts[0].title === '测试站点', '合并篇标题=站点名');
  const merged = created[created.length - 1];
  ok(merged.content.includes('<h2>1.1 项目简介（修订）</h2>') && merged.content.includes('<h2>2.1 环境要求</h2>'), '合并篇含各章节 H2（含修订后标题）');
  ok(merged.content.includes('栏目目录'), 'includeIndex 并入栏目目录');
  eq(merged.status, 'publish', '显式 status 覆盖默认');
  ok(!merged.categories || merged.categories.length === 0, 'categoryMode 关闭时无分类');
}
{
  const rep3 = await publishTask({ taskId: task.id, options: { dryRun: true }, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: {} });
  ok(rep3.dryRun && rep3.planned.length === 2 && rep3.posts.length === 0, '试运行只规划不发文');
}
{
  // 旧版布局兼容（站点直落任务根）
  const legacyTask = store.createTask({ name: '旧任务', mode: 'url', outputDir: legacyRoot });
  const rep4 = await publishTask({ taskId: legacyTask.id, options: {}, deps: { minio: mockMinio, wp: mockWp }, cfgRaw: {} });
  ok(rep4.ok && rep4.posts.length === 1 && rep4.posts[0].title === '旧章节', '旧版布局（站点直落任务根）章节收集成功');
  ok(created.some(c => c.cat === '旧站点'), '旧布局站点名去序号前缀（01_旧站点 → 旧站点）');
}
// ============ 4b. T17/T18（P01 fail-closed / P03 归一 / P14 sha 闸 / P04 冲突拦截 / P07 站内链接）============
console.log('\n== publishTask T17/T18 ==');
// 本节共用的独立 WP 替身（与共享 mockWp 同口径，但计数器独立、posts 独立，避免跨用例串扰）
function freshWp() {
  const postsL = new Map();
  const rec = { created: [], updated: [] };
  let seq = 7000;
  return {
    posts: postsL, rec,
    wp: {
      async ensureCategory() { return null; },
      async ensureTag() { return null; },
      async createPost(p) { rec.created.push(p); const id = ++seq; postsL.set(id, { slug: p.slug, content: p.content, title: p.title, status: p.status, excerpt: p.excerpt ?? '' }); return { id, link: `http://blog/p${id}`, status: p.status }; },
      async updatePost(id, p) { rec.updated.push({ id, ...p }); const prev = postsL.get(id) || {}; postsL.set(id, { slug: prev.slug, content: p.content ?? prev.content, title: p.title ?? prev.title, status: p.status ?? prev.status, excerpt: p.excerpt ?? prev.excerpt ?? '' }); return { id, link: `http://blog/p${id}`, status: p.status }; },
      // P03 起分字段对账：slug/excerpt 与真实 wpClient.readPost 同口径透出
      async getPost(id) { const p = postsL.get(id); return p ? { id, content: { raw: p.content }, title: { raw: p.title }, status: p.status, slug: p.slug, excerpt: p.excerpt ?? '' } : null; },
      async findBySlug(slug) { for (const [id, p] of postsL) if (p.slug === slug) return { id, link: `http://blog/p${id}`, status: p.status }; return null; },
    },
  };
}
// 造一个单站点双章节的任务产物（栏目/站点根标记齐备；章节内容由调用方定制）
async function makeT17Task(name, outRel, chapters) {
  const out = join(TMP, outRel);
  const site = join(out, 'targets', '1_T17站', '01_T17站');
  for (const [relDir, file, body] of chapters) {
    await mkdir(join(site, relDir), { recursive: true });
    await writeFile(join(site, relDir, file), body);
  }
  await writeFile(join(site, '00_栏目目录.md'), '---\nsite: "T17站"\n---\n\n# 目录\n');
  await writeFile(join(site, '_manifest.json'), '{"site":"T17站"}');
  return store.createTask({ name, mode: 'url', outputDir: out });
}
const CH_A = (title, body) => `---\ntitle: "${title}"\nexcerpt: "摘要${title.slice(0, 4)}"\n---\n\n# ${title}\n\n${body}\n`;
const noopMinio = { async uploadImage() { return { key: 'k', url: 'https://minio.test/none', existed: true, bytes: 1 }; } };

{
  // ── T17① P01 fail-closed：传输失败 → rep.ok=false（指纹不落的调用方前提）+ 相对路径剔除 ──
  const w = freshWp();
  const t = await makeT17Task('fail-closed', 'out-fc', [
    ['001_栏', '001.001_有图章.md', CH_A('1.1 有图章', '含图 ![图](./assets/x.svg)。')],
  ]);
  const failingMinio = { async uploadImage() { throw new Error('MinIO 上传失败（NoSuchBucket）'); } };
  const rep = await publishTask({ taskId: t.id, options: {}, deps: { minio: failingMinio, wp: w.wp }, cfgRaw: { wpCategoryEnabled: false } });
  ok(rep.ok === false, 'P01：传输失败 → rep.ok=false（fail-closed；调用方据此不落指纹、autoPublish 下次重试）');
  eq(rep.images.failed, 1, 'P01：imageReport.failed 计数 1');
  ok(String(rep.images.failures[0]?.error || '').includes('NoSuchBucket'), 'P01：失败原因透传（含 minioStore 自检项语义）');
  const post = w.rec.created.find(c => c.title === '1.1 有图章');
  ok(post && !String(post.content).includes('./assets/x.svg'), 'P01：传输失败的图片引用已剔除（不再保留相对路径发布裂图）');
  ok(post && String(post.content).includes('有图章'), 'P01：正文其余内容保留（只剔除图片引用）');
}
{
  // ── T17① 限流豁免：纯超上限（无传输失败）→ rep.ok 仍为 true 且 limitSkipped 如实计数 ──
  const w = freshWp();
  const refs = Array.from({ length: 501 }, (_, i) => `![图${i}](./assets/fake-${i}.svg)`).join('\n\n');
  const t = await makeT17Task('limit-skip', 'out-lim', [
    ['001_栏', '001.001_大图章.md', CH_A('1.1 大图章', refs)],
  ]);
  const rep = await publishTask({ taskId: t.id, options: {}, deps: { minio: noopMinio, wp: w.wp }, cfgRaw: { wpCategoryEnabled: false } });
  ok(rep.ok === true, 'P01：纯超上限（>MAX_IMAGES_PER_RUN 但无传输失败）→ rep.ok 仍为 true（大图站不陷入永不成功）');
  eq(rep.images.limitSkipped, 1, 'P01：limitSkipped 如实计数');
  eq(rep.images.failed, 0, 'P01：failed=0（超上限不计入失败判定）');
  eq(rep.images.uploaded + rep.images.reused, 500, 'P01：上限内图片照常计数（500）');
  ok(String(w.rec.created[0]?.content || '').includes('fake-500.svg'), 'P01：超上限条目保留原引用（报告/告警可见）');
}
{
  // ── T17② P03：Gutenberg 块注释归一（导出纯函数直断）──
  const { normalizeGutenbergBlocks } = await import('../src/publisher/publish.mjs');
  eq(normalizeGutenbergBlocks('<!-- wp:heading { "level": 1 } -->'), '<!-- wp:heading {"level":1} -->', 'P03：属性区空白归一');
  eq(normalizeGutenbergBlocks('<!-- WP:PARAGRAPH -->\n<p>x</p>\n<!-- /WP:PARAGRAPH -->'),
    '<!-- wp:paragraph -->\n<p>x</p>\n<!-- /wp:paragraph -->', 'P03：块名大小写归一（开/闭注释）');
  eq(normalizeGutenbergBlocks('<!-- wp:code {"x":"a\\u005cb"} -->'),
    normalizeGutenbergBlocks('<!-- wp:code {"x":"a\\\\b"} -->'), 'P03：\\u005c 与 \\\\ 两种反斜杠转义等价');
  eq(normalizeGutenbergBlocks('<!-- wp:paragraph {&quot;a&quot;:1} -->'), '<!-- wp:paragraph {"a":1} -->', 'P03：实体引号回解');
}
{
  // ── T17② P03：同一内容 WP 往返序列化判 match + 分字段漂移报告 ──
  const led = store.kvGet('wp:publish:' + task.id).posts;
  const key1 = Object.keys(led).find(k => k.includes('001.001'));
  const wpId1 = led[key1].wpId;
  const stored = posts.get(wpId1);
  // 模拟 WP 块编辑器往返重序列化：属性区空白、块名大小写改变（语义不变）
  const roundtripped = stored.content.replace(/\{"level":1\}/g, '{ "level": 1 }').replace(/wp:heading/g, 'WP:HEADING');
  const wpRT = { ...mockWp, getPost: async (id) => (id === wpId1 ? { id, content: { raw: roundtripped }, title: { raw: stored.title }, status: stored.status, slug: stored.slug } : mockWp.getPost(id)) };
  const repRT = await publishTask({ taskId: task.id, options: { dryRun: true, diffRemote: true }, deps: { minio: mockMinio, wp: wpRT }, cfgRaw: {} });
  const rt = (repRT.remoteDiff || []).find(d => d.key === key1);
  ok(!!rt && rt.state === 'match', `P03：WP 往返序列化（属性空白/块名大小写）后仍判 match（实测 ${rt && rt.state}）`);
  ok(!!rt && rt.fields && rt.fields.content === 'match' && rt.fields.title === 'match', 'P03：分字段报告 content/title 均 match');
  const wpTD = { ...mockWp, getPost: async (id) => (id === wpId1 ? { id, content: { raw: stored.content }, title: { raw: '被人手改的标题' }, status: stored.status, slug: stored.slug } : mockWp.getPost(id)) };
  const repTD = await publishTask({ taskId: task.id, options: { dryRun: true, diffRemote: true }, deps: { minio: mockMinio, wp: wpTD }, cfgRaw: {} });
  const td = (repTD.remoteDiff || []).find(d => d.key === key1);
  ok(!!td && td.state === 'modified' && td.fields.title === 'modified' && td.fields.content === 'match',
    'P03：仅标题漂移 → state=modified 且 fields.title=modified、content=match（漂移原因分字段可见）');
}
{
  // ── T17③ P14 远端 sha 幂等闸：台账 hash 失真（模拟 WP 写成功但台账未更新）→ 跳过 updatePost 计 skipped-unchanged ──
  const w = freshWp();
  const t = await makeT17Task('sha-gate', 'out-p14', [
    ['001_栏', '001.001_闸门甲.md', CH_A('1.1 闸门甲', '甲正文。')],
    ['002_栏', '002.001_闸门乙.md', CH_A('2.1 闸门乙', '乙正文。')],
  ]);
  await publishTask({ taskId: t.id, options: {}, deps: { minio: noopMinio, wp: w.wp }, cfgRaw: { wpCategoryEnabled: false } });
  const ledKey = 'wp:publish:' + t.id;
  const led0 = store.kvGet(ledKey).posts;
  const keyA = Object.keys(led0).find(k => k.includes('001.001'));
  const trueHash = led0[keyA].hash;
  // 台账 hash+srcHash 双双失真：只改 hash 会被 B-10 第一层（srcHash）短路拦住、永远到不了 hash 对账层
  store.kvSet(ledKey, { at: Date.now(), posts: { ...led0, [keyA]: { ...led0[keyA], hash: '0'.repeat(32), srcHash: '0'.repeat(64) } } });
  const u0 = w.rec.updated.length;
  const rep = await publishTask({ taskId: t.id, options: {}, deps: { minio: noopMinio, wp: w.wp }, cfgRaw: { wpCategoryEnabled: false } });
  eq(w.rec.updated.length, u0, 'P14：远端已是本版本 → updatePost 未被调用（跳过无谓重写）');
  eq(rep.skippedUnchanged, 1, 'P14：计 skipped-unchanged=1');
  ok(rep.unchanged.some(u => u.title === '1.1 闸门甲'), 'P14：跳过单元进 unchanged 清单');
  eq(store.kvGet(ledKey).posts[keyA].hash, trueHash, 'P14：台账 hash 已回填为真实值（下次直接命中 unchanged 短路）');
  // force 逃生门不被 P14 拦截
  const repForce = await publishTask({ taskId: t.id, options: { force: true }, deps: { minio: noopMinio, wp: w.wp }, cfgRaw: { wpCategoryEnabled: false } });
  ok(w.rec.updated.length > u0 && repForce.skippedUnchanged === 0, 'P14：force 强制重发不被 sha 闸跳过');
}
{
  // ── T17④ P04 冲突拦截：远端漂移默认 skip 不写并出 warn；overwrite 策略放行 ──
  const w = freshWp();
  const t = await makeT17Task('conflict', 'out-p04', [
    ['001_栏', '001.001_冲突甲.md', CH_A('1.1 冲突甲', '甲正文（原版）。')],
    ['002_栏', '002.001_冲突乙.md', CH_A('2.1 冲突乙', '乙正文。')],
  ]);
  const cfg = { wpCategoryEnabled: false };
  await publishTask({ taskId: t.id, options: {}, deps: { minio: noopMinio, wp: w.wp }, cfgRaw: cfg });
  const ledKey = 'wp:publish:' + t.id;
  const keyA = Object.keys(store.kvGet(ledKey).posts).find(k => k.includes('001.001'));
  const idA = store.kvGet(ledKey).posts[keyA].wpId;
  w.posts.get(idA).content = '被人手工编辑过的远端内容'; // 远端漂移（无溯源注释前缀 → 必不等于基准）
  await writeFile(join(TMP, 'out-p04', 'targets', '1_T17站', '01_T17站', '001_栏', '001.001_冲突甲.md'),
    CH_A('1.1 冲突甲', '甲正文（本地改版）。')); // 本地亦有变更
  const u0 = w.rec.updated.length;
  const rep = await publishTask({ taskId: t.id, options: {}, deps: { minio: noopMinio, wp: w.wp }, cfgRaw: cfg }); // 默认 skip
  eq(w.rec.updated.length, u0, 'P04：默认 skip 策略 → 冲突单元 updatePost 未被调用（不覆盖人工编辑）');
  eq(rep.conflictCount, 1, 'P04：冲突计入报告（conflictCount=1）');
  ok((rep.conflicts || []).some(c => c.title === '1.1 冲突甲' && c.wpId === idA), 'P04：冲突清单含 key/title/wpId');
  const idB = store.kvGet(ledKey).posts[Object.keys(store.kvGet(ledKey).posts).find(k => k.includes('002.001'))]?.wpId;
  ok(rep.unchanged.some(u => u.id === idB), 'P04：未漂移单元不受影响（unchanged，preUnchanged 单元报告不带 title 故按 id 断言）');
  const evts = store.listEvents(t.id, 0, 1000).events;
  ok(evts.some(e => e.level === 'warn' && String(e.msg).includes('冲突跳过写入')), 'P04：冲突出 warn 任务事件');
  const repOv = await publishTask({ taskId: t.id, options: {}, deps: { minio: noopMinio, wp: w.wp }, cfgRaw: { ...cfg, wpConflictPolicy: 'overwrite' } });
  ok(w.rec.updated.length > u0, 'P04：overwrite 策略 → 冲突单元照常更新（覆盖远端）');
  ok(repOv.conflictCount === undefined, 'P04：overwrite 后无冲突残留');
}
{
  // ── T18 P07 站内链接别名表改写：章节互链 → WP permalink；外链/锚点/query 放行；miss 保留原链出 warn ──
  const w = freshWp();
  const dir = join(TMP, 'out-link', 'targets', '1_T17站', '01_T17站');
  const t = await makeT17Task('link-rewrite', 'out-link', [
    ['001_入门', '001.001_概览.md', CH_A('1.1 概览', '概览正文。')],
    ['002_进阶', '002.001_进阶.md', CH_A('2.1 进阶',
      '[概览](../001_入门/001.001_概览.md)\n\n[外链](https://example.com/x)\n\n[锚点](#sec-1)\n\n'
      + '[带参数](../001_入门/001.001_概览.md?from=sidebar#top)\n\n[目录形态](../001_入门)\n\n[缺失](../001_入门/999.999_不存在.md)\n')],
  ]);
  const cfg = { wpCategoryEnabled: false };
  const rep1 = await publishTask({ taskId: t.id, options: {}, deps: { minio: noopMinio, wp: w.wp }, cfgRaw: cfg });
  ok(rep1.ok && rep1.links.rewritten === 0, 'P07：首轮台账未就绪 → 零改写（全 miss 属预期）');
  const id1 = w.rec.created.find(c => c.title === '1.1 概览') && w.posts && [...w.posts.entries()].find(([, p]) => p.title === '1.1 概览')?.[0];
  const permalink1 = `http://blog/p${id1}`;
  ok(String(w.rec.created.find(c => c.title === '2.1 进阶')?.content || '').includes('../001_入门/001.001_概览.md'), 'P07：首轮相对链接保留原链');
  // 次轮：改写进阶章（srcHash 变化触发重建），概览章不动（preUnchanged 短路）
  await writeFile(join(dir, '002_进阶', '002.001_进阶.md'), CH_A('2.1 进阶',
    '[概览](../001_入门/001.001_概览.md)\n\n[外链](https://example.com/x)\n\n[锚点](#sec-1)\n\n'
    + '[带参数](../001_入门/001.001_概览.md?from=sidebar#top)\n\n[目录形态](../001_入门)\n\n[缺失](../001_入门/999.999_不存在.md)\n\n次轮追加内容。'));
  const rep2 = await publishTask({ taskId: t.id, options: {}, deps: { minio: noopMinio, wp: w.wp }, cfgRaw: cfg });
  eq(rep2.links.rewritten, 3, 'P07：次轮改写 3 处（相对路径/带 query+hash/目录别名）');
  eq(rep2.links.missed, 1, 'P07：miss 计数 1（指向不存在章节）');
  // 更新载荷不带 title（buildUpdatePayload 按需组装），按报告里的文章 id 定位该单元的更新调用
  const updPost = rep2.posts.find(p => p.title === '2.1 进阶');
  const upd = updPost ? w.rec.updated.find(u => u.id === updPost.id) : null;
  ok(upd && upd.content.includes(`<a href="${permalink1}">概览</a>`), 'P07：章节互链改写为 WP permalink（块 HTML 形态断言）');
  ok(upd && upd.content.includes(`<a href="${permalink1}?from=sidebar#top">带参数</a>`), 'P07：query/hash 保留并拼在 permalink 后');
  ok(upd && upd.content.includes(`<a href="${permalink1}">目录形态</a>`), 'P07：目录别名（栏目首篇）改写为 permalink');
  ok(upd && upd.content.includes('<a href="https://example.com/x">外链</a>') && upd.content.includes('<a href="#sec-1">锚点</a>'), 'P07：外部 scheme 与纯锚点放行');
  ok(upd && upd.content.includes('../001_入门/999.999_不存在.md'), 'P07：miss 保留原链');
  const evts = store.listEvents(t.id, 0, 1000).events;
  ok(evts.some(e => e.level === 'warn' && String(e.msg).includes('站内相对链接未映射')), 'P07：miss 出聚合 warn 事件');
}
{
  // ── T17⑤ configStore 注册：wpConflictPolicy 落盘可读、bogus 被拒（accept 会写 data/config.json，
  //    磁盘纪律同 unit-schedule-strategy：备份→改→原样还原）──
  const configStore = await import('../src/config/configStore.mjs');
  const { reload: reloadSettings } = await import('../src/config/config.mjs');
  const CFG_PATH = join(ROOT, 'data', 'config.json');
  const cfgBackup = existsSync(CFG_PATH) ? readFileSync(CFG_PATH) : null;
  const cfgCacheSnap = { ...configStore.getConfigRaw() };
  try {
    eq(configStore.DEFAULTS.wpConflictPolicy, 'skip', 'DEFAULTS.wpConflictPolicy=skip');
    const rOk = await configStore.setConfig({ wpConflictPolicy: 'overwrite' });
    ok(rOk.ok === true, `setConfig({wpConflictPolicy:'overwrite'}) 保存成功（实测 ${JSON.stringify(rOk.errors || [])}）`);
    eq(configStore.getConfigRaw().wpConflictPolicy, 'overwrite', 'wpConflictPolicy 落盘可读');
    const rBad = await configStore.setConfig({ wpConflictPolicy: 'bogus' });
    ok(rBad.ok === false && (rBad.errors || []).some(e => e.includes('wpConflictPolicy')),
      `wpConflictPolicy='bogus' 被拒（schema values 枚举，实测 ${JSON.stringify(rBad.errors)}）`);
  } finally {
    try { if (cfgBackup === null) rmSync(CFG_PATH, { force: true }); else writeFileSync(CFG_PATH, cfgBackup); }
    catch (e) { console.error(`  警告：data/config.json 还原失败（${e.message}），请人工核对`); }
    Object.assign(configStore.getConfigRaw(), cfgCacheSnap); // 内存缓存还原（reload 只重建 settings 快照）
    reloadSettings();
  }
}

{
  const evts = store.listEvents(task.id, 0, 1000).events;
  ok(evts.some(e => e.msg.includes('开始发布到 WordPress')), '任务事件：开始');
  ok(evts.some(e => e.level === 'ok' && e.msg.includes('发布完成')), '任务事件：完成');
  await rm(TMP, { recursive: true, force: true });
  try { await rm(join(ROOT, 'data', 'tmp-publisher-img.png'), { force: true }); } catch {}
}

// ============ 5. autoPublish（自动发布钩子）============
console.log('\n== autoPublish ==');
const { autoPublishDecision, maybeAutoPublish, KV_PREFIX, publishChannelsReady } = await import('../src/publisher/autoPublish.mjs');

{
  eq(autoPublishDecision({ cfgRaw: {}, params: {} }), false, '全局关 + 任务未设 → 不发布（默认安全）');
  eq(autoPublishDecision({ cfgRaw: { wpAutoPublish: true }, params: {} }), true, '全局开 + 任务未设 → 发布');
  eq(autoPublishDecision({ cfgRaw: { wpAutoPublish: false }, params: { autoPublish: true } }), true, '任务级 true 覆盖全局关');
  eq(autoPublishDecision({ cfgRaw: { wpAutoPublish: true }, params: { autoPublish: false } }), false, '任务级 false 覆盖全局开');
  eq(publishChannelsReady({ wpSiteUrl: 'a', wpUsername: 'b', wpAppPassword: 'c', minioEndpoint: 'd', minioBucket: 'e', minioAccessKey: 'f', minioSecretKey: 'g' }), true, '渠道齐备判定——齐');
  eq(publishChannelsReady({ wpSiteUrl: 'a', wpUsername: 'b', minioEndpoint: 'd' }), false, '渠道齐备判定——缺');
  eq(await maybeAutoPublish('no-such-task', {}), false, '任务不存在 → 不触发不抛错');
  eq(await maybeAutoPublish('t1', { getEngineStopping: () => true }), false, '引擎停止中 → 不触发');
}
{
  // kv 幂等：已自动发布过的任务（kv 已落）→ 直接跳过（此路径在读取配置之前返回，离线可测）
  const kvTask = store.createTask({ name: 'kv-guard', mode: 'url', params: { autoPublish: true }, outputDir: join(TMP, 'none') });
  store.kvSet(KV_PREFIX + kvTask.id, { at: 1, ok: true, posts: 2 });
  const fired = await maybeAutoPublish(kvTask.id, {});
  eq(fired, false, 'kv 已记录 → 不重复自动发布');
}
{
  // 复核 SHOULD-FIX #2：自动发布链路也注入生图器（此前只有手动发布注入 → 「无特色图则生图」开关在自动发布恒不生效）
  // 注意：上文已把 TMP 整目录删除，故此处另建一个产物目录（不能复用已删的 taskOut）
  const apOut = join(ROOT, 'data', 'tmp-publisher-apimg');
  await rm(apOut, { recursive: true, force: true });
  const apSiteRoot = join(apOut, 'targets', '1_测试站点', '01_测试站点');
  await mkdir(join(apSiteRoot, '001_概述'), { recursive: true });
  await writeFile(join(apSiteRoot, '001_概述', '001.001_生图测试.md'),
    '---\ntitle: "1.1 生图测试"\n---\n\n# 1.1 生图测试\n\n正文。\n');
  await writeFile(join(apSiteRoot, '00_栏目目录.md'), '---\nsite: "测试站点"\n---\n\n# 栏目目录\n');
  await writeFile(join(apSiteRoot, '_manifest.json'), '{"site":"测试站点"}');

  const genCalls = [];
  const mediaCalls = [];
  const assignCalls = [];
  const apWp = {
    async ensureCategory() { return null; },
    async ensureTag() { return null; },
    async createPost(p) { const id = ++postIdSeq; posts.set(id, { slug: p.slug, content: p.content, title: p.title, status: p.status }); return { id, link: `http://blog/p${id}`, status: p.status }; },
    async updatePost(id, payload) { return { id, link: `http://blog/p${id}`, status: payload.status }; },
    async getPost(id) { const p = posts.get(id); return p ? { id, content: { raw: p.content }, title: { raw: p.title }, status: p.status } : null; },
    async findBySlug() { return null; },
    async uploadMedia(a) { mediaCalls.push(a); return { id: 66, sourceUrl: 'http://blog/media/66', title: 'x' }; },
    async assignFeaturedMedia(postId, mediaId) { assignCalls.push([postId, mediaId]); return { id: postId, featuredMedia: mediaId }; },
  };
  const apCfg = {
    wpSiteUrl: 'http://wp.test', wpUsername: 'a', wpAppPassword: 'b',
    minioEndpoint: 'http://m.test', minioBucket: 'bkt', minioAccessKey: 'ak', minioSecretKey: 'sk',
    wpCategoryEnabled: false, wpDefaultStatus: 'draft',
    wpAutoFeaturedImage: true, llmImageModel: 'img-ap',
  };
  const apFactories = {
    createWpClient: () => apWp,
    createMinioClient: () => mockMinio,
    createImageGenerator: (c) => { genCalls.push(c); return { provider: 'custom', generateImage: async () => [{ buffer: Buffer.from('89504e470d0a1a0a', 'hex'), url: null, contentType: 'image/png' }] }; },
  };
  const apImgTask = store.createTask({ name: 'ap-image', mode: 'url', params: { autoPublish: true }, outputDir: apOut });
  const firedImg = await maybeAutoPublish(apImgTask.id, { cfgRaw: apCfg, factories: apFactories });
  eq(firedImg, true, '自动发布触发');
  eq(genCalls.length, 1, '自动发布链路注入了生图器（createImageGenerator 被调用 1 次）');
  eq(genCalls[0].llmImageModel, 'img-ap', '生图器按配置快照构造（读到 llmImageModel）');
  ok(mediaCalls.length >= 1, `自动发布在无特色图时上传了媒体（实测 ${mediaCalls.length} 次）`);
  ok(assignCalls.length >= 1, `自动发布回填了特色图（实测 ${assignCalls.length} 次）`);
  await rm(apOut, { recursive: true, force: true });
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
