// 发布助手本地图片转存（F-54）单元测试——离线：mock WP + mock MinIO HTTP 服务，零外网
// 运行：node tests/unit-wp-local-images.mjs；断言失败即非零退出。
// 覆盖（对应《需求规格-发布助手本地图片转存-V1.0-20261111》§5 验收标准）：
//   正常——本地相对图上传 MinIO 换公网直链、篇内同文件去重、跨调用内容寻址幂等；
//   边界——../ 逃逸 / UNC / 根相对 / scheme 形态不被读取、文件缺失、扩展名不支持、
//           超 20MB、超 50 张联合上限、media/none 目标记 skipped、未提供目录零处理；
//   异常——上传失败（PUT 500）保留原引用且文章照常建成；
//   纯函数——resolveImageBaseDir 沙箱矩阵（空/相对合法/绝对在内/绝对在外/.. /不存在/是文件）。
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok - ${msg}`); }
  else { failed++; console.error(`  FAIL - ${msg}`); }
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(a === e, `${msg}${a === e ? '' : `（期望 ${e}，实际 ${a}）`}`);
}

// 可编程 mock HTTP 服务：handler(req, res, url, body) → { url, close }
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
    srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(r => srv.close(r)) }));
  });
}

// MinIO mock：GET list-type=2 存在性探测 + PUT 上传；putStatus 可注入故障。
// P23 ensureBucket：桶级探测（max-keys=1 且无 list-type）按「桶已存在」回 200，桶级 PUT（建桶/策略）不计入对象 PUT 计数。
function startMinioMock({ putStatus = 200 } = {}) {
  const state = { puts: [], existing: new Set(), putStatus };
  const srv = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && !url.searchParams.has('list-type')) {
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end('<ListBucketResult></ListBucketResult>');
    }
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = decodeURIComponent(url.searchParams.get('prefix') || '').replace(/%2F/g, '/');
      const hit = [...state.existing].find(k => k === prefix);
      const xml = hit ? `<ListBucketResult><Contents><Key>${hit}</Key></Contents></ListBucketResult>` : '<ListBucketResult></ListBucketResult>';
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      return res.end(xml);
    }
    if (req.method === 'PUT' && !decodeURIComponent(url.pathname.replace(/^\/b\/?/, ''))) {
      res.writeHead(url.searchParams.has('policy') ? 204 : 200);
      return res.end();
    }
    if (req.method === 'PUT') {
      state.puts.push(decodeURIComponent(url.pathname.replace(/^\/b\//, '')));
      if (state.putStatus !== 200) { res.writeHead(state.putStatus); return res.end('<Error><Code>InternalError</Code></Error>'); }
      state.existing.add(decodeURIComponent(url.pathname.replace(/^\/b\//, '')));
      res.writeHead(200);
      return res.end();
    }
    res.writeHead(404); res.end();
  });
  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({ ...state, url: `http://127.0.0.1:${port}`, close: () => new Promise(r => srv.close(r)) });
    });
  });
}

const { publishMarkdown, resolveImageBaseDir } = await import('../src/publisher/wpPublishFlow.mjs');
const { createMinioClient } = await import('../src/publisher/minioStore.mjs');

// 1×1 透明 PNG（最小合法 PNG）
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PzWvWQAAAABJRU5ErkJggg==', 'base64');
const distinctPng = tag => Buffer.concat([TINY_PNG, Buffer.from(String(tag))]);

// WP mock（纯对象，同 unit-wp-assistant 第 11 节风格）；createPost 回传 content 供断言
function wpMock() {
  const calls = [];
  return {
    calls,
    findBySlug: async () => null,
    findByTitle: async () => [],
    createPost: async p => { calls.push({ action: 'create', content: p.content }); return { id: 101, link: 'http://wp/?p=101', status: p.status }; },
    updatePost: async (id, p) => { calls.push({ action: 'update', id }); return { id, link: '', status: p.status }; },
    ensureCategory: async () => null,
    ensureTag: async () => null,
  };
}

// fixtures：<root>/assets/{a.png,b.png,c.txt,capNN.png}、<root>/outside/e.png、<root>/sub/
async function makeFixtures({ withCap = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dc-localimg-'));
  await mkdir(join(dir, 'assets'), { recursive: true });
  await mkdir(join(dir, 'outside'), { recursive: true });
  await mkdir(join(dir, 'sub'), { recursive: true });
  await writeFile(join(dir, 'assets', 'a.png'), TINY_PNG);
  await writeFile(join(dir, 'assets', 'b.png'), distinctPng('b'));
  await writeFile(join(dir, 'c.txt'), Buffer.from('not an image'));
  await writeFile(join(dir, 'outside', 'e.png'), TINY_PNG);
  if (withCap) {
    for (let i = 0; i < 51; i++) await writeFile(join(dir, 'assets', `cap${String(i).padStart(2, '0')}.png`), distinctPng(`cap${i}`));
  }
  return dir;
}

// ============ 1. 正常：本地图上传换链 ============
console.log('\n== 1. 正常：本地图片上传 MinIO 并换链 ==');
{
  const dir = await makeFixtures();
  const srv = await startMinioMock();
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media' });
  const wp = wpMock();
  const r = await publishMarkdown({
    markdown: '# 测试文章\n\n![图A](./assets/a.png)\n\n![图B](assets/b.png)\n',
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp, minio: mc },
    cfgRaw: { wpImageTarget: 'minio', wpDedupeMode: 'off' },
  });
  const content = wp.calls[0]?.content || '';
  eq(r.images.uploaded, 2, '两张本地图均上传成功（uploaded=2）');
  eq(r.images.failed, 0, '无失败');
  eq(r.action, 'created', '文章照常创建');
  eq(r.post.id, 101, '返回 WP 文章 id');
  eq(srv.puts.length, 2, 'MinIO 侧收到 2 次 PUT（两图内容不同）');
  ok(!content.includes('./assets/a.png') && !content.includes('assets/b.png'), '正文中的本地相对引用已被替换');
  ok(/src="http:\/\/127\.0\.0\.1:\d+\/b\/wp-media\/\d{6}\/[0-9a-f]{24}\.png"/.test(content), '替换为图床公网直链（内容寻址键，含月份段）');
  ok(/alt="图A"/.test(content), 'alt 文本保留');
  mc.close(); await srv.close(); await rm(dir, { recursive: true, force: true });
}

// ============ 2. 去重：篇内同文件 + 跨调用幂等 ============
console.log('\n== 2. 去重：篇内同文件只上传一次，跨调用内容寻址幂等 ==');
{
  const dir = await makeFixtures();
  const srv = await startMinioMock();
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media' });
  const wp = wpMock();
  const r = await publishMarkdown({
    markdown: '# 同图两引\n\n![一](./assets/a.png)\n\n![二](./assets/a.png)\n',
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp, minio: mc },
    cfgRaw: { wpImageTarget: 'minio', wpDedupeMode: 'off' },
  });
  const content = wp.calls[0]?.content || '';
  eq(r.images.uploaded, 1, '同文件两处引用只计 1 次上传（缓存命中不重复计数，同批量链路 uploaded/reused 口径）');
  eq(srv.puts.length, 1, '同文件只发 1 次 PUT（篇内缓存）');
  const urls = content.match(/src="(http:\/\/[^"]+)"/g) || [];
  eq(urls.length, 2, '两处 img 均已换链');
  eq(urls[0], urls[1], '两处换成的外链相同');
  // 跨调用：新发布流程（新缓存）发同一文件 → exists 命中，不再 PUT
  const wp2 = wpMock();
  await publishMarkdown({
    markdown: '# 再发一次\n\n![三](./assets/a.png)\n',
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp: wp2, minio: mc },
    cfgRaw: { wpImageTarget: 'minio', wpDedupeMode: 'off' },
  });
  eq(srv.puts.length, 1, '跨调用同一文件不重复 PUT（内容寻址幂等）');
  mc.close(); await srv.close(); await rm(dir, { recursive: true, force: true });
}

// ============ 3. 越界三形态：不被读取，记 failed 保留原样 ============
console.log('\n== 3. 路径安全：逃逸/UNC/根相对/scheme 形态 ==');
{
  const dir = await makeFixtures();
  const srv = await startMinioMock();
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media' });
  const wp = wpMock();
  const r = await publishMarkdown({
    markdown: '# 越界\n\n![逃逸](../outside/e.png)\n\n![UNC](\\\\host\\share\\x.png)\n\n![根相](/etc/passwd)\n\n![盘符](C:\\windows\\win.ini)\n\n![正常](./assets/a.png)\n',
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp, minio: mc },
    cfgRaw: { wpImageTarget: 'minio', wpDedupeMode: 'off' },
  });
  const content = wp.calls[0]?.content || '';
  eq(r.images.failed, 2, '../ 逃逸与 UNC 各记 1 次 failed（共 2）');
  eq(r.images.uploaded, 1, '仅合法本地图上传');
  ok(r.warnings.some(w => w.includes('越出图片目录')), 'warnings 含越界告警');
  ok(content.includes('../outside/e.png'), '逃逸引用原样保留');
  ok(content.includes('/etc/passwd'), '根相对引用原样保留（scheme 前置过滤不读取）');
  ok(!content.includes('win.ini') && content.includes('src="#"'), '盘符形态被 safeUrl 中性化为 #（先于本地图步骤，比保留更安全，不读取不上传）');
  eq(srv.puts.length, 1, 'MinIO 只收到合法图 1 次 PUT（越界文件从未被读取）');
  mc.close(); await srv.close(); await rm(dir, { recursive: true, force: true });
}

// ============ 4. 坏文件：缺失 + 扩展名不支持 ============
console.log('\n== 4. 坏文件：缺失与不支持的扩展名 ==');
{
  const dir = await makeFixtures();
  const srv = await startMinioMock();
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media' });
  const wp = wpMock();
  const r = await publishMarkdown({
    markdown: '# 坏文件\n\n![缺](./assets/missing.png)\n\n![坏类型](./c.txt)\n',
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp, minio: mc },
    cfgRaw: { wpImageTarget: 'minio', wpDedupeMode: 'off' },
  });
  const content = wp.calls[0]?.content || '';
  eq(r.images.failed, 2, '缺失文件与坏扩展名各记 1 次 failed');
  eq(r.action, 'created', '单图失败不击穿整篇发布');
  ok(content.includes('./assets/missing.png') && content.includes('./c.txt'), '两个原引用均保留');
  ok(r.warnings.some(w => w.includes('missing.png') && w.includes('不存在')), 'warnings 说明文件不存在');
  ok(r.warnings.some(w => w.includes('c.txt') && w.includes('不支持的图片类型')), 'warnings 说明扩展名不支持');
  mc.close(); await srv.close(); await rm(dir, { recursive: true, force: true });
}

// ============ 5. 超 20MB 单图上限 ============
console.log('\n== 5. 单图体积上限（20MB） ==');
{
  const dir = await makeFixtures();
  await writeFile(join(dir, 'assets', 'big.png'), Buffer.alloc(20 * 1024 * 1024 + 1, 1));
  const srv = await startMinioMock();
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media' });
  const wp = wpMock();
  const r = await publishMarkdown({
    markdown: '# 大图\n\n![大](./assets/big.png)\n',
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp, minio: mc },
    cfgRaw: { wpImageTarget: 'minio', wpDedupeMode: 'off' },
  });
  eq(r.images.failed, 1, '超 20MB 记 failed');
  eq(srv.puts.length, 0, '未发起上传');
  ok(r.warnings.some(w => w.includes('big.png') && w.includes('20')), 'warnings 说明体积超限');
  eq(r.action, 'created', '文章照常发布');
  mc.close(); await srv.close(); await rm(dir, { recursive: true, force: true });
}

// ============ 6. 超 50 张联合上限 ============
console.log('\n== 6. 单篇 50 张联合上限 ==');
{
  const dir = await makeFixtures({ withCap: true });
  const refs = Array.from({ length: 51 }, (_, i) => `![图${i}](./assets/cap${String(i).padStart(2, '0')}.png)`).join('\n\n');
  const srv = await startMinioMock();
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media' });
  const wp = wpMock();
  const r = await publishMarkdown({
    markdown: `# 图多\n\n${refs}\n`,
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp, minio: mc },
    cfgRaw: { wpImageTarget: 'minio', wpDedupeMode: 'off' },
  });
  eq(r.images.uploaded, 50, '前 50 张上传');
  eq(r.images.skipped, 1, '第 51 张记 skipped');
  ok(r.warnings.some(w => w.includes('单篇上限 50')), 'warnings 说明超上限');
  eq(srv.puts.length, 50, 'MinIO 只收到 50 次 PUT');
  mc.close(); await srv.close(); await rm(dir, { recursive: true, force: true });
}

// ============ 7. media/none 目标：本地图记 skipped + 告警，不上传 ============
console.log('\n== 7. media/none 目标跳过本地图 ==');
{
  const dir = await makeFixtures();
  const srv = await startMinioMock();
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media' });
  const wp = wpMock();
  const r = await publishMarkdown({
    markdown: '# 媒体库目标\n\n![图A](./assets/a.png)\n',
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp, minio: mc },
    cfgRaw: { wpImageTarget: 'media', wpDedupeMode: 'off' },
  });
  eq(r.images.uploaded, 0, 'media 目标不上传本地图');
  eq(r.images.skipped, 1, '记 skipped=1');
  ok(r.warnings.some(w => w.includes('本地图片') && w.includes('media')), 'warnings 说明仅支持 MinIO 目标');
  eq(srv.puts.length, 0, 'MinIO 零请求');
  ok((wp.calls[0]?.content || '').includes('./assets/a.png'), '原引用保留');

  const wp2 = wpMock();
  const r2 = await publishMarkdown({
    markdown: '# 不转存\n\n![图A](./assets/a.png)\n',
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp: wp2, minio: mc },
    cfgRaw: { wpImageTarget: 'none', wpDedupeMode: 'off' },
  });
  eq(r2.images.skipped, 1, 'none 目标同样记 skipped=1');
  ok(r2.warnings.some(w => w.includes('本地图片') && w.includes('none')), 'warnings 说明目标为 none');
  mc.close(); await srv.close(); await rm(dir, { recursive: true, force: true });
}

// ============ 8. 未提供 imageBaseDir：零处理、零告警（兼容现状） ============
console.log('\n== 8. 未提供图片目录：行为同改造前 ==');
{
  const dir = await makeFixtures();
  const srv = await startMinioMock();
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media' });
  const wp = wpMock();
  const r = await publishMarkdown({
    markdown: '# 无目录\n\n![图A](./assets/a.png)\n',
    options: { uploadImages: true, dedupe: false },
    deps: { wp, minio: mc },
    cfgRaw: { wpImageTarget: 'minio', wpDedupeMode: 'off' },
  });
  eq(r.images.uploaded, 0, '不上传');
  eq(r.images.failed, 0, '无失败');
  eq(r.images.skipped, 0, '无 skipped');
  eq(r.warnings.length, 0, '零新增告警');
  ok((wp.calls[0]?.content || '').includes('./assets/a.png'), '本地引用原样保留');
  eq(srv.puts.length, 0, 'MinIO 零请求');
  mc.close(); await srv.close(); await rm(dir, { recursive: true, force: true });
}

// ============ 9. 上传失败：保留原引用，文章照常建成 ============
console.log('\n== 9. 上传失败兜底 ==');
{
  const dir = await makeFixtures();
  const srv = await startMinioMock({ putStatus: 500 });
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media' });
  const wp = wpMock();
  const r = await publishMarkdown({
    markdown: '# 上传必败\n\n![图A](./assets/a.png)\n',
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp, minio: mc },
    cfgRaw: { wpImageTarget: 'minio', wpDedupeMode: 'off' },
  });
  eq(r.images.failed, 1, '记 failed=1');
  eq(r.action, 'created', '文章仍照常发布（单图失败不击穿整篇）');
  ok(r.warnings.some(w => w.includes('a.png') && w.includes('转存失败')), 'warnings 含失败原因');
  ok((wp.calls[0]?.content || '').includes('./assets/a.png'), '原引用保留，不丢内容');
  mc.close(); await srv.close(); await rm(dir, { recursive: true, force: true });
}

// ============ 10. 非法百分号编码：单图降级 ============
console.log('\n== 10. 非法百分号编码 ==');
{
  const dir = await makeFixtures();
  const srv = await startMinioMock();
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media' });
  const wp = wpMock();
  const r = await publishMarkdown({
    markdown: '# 坏编码\n\n![坏](assets/%zz.png)\n\n![好](./assets/a.png)\n',
    options: { uploadImages: true, dedupe: false, imageBaseDir: dir },
    deps: { wp, minio: mc },
    cfgRaw: { wpImageTarget: 'minio', wpDedupeMode: 'off' },
  });
  eq(r.images.failed, 1, '非法编码记 failed=1');
  eq(r.images.uploaded, 1, '同篇合法图不受影响');
  ok(r.warnings.some(w => w.includes('%zz.png') && w.includes('百分号')), 'warnings 说明非法百分号编码');
  mc.close(); await srv.close(); await rm(dir, { recursive: true, force: true });
}

// ============ 11. resolveImageBaseDir 沙箱矩阵 ============
console.log('\n== 11. resolveImageBaseDir 矩阵 ==');
{
  const dir = await makeFixtures();
  const root = dir; // 以 fixture 根为产物根
  let r = await resolveImageBaseDir({ raw: '', outputDir: root });
  eq(r.ok, true, '空值 → ok'); eq(r.abs, null, '空值 → abs=null（不启用）');

  r = await resolveImageBaseDir({ raw: 'sub', outputDir: root });
  eq(r.ok, true, '产物根内相对目录 → ok');
  eq(r.abs, join(root, 'sub'), '解析为根下绝对路径');

  r = await resolveImageBaseDir({ raw: join(root, 'sub'), outputDir: root });
  eq(r.ok, true, '产物根内绝对路径 → ok');

  r = await resolveImageBaseDir({ raw: join(root, '..', 'escape'), outputDir: root });
  eq(r.ok, false, '.. 逃逸 → 拒绝');

  const outside = await mkdtemp(join(tmpdir(), 'dc-outside-'));
  r = await resolveImageBaseDir({ raw: outside, outputDir: root });
  eq(r.ok, false, '产物根外绝对路径 → 拒绝');
  ok((r.error || '').includes('产物根目录'), '错误文案说明不在产物根目录内');

  r = await resolveImageBaseDir({ raw: 'nope', outputDir: root });
  eq(r.ok, false, '不存在目录 → 拒绝');
  ok((r.error || '').includes('不存在'), '错误文案说明不存在');

  r = await resolveImageBaseDir({ raw: join(root, 'assets', 'a.png'), outputDir: root });
  eq(r.ok, false, '文件而非目录 → 拒绝');
  ok((r.error || '').includes('不是一个目录'), '错误文案说明不是目录');

  await rm(outside, { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
}

// ============ 12. P13 media 目标 sidecar：同图跨发布只上传一次 ============
console.log('\n== 12. P13 media sidecar：WP 媒体库防跨发布重复上传 ==');
{
  // media 目标：data:image 内联图 + options.imageSidecarDir 注入临时目录（不碰真实产物根）
  let mediaSeq = 0;
  const uploadCalls = [];
  const createdContent = [];
  const wp = {
    findBySlug: async () => null,
    findByTitle: async () => [],
    createPost: async p => { createdContent.push(p.content); return { id: 301, link: 'http://wp/?p=301', status: p.status }; },
    updatePost: async (id, p) => ({ id, link: '', status: p.status }),
    ensureCategory: async () => null,
    ensureTag: async () => null,
    uploadMedia: async a => { uploadCalls.push(a); return { id: ++mediaSeq, sourceUrl: `http://wp/media/${mediaSeq}`, title: 'x' }; },
  };
  const sidecarDir = await mkdtemp(join(tmpdir(), 'dc-sidecar-'));
  const IMG_A = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
  const IMG_B = `data:image/png;base64,${distinctPng('sidecar-b').toString('base64')}`; // hash 不同的另一张图
  const mdA = `# 同图两发\n\n![一](${IMG_A})\n`;
  const cfg = { wpImageTarget: 'media', wpDedupeMode: 'off' };
  const opts = { uploadImages: true, dedupe: false, imageSidecarDir: sidecarDir };

  // 第一次发布：无 sidecar → 全量上传
  const r1 = await publishMarkdown({ markdown: mdA, options: opts, deps: { wp }, cfgRaw: cfg });
  eq(r1.images.uploaded, 1, 'P13：首次发布上传 1 次');
  eq(r1.images.reused, 0, 'P13：首次发布零复用');
  ok(createdContent[0].includes('src="http://wp/media/1"'), 'P13：首次发布正文换链为上传媒体 sourceUrl');
  const sidecarPath = join(sidecarDir, '.images.json');
  ok(existsSync(sidecarPath), 'P13：sidecar .images.json 已落盘');
  const sc1 = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  const hashes = Object.keys(sc1.images || {});
  eq(hashes.length, 1, 'P13：sidecar 记录 1 条（sha256 → {mediaId, sourceUrl, uploadedAt}）');
  ok(!!sc1.images[hashes[0]].mediaId && !!sc1.images[hashes[0]].sourceUrl && !!sc1.images[hashes[0]].uploadedAt,
    'P13：sidecar 条目字段齐备');

  // 第二次发布同一张图：hash 未变 → 复用 sourceUrl 跳过上传
  const r2 = await publishMarkdown({ markdown: mdA, options: opts, deps: { wp }, cfgRaw: cfg });
  eq(uploadCalls.length, 1, 'P13：同图跨两次发布只 uploadMedia 一次');
  eq(r2.images.uploaded, 0, 'P13：第二次发布零上传');
  eq(r2.images.reused, 1, 'P13：第二次发布复用计数 1');
  ok(createdContent[1].includes('src="http://wp/media/1"'), 'P13：第二次发布复用同一 sourceUrl 换链');

  // 同篇内两处引用同一张【新】图：第一处上传并回写内存表，第二处命中（in-call 去重，不上传两次）
  const IMG_C = `data:image/png;base64,${distinctPng('sidecar-c').toString('base64')}`;
  const r3 = await publishMarkdown({ markdown: `# 同图两引\n\n![一](${IMG_C})\n\n![二](${IMG_C})\n`, options: opts, deps: { wp }, cfgRaw: cfg });
  eq(uploadCalls.length, 2, 'P13：新图两处引用仍只 uploadMedia 一次（sidecar in-call 去重）');
  eq(r3.images.uploaded, 1, 'P13：两处引用 uploaded=1');
  eq(r3.images.reused, 1, 'P13：两处引用 reused=1');

  // hash 变化（不同图）→ 重传并新增 sidecar 条目（累计：A、C、B 三张各一条）
  const r4 = await publishMarkdown({ markdown: `# 换图\n\n![新](${IMG_B})\n`, options: opts, deps: { wp }, cfgRaw: cfg });
  eq(uploadCalls.length, 3, 'P13：hash 变化后重传（B 未见过 → uploadMedia）');
  eq(r4.images.uploaded, 1, 'P13：新图 uploaded=1');
  const sc2 = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  eq(Object.keys(sc2.images).length, 3, 'P13：sidecar 回写后 3 条（A/C/B 各一条，hash 为键）');

  // 旧 sidecar（坏 JSON）→ 视同空表，退化为全量上传不抛错
  writeFileSync(join(sidecarDir, '.images.json'), 'not-json{{', 'utf8');
  const r5 = await publishMarkdown({ markdown: mdA, options: opts, deps: { wp }, cfgRaw: cfg });
  eq(r5.images.uploaded, 1, 'P13：坏 sidecar 视同空表（退化为全量上传，行为同改造前）');

  await rm(sidecarDir, { recursive: true, force: true });
}

// ============ 结果 ============
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
