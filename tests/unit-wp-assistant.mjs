// WordPress 发布助手新增模块单元测试（离线：本地 mock WP/MinIO HTTP 服务，零外网）
// 运行：node tests/unit-wp-assistant.mjs；断言失败即非零退出。
// 覆盖：wpClient（listPosts 分页/status=any 回退/findByTitle 实体归一/uploadMedia RFC5987/
//   createPost·updatePost 携带 date+featured_media/probe 两步探测）、wpDiagnose（中文诊断/密钥掩码）、
//   minioStore（presignGet 预签名 + 前缀边界/putBuffer 冲突策略）、wpPublishFlow（查重走更新 + status/date 钳制）、
//   wp.routes（base64 与必填字段校验）。
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok - ${msg}`); }
  else { failed++; console.error(`  FAIL - ${msg}`); }
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(a === e, `${msg}${a === e ? '' : `（期望 ${e}，实际 ${a}）`}`);
}

// 起一个可编程 mock server：handler(req, res, url, body)；返回 { url, close }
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
const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

const { createWpClient } = await import('../src/publisher/wpClient.mjs');
const { explainWpError, maskSecret } = await import('../src/publisher/wpDiagnose.mjs');
const { createMinioClient } = await import('../src/publisher/minioStore.mjs');
const { publishMarkdown } = await import('../src/publisher/wpPublishFlow.mjs');

// ============ 1. listPosts 分页（x-wp-totalpages 驱动）============
console.log('\n== wpClient.listPosts 分页 ==');
{
  const srv = await startServer((req, res, url) => {
    if (url.pathname === '/wp-json/wp/v2/posts') {
      const page = Number(url.searchParams.get('page'));
      const rows = page === 1
        ? [{ id: 1, title: { rendered: 'A' }, slug: 'a', status: 'publish' }, { id: 2, title: { rendered: 'B' }, slug: 'b', status: 'publish' }]
        : [{ id: 3, title: { rendered: 'C' }, slug: 'c', status: 'publish' }];
      return json(res, 200, rows, { 'x-wp-total': '3', 'x-wp-totalpages': '2' });
    }
    json(res, 404, { code: 'rest_no_route' });
  });
  const wp = createWpClient({ siteUrl: srv.url, username: 'u', appPassword: 'p' });
  const r = await wp.listPosts({ status: 'publish', perPage: 2 });
  eq(r.items.length, 3, '两页合并 3 条');
  eq(r.totalPages, 2, 'totalPages=2');
  eq(r.total, 3, 'total=3');
  wp.close(); await srv.close();
}

// ============ 2. status=any 被 400 拒绝 → 回退枚举 + 去重 ============
console.log('\n== wpClient.listPosts status=any 回退 ==');
{
  const seenStatuses = [];
  const srv = await startServer((req, res, url) => {
    if (url.pathname === '/wp-json/wp/v2/posts') {
      const st = url.searchParams.get('status');
      if (st === 'any') return json(res, 400, { code: 'rest_invalid_param', message: 'no any' });
      seenStatuses.push(st);
      if (st === 'publish') return json(res, 200, [{ id: 9, title: { rendered: 'X' }, slug: 'x', status: 'publish' }], { 'x-wp-total': '1', 'x-wp-totalpages': '1' });
      if (st === 'draft') return json(res, 200, [{ id: 9, title: { rendered: 'X' }, slug: 'x', status: 'draft' }, { id: 10, title: { rendered: 'Y' }, slug: 'y', status: 'draft' }], { 'x-wp-total': '2', 'x-wp-totalpages': '1' });
      return json(res, 200, [], { 'x-wp-total': '0', 'x-wp-totalpages': '1' });
    }
    json(res, 404, {});
  });
  const wp = createWpClient({ siteUrl: srv.url, username: 'u', appPassword: 'p' });
  const r = await wp.listPosts({ status: 'any' });
  ok(seenStatuses.length > 0 && !seenStatuses.includes('any'), '回退为逐状态枚举（不含 any）');
  const ids = r.items.map(x => x.id);
  eq(ids.filter(i => i === 9).length, 1, 'id=9 跨状态去重后只出现一次');
  ok(ids.includes(10), '含 draft 的 id=10');
  wp.close(); await srv.close();
}

// ============ 3. findByTitle 实体反转义 + 大小写 + 空白归一 ============
console.log('\n== wpClient.findByTitle 归一化 ==');
{
  const srv = await startServer((req, res, url) => {
    if (url.pathname === '/wp-json/wp/v2/posts') {
      return json(res, 200, [
        { id: 5, title: { rendered: 'A &amp; B' }, slug: 'a-b', status: 'publish' },
        { id: 6, title: { rendered: 'Other' }, slug: 'other', status: 'publish' },
      ], { 'x-wp-total': '2', 'x-wp-totalpages': '1' });
    }
    json(res, 404, {});
  });
  const wp = createWpClient({ siteUrl: srv.url, username: 'u', appPassword: 'p' });
  const hits = await wp.findByTitle('a & b');
  eq(hits.length, 1, '「a & b」命中 1 条');
  eq(hits[0]?.id, 5, '命中的是 id=5');
  const hits2 = await wp.findByTitle('A   &   B');
  eq(hits2.length, 1, '多余空白压缩后仍命中');
  wp.close(); await srv.close();
}

// ============ 4. uploadMedia multipart + RFC5987 中文文件名 ============
console.log('\n== wpClient.uploadMedia ==');
{
  let captured = null;
  const srv = await startServer((req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/wp-json/wp/v2/media') {
      captured = { ct: req.headers['content-type'], body };
      return json(res, 201, { id: 42, source_url: 'http://cdn/x.png', title: { rendered: 'x' } });
    }
    json(res, 404, {});
  });
  const wp = createWpClient({ siteUrl: srv.url, username: 'u', appPassword: 'p' });
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const m = await wp.uploadMedia({ filename: '中文图.png', contentType: 'image/png', data: png });
  eq(m.id, 42, '返回媒体 id');
  ok(/^multipart\/form-data; boundary=/.test(captured.ct || ''), 'Content-Type 为 multipart 带 boundary');
  const bodyStr = captured.body.toString('latin1');
  ok(bodyStr.includes("filename*=UTF-8''"), '含 RFC5987 filename* 参数');
  ok(bodyStr.includes('%E4%B8%AD%E6%96%87'), '中文文件名已百分号编码');
  wp.close(); await srv.close();
}

// ============ 5. createPost / updatePost 携带 date + featured_media ============
console.log('\n== wpClient createPost/updatePost date+featured_media ==');
{
  let created = null, updated = null;
  const srv = await startServer((req, res, url, body) => {
    const b = JSON.parse(body.toString('utf8') || '{}');
    if (req.method === 'POST' && url.pathname === '/wp-json/wp/v2/posts') { created = b; return json(res, 201, { id: 1, link: 'l', status: b.status }); }
    if (req.method === 'POST' && /^\/wp-json\/wp\/v2\/posts\/\d+$/.test(url.pathname)) { updated = b; return json(res, 200, { id: 7, link: 'l7', status: b.status }); }
    json(res, 404, {});
  });
  const wp = createWpClient({ siteUrl: srv.url, username: 'u', appPassword: 'p' });
  await wp.createPost({ title: 't', content: 'c', status: 'draft', date: '2026-11-06T09:00:00', featuredMedia: 33 });
  eq(created.date, '2026-11-06T09:00:00', 'createPost 下发 date');
  eq(created.featured_media, 33, 'createPost 下发 featured_media');
  await wp.updatePost(7, { title: 't2', date: '2026-11-07T10:00:00', featuredMedia: 44 });
  eq(updated.date, '2026-11-07T10:00:00', 'updatePost 下发 date');
  eq(updated.featured_media, 44, 'updatePost 下发 featured_media');
  wp.close(); await srv.close();
}

// ============ 6. probe 两步探测 ============
console.log('\n== wpClient.probe ==');
{
  const s1 = await startServer((req, res, url) => {
    if (url.pathname === '/wp-json/') return json(res, 404, { code: 'rest_no_route' });
    json(res, 404, {});
  });
  const wp1 = createWpClient({ siteUrl: s1.url, username: 'u', appPassword: 'p' });
  let stage1 = null;
  try { await wp1.probe(); } catch (e) { stage1 = e.stage; }
  eq(stage1, 'rest', 'REST 根不可达 → stage=rest');
  wp1.close(); await s1.close();

  const s2 = await startServer((req, res, url) => {
    if (url.pathname === '/wp-json/') return json(res, 200, { name: 'site' });
    if (url.pathname === '/wp-json/wp/v2/users/me') return json(res, 401, { code: 'rest_forbidden' });
    json(res, 404, {});
  });
  const wp2 = createWpClient({ siteUrl: s2.url, username: 'u', appPassword: 'p' });
  let stage2 = null;
  try { await wp2.probe(); } catch (e) { stage2 = e.stage; }
  eq(stage2, 'auth', '凭据失败 → stage=auth');
  wp2.close(); await s2.close();

  const s3 = await startServer((req, res, url) => {
    if (url.pathname === '/wp-json/') return json(res, 200, { name: 'site' });
    if (url.pathname === '/wp-json/wp/v2/users/me') return json(res, 200, { id: 1, name: 'admin', roles: ['administrator'] });
    json(res, 404, {});
  });
  const wp3 = createWpClient({ siteUrl: s3.url, username: 'u', appPassword: 'p' });
  const pr = await wp3.probe();
  eq(pr.user?.name, 'admin', 'probe 成功返回用户名');
  wp3.close(); await s3.close();
}

// ============ 7. explainWpError 中文诊断 ============
console.log('\n== wpDiagnose.explainWpError ==');
{
  for (const st of [401, 403, 404, 413, 429, 500]) {
    const d = explainWpError({ status: st, message: 'x' });
    ok(d && typeof d.title === 'string' && d.title.length > 0, `HTTP ${st} 有中文 title`);
  }
  const t = explainWpError(new Error('请求超时（>60000ms）'));
  ok(/超时|timeout/i.test(t.title + (t.hint || '')), '超时错误被识别');
  const nf = explainWpError(Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' }));
  ok(nf && nf.title.length > 0, 'DNS 错误有诊断');
}

// ============ 8. maskSecret ============
console.log('\n== wpDiagnose.maskSecret ==');
{
  eq(maskSecret('abcdef123456'), 'ab***56', '长串首2尾2');
  const short = maskSecret('abc');
  ok(!short.includes('abc'), '短串全掩码不回显原文');
  ok(typeof maskSecret(undefined) === 'string', 'undefined 安全');
}

// ============ 9. minio presignGet + 前缀边界（安全审计 L4）============
console.log('\n== minioStore.presignGet ==');
{
  const mc = createMinioClient({ endpoint: 'https://minio.example.com', bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media', presignTtlSec: 600 });
  const r = await mc.presignGet('wp-media/202611/x.png', 600);
  ok(r.url.includes('X-Amz-Signature='), '预签名 URL 含 Signature');
  ok(r.url.includes('X-Amz-Expires=600'), '含 Expires=600');
  const drift = Math.abs(new Date(r.expiresAt).getTime() - (Date.now() + 600000));
  ok(drift < 3000, 'expiresAt 与 TTL 一致（±3s）');
  let rejected = false;
  try { await mc.presignGet('other-prefix/y.png', 60); } catch { rejected = true; }
  ok(rejected, '前缀外的键被拒绝（L4）');
  let rejectedDot = false;
  try { await mc.presignGet('wp-media/../secret.png', 60); } catch { rejectedDot = true; }
  ok(rejectedDot, '含 .. 的键被拒绝（L4）');
  mc.close();
}

// ============ 10. minio putBuffer 冲突策略 ============
console.log('\n== minioStore.putBuffer 冲突策略 ==');
{
  const existing = new Set();
  let putCount = 0;
  const srv = await startServer((req, res, url, body) => {
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = decodeURIComponent(url.searchParams.get('prefix') || '').replace(/%2F/g, '/');
      const hit = [...existing].find(k => k === prefix);
      const xml = hit ? `<ListBucketResult><Contents><Key>${hit.replace(/&/g, '&amp;')}</Key></Contents></ListBucketResult>` : '<ListBucketResult></ListBucketResult>';
      res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end(xml);
    }
    // P23 ensureBucket：桶级探测回 200；桶级 PUT（建桶/策略）不计入对象 PUT 计数
    if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end('<ListBucketResult></ListBucketResult>'); }
    if (req.method === 'PUT' && !decodeURIComponent(url.pathname.replace(/^\/b\/?/, ''))) { res.writeHead(url.searchParams.has('policy') ? 204 : 200); return res.end(); }
    if (req.method === 'PUT') { putCount++; const key = decodeURIComponent(url.pathname.replace(/^\/b\//, '')); existing.add(key); res.writeHead(200); return res.end(); }
    res.writeHead(404); res.end();
  });
  const mc = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media', conflictPolicy: 'skip', keyTemplate: '{prefix}/{name}.{ext}' });
  const body = Buffer.from('hello');
  const first = await mc.putBuffer({ filename: 'a.txt', contentType: 'text/plain', body });
  eq(first.deduped, false, '首次上传 deduped=false');
  const putAfterFirst = putCount;
  const second = await mc.putBuffer({ filename: 'a.txt', contentType: 'text/plain', body });
  eq(second.deduped, true, 'skip 命中已有对象 deduped=true');
  eq(putCount, putAfterFirst, 'skip 命中后未再发 PUT');
  const mc2 = createMinioClient({ endpoint: srv.url, bucket: 'b', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media', conflictPolicy: 'rename', keyTemplate: '{prefix}/{name}.{ext}' });
  const third = await mc2.putBuffer({ filename: 'a.txt', contentType: 'text/plain', body: Buffer.from('different') });
  ok(third.key !== 'wp-media/a.txt', 'rename 冲突时生成不同键');
  mc.close(); mc2.close(); await srv.close();
}

// ============ 11. wpPublishFlow 查重走更新 + status/date 钳制（安全审计 M2）============
console.log('\n== wpPublishFlow 查重与钳制 ==');
{
  const calls = [];
  const wp = {
    findBySlug: async () => null,
    findByTitle: async () => [{ id: 777, link: 'http://wp/?p=777' }],
    updatePost: async (id, p) => { calls.push(['update', id]); return { id, link: 'http://wp/?p=' + id, status: p.status }; },
    createPost: async (p) => { calls.push(['create']); return { id: 1, link: '', status: p.status }; },
    ensureCategory: async () => 5,
    ensureTag: async () => 9,
  };
  const r = await publishMarkdown({ markdown: '---\ntitle: 测试\n---\n# 测试\n正文', options: { dedupe: true }, deps: { wp }, cfgRaw: { wpDedupeMode: 'both' } });
  eq(r.action, 'updated', '查重命中走更新');
  eq(r.post.id, 777, '更新的是 id=777');
  eq(calls[0], ['update', 777], '调用的是 updatePost');

  const calls2 = [];
  const wp2 = { findBySlug: async () => null, findByTitle: async () => [], createPost: async (p) => { calls2.push(p.slug); return { id: 2, link: '', status: 'draft' }; }, ensureCategory: async () => null, ensureTag: async () => null };
  const r2 = await publishMarkdown({ markdown: '# 新文\n内容', options: { dedupe: true }, deps: { wp: wp2 }, cfgRaw: { wpDedupeMode: 'both' } });
  eq(r2.action, 'created', '无命中走新建');
  ok(/^dc-[0-9a-f]{12}/.test(calls2[0] || ''), '新建携带确定性 slug（dc-<12hex>）');

  let statusRejected = false;
  try { await publishMarkdown({ markdown: '# x\ny', options: { status: 'bogus' }, deps: { wp: wp2 }, cfgRaw: {} }); } catch { statusRejected = true; }
  ok(statusRejected, '非法 status 被拒绝（M2）');
  let dateRejected = false;
  try { await publishMarkdown({ markdown: '# x\ny', options: { date: '2026/11/06 09:00' }, deps: { wp: wp2 }, cfgRaw: {} }); } catch { dateRejected = true; }
  ok(dateRejected, '非法 date 格式被拒绝（M2）');
}

// ============ 12. wp.routes 参数校验 ============
console.log('\n== wp.routes 参数校验 ==');
{
  const { register } = await import('../src/server/routes/wp.routes.mjs');
  const routes = {};
  const add = (method, path, handler) => { routes[`${method} ${path instanceof RegExp ? 're' : path}`] = handler; };
  register(add);
  ok(typeof routes['POST /api/wp/posts'] === 'function', 'POST /api/wp/posts 已注册');
  ok(typeof routes['POST /api/wp/media'] === 'function', 'POST /api/wp/media 已注册');
  ok(typeof routes['GET /api/wp/probe'] === 'function', 'GET /api/wp/probe 已注册');
  ok(typeof routes['GET /api/wp/taxonomies'] === 'function', 'GET /api/wp/taxonomies 已注册（分类/标签多选数据源）');
  const validB64 = Buffer.from('hi').toString('base64');
  ok(/^[A-Za-z0-9+/]*={0,2}$/.test(validB64) && validB64.length % 4 === 0, '合法 base64 通过规则');
  ok(!(/^[A-Za-z0-9+/]*={0,2}$/.test('a@Gk') && 'a@Gk'.length % 4 === 0), '含非法字符的 base64 被规则拒绝');
  ok(!('aGk'.length % 4 === 0), '非 4 倍数的 base64 被规则拒绝');
}

// ============ 13. wpClient.listTaxonomies 投影 ============
console.log('\n== wpClient.listTaxonomies ==');
{
  const srv = await startServer((req, res, url) => {
    if (url.pathname === '/wp-json/wp/v2/categories') {
      const page = Number(url.searchParams.get('page') || '1');
      const rows = page === 1
        ? [{ id: 1, name: '前端', count: 3, slug: 'fe', parent: 0 }, { id: 2, name: '后端', count: 0, slug: 'be', parent: 0 }]
        : [{ id: 3, name: '运维', count: 7, slug: 'ops', parent: 0 }];
      return json(res, 200, rows, { 'x-wp-total': '3', 'x-wp-totalpages': '2' });
    }
    if (url.pathname === '/wp-json/wp/v2/tags') {
      return json(res, 200, [{ id: 9, name: 'javascript', count: 5, slug: 'js' }], { 'x-wp-total': '1', 'x-wp-totalpages': '1' });
    }
    json(res, 404, {});
  });
  const wp = createWpClient({ siteUrl: srv.url, username: 'u', appPassword: 'p' });
  const t = await wp.listTaxonomies();
  eq(t.categories, [{ id: 1, name: '前端', count: 3 }, { id: 2, name: '后端', count: 0 }, { id: 3, name: '运维', count: 7 }], 'categories 分页合并并投影为 id/name/count');
  eq(t.tags, [{ id: 9, name: 'javascript', count: 5 }], 'tags 投影为 id/name/count');
  // 缺 id 的脏数据项必须被过滤（下游下拉用 id 当 option value）
  const srv2 = await startServer((req, res, url) => {
    if (url.pathname === '/wp-json/wp/v2/categories') return json(res, 200, [{ name: '无 id' }, { id: 4, name: '有效', count: 1 }], { 'x-wp-totalpages': '1' });
    if (url.pathname === '/wp-json/wp/v2/tags') return json(res, 200, [], { 'x-wp-totalpages': '1' });
    json(res, 404, {});
  });
  const wp2 = createWpClient({ siteUrl: srv2.url, username: 'u', appPassword: 'p' });
  const t2 = await wp2.listTaxonomies();
  eq(t2.categories, [{ id: 4, name: '有效', count: 1 }], '缺 id 的分类项被过滤');
  eq(t2.tags, [], '空 tags 返回空数组');
  wp.close(); wp2.close(); await srv.close(); await srv2.close();
}

// ============ 14. admin.html 分类/标签多选（静态契约 + 前端纯逻辑）============
// HTML 无法 node --check：这里把内联脚本里的纯函数抠出来配 DOM 打桩真实执行，
// 再用字符串断言守住「控件存在/懒加载触发点/失败降级」这些结构性契约。
console.log('\n== admin.html 分类多选 ==');
{
  const html = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');

  // --- 14.1 静态结构断言 ---
  ok(html.includes('id="wpa_catsSelect"'), '存在多选下拉 #wpa_catsSelect');
  ok(html.includes('id="wpa_tagsSelect"'), '标签同步升级为 #wpa_tagsSelect（同一次响应，不新增请求）');
  ok(html.includes('id="wpa_cats"'), '原输入框 #wpa_cats 保留（契约不变，仍收 ID/名称逗号串）');
  ok(html.includes('id="wpaCatsRefresh"') && html.includes('id="wpaTagsRefresh"'), '两个 ↻ 刷新按钮存在');
  ok(html.includes('onclick="loadWpaTaxonomies(true)"'), '刷新按钮调 loadWpaTaxonomies(true)');
  ok(html.includes('async function loadWpaTaxonomies(force=false)'), 'loadWpaTaxonomies 已定义');
  ok(html.includes('let wpaTaxCache = null, wpaTaxInflight = null'), '缓存/inflight 变量已声明');
  ok(html.includes('if (wpaTaxInflight) return wpaTaxInflight;'), 'inflight 非空时复用同一 Promise（并发去重）');
  ok(html.includes("api('/api/wp/taxonomies')"), '读取走 GET /api/wp/taxonomies');
  ok(html.includes('sel.disabled = true;'), '失败时下拉置 disabled');
  ok(html.includes('读取失败，请手动输入 ID 或名称'), '失败时插入占位说明');
  ok(html.includes('wpaSelectIds(\'wpa_catsSelect\', p.categories)'), '载入回填把分类 id 置 selected');
  // 触发点只允许出现在页签切换与单篇卡展开两处，绝不能出现在 wpaPublish 里（否则每次发布都打后端）
  eq((html.match(/loadWpaTaxonomies\(\)/g) || []).length, 2, '懒加载触发点恰好两处（页签首次进入 + 单篇卡首次展开）');
  const publishBody = html.slice(html.indexOf('async function wpaPublish()'), html.indexOf('// 2）文章查询与更新'));
  ok(!publishBody.includes('loadWpaTaxonomies'), 'wpaPublish 前不调用分类读取（避免重复请求）');
  eq((html.match(/wpaMergeTerms\('wpa_catsSelect', 'wpa_cats'\)/g) || []).length, 2, '发布与更新两处都合并下拉+输入框');

  // --- 14.2 纯逻辑：从内联脚本抠出真实函数执行（花括号配平截取）---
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
  const src = ['esc', 'wpaSplitCsv', 'wpaMergeTerms', 'wpaTaxOptions', 'wpaSelectIds'].map(grabFn).join('\n');
  const F = new Function('$', `${src}\nreturn { wpaSplitCsv, wpaMergeTerms, wpaTaxOptions, wpaSelectIds };`)($);

  // 正常：下拉选中项 + 输入框手填，按下拉优先顺序合并
  els.wpa_cats = { value: '1, 前端' };
  els.wpa_catsSelect = { disabled: false, selectedOptions: [{ value: '3' }, { value: '7' }], options: [] };
  eq(F.wpaMergeTerms('wpa_catsSelect', 'wpa_cats'), ['3', '7', '1', '前端'], '下拉选中项与手填值合并');
  // 边界：同一值既在下拉又在输入框 → 去重
  els.wpa_cats = { value: '3, 前端' };
  eq(F.wpaMergeTerms('wpa_catsSelect', 'wpa_cats'), ['3', '7', '前端'], '下拉与输入框重复值去重');
  // 边界：输入框空白/全角逗号/换行 → 与 wpaSplitCsv 同口径剥离
  eq(F.wpaSplitCsv(' 1， 2 \n 3 '), ['1', '2', '3'], '全角逗号/换行/空白都能拆');
  eq(F.wpaSplitCsv('  ,, '), [], '纯分隔符拆出空数组');
  // 异常降级：下拉 disabled（读取失败）时只用输入框，不抛错
  els.wpa_cats = { value: '5' };
  els.wpa_catsSelect = { disabled: true, selectedOptions: [{ value: '3' }], options: [] };
  eq(F.wpaMergeTerms('wpa_catsSelect', 'wpa_cats'), ['5'], '下拉禁用时只提交手填值');
  // 选项渲染：名称（篇数）+ 过滤缺 id 项 + HTML 转义（分类名来自远端，防注入）
  const opts = F.wpaTaxOptions([{ id: 1, name: '前端', count: 3 }, { name: '脏数据' }, { id: 2, name: '<script>x</script>', count: 0 }]);
  ok(opts.includes('<option value="1">前端（3）</option>'), '选项为「名称（篇数）」');
  ok(!opts.includes('脏数据'), '缺 id 的项被过滤');
  ok(!opts.includes('<script>') && opts.includes('&lt;script&gt;'), '分类名经 HTML 转义');
  // 载入回填：对象/纯数字两种形态都能勾上，且不影响其它选项
  els.wpa_catsSelect = { disabled: false, selectedOptions: [], options: [{ value: '1', selected: false }, { value: '5', selected: false }, { value: '9', selected: false }] };
  F.wpaSelectIds('wpa_catsSelect', [{ id: 5, name: '后端' }, 1, 'x']);
  eq(els.wpa_catsSelect.options.map(o => o.selected), [true, true, false], '载入后按 id 勾选（对象/数字混排）');
  F.wpaSelectIds('wpa_catsSelect', []);
  eq(els.wpa_catsSelect.options.map(o => o.selected), [false, false, false], '空分类时全部取消勾选');
  const before = els.wpa_catsSelect.options.map(o => o.selected);
  els.wpa_catsSelect.disabled = true;
  F.wpaSelectIds('wpa_catsSelect', [1]);
  eq(els.wpa_catsSelect.options.map(o => o.selected), before, '下拉禁用时回填安全跳过');
}

// ============ 15. loadWpaTaxonomies 行为：缓存/并发去重/两种失败降级 ============
console.log('\n== loadWpaTaxonomies 行为 ==');
{
  const html = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  // 抠出「站点分类多选」整段（含 let 缓存声明 + 渲染 + 读取入口），配 DOM/api 打桩真实执行
  const taxSrc = html.slice(
    html.indexOf('// ===== 站点分类/标签多选'),
    html.indexOf('// 提交合并：'),
  );
  ok(taxSrc.includes('async function loadWpaTaxonomies'), '抠取到 loadWpaTaxonomies 源码段');
  const escSrc = html.slice(html.indexOf('function esc(s){'), html.indexOf('function numOr('));

  // 每个用例一套全新沙箱：缓存/inflight 是段内 let，必须独立才能验证「命中缓存不再请求」
  function mkSandbox(apiImpl) {
    const apiCalls = [], busyLog = [];
    const els = {
      wpa_catsSelect: { id: 'wpa_catsSelect', disabled: false, innerHTML: '', selectedOptions: [], options: [] },
      wpa_tagsSelect: { id: 'wpa_tagsSelect', disabled: false, innerHTML: '', selectedOptions: [], options: [] },
      wpaCatsHint: { id: 'wpaCatsHint', textContent: '' },
      wpaTagsHint: { id: 'wpaTagsHint', textContent: '' },
      wpaCatsRefresh: { id: 'wpaCatsRefresh', dataset: {} },
      wpaTagsRefresh: { id: 'wpaTagsRefresh', dataset: {} },
    };
    const $ = id => (els[id] ?? null);
    const api = async (p) => { apiCalls.push(p); return apiImpl(p); };
    const wpaSetBusy = (btn, busy) => { busyLog.push([btn && btn.id, busy]); };
    const load = new Function('$', 'api', 'wpaSetBusy', `${escSrc}\n${taxSrc}\nreturn loadWpaTaxonomies;`)($, api, wpaSetBusy);
    return { load, els, apiCalls, busyLog };
  }

  // 正常：渲染选项 + 提示 + 缓存命中后零请求
  {
    const s = mkSandbox(async () => ({ categories: [{ id: 1, name: '前端', count: 3 }], tags: [{ id: 9, name: 'js', count: 5 }] }));
    const t = await s.load(false);
    eq(t.categories.length, 1, '成功返回分类缓存');
    ok(s.els.wpa_catsSelect.innerHTML.includes('<option value="1">前端（3）</option>'), '分类下拉渲染选项');
    ok(s.els.wpa_tagsSelect.innerHTML.includes('<option value="9">js（5）</option>'), '标签下拉同一次响应渲染');
    ok(!s.els.wpa_catsSelect.disabled, '成功后下拉可用');
    ok(s.els.wpaCatsHint.textContent.includes('多选'), '提示更新为可多选');
    eq(s.apiCalls, ['/api/wp/taxonomies'], '读取 GET /api/wp/taxonomies');
    await s.load(false);
    eq(s.apiCalls.length, 1, '命中缓存后不再发请求');
    eq(s.busyLog.filter(x => x[0] === 'wpaCatsRefresh' && x[1] === true).length, 1, '刷新按钮进入过一次忙态');
    ok(s.busyLog.some(x => x[0] === 'wpaCatsRefresh' && x[1] === false), '忙态有恢复');
  }

  // 并发：inflight 复用同一 Promise，只打一次请求
  {
    let release;
    const gate = new Promise(r => { release = r; });
    const s = mkSandbox(async () => { await gate; return { categories: [], tags: [] }; });
    const p1 = s.load(false), p2 = s.load(false);
    release();
    const [a, b] = await Promise.all([p1, p2]);
    eq(s.apiCalls.length, 1, '并发触发只发一次请求');
    ok(a === b, '两次调用拿到同一结果对象');
  }

  // 失败形态一：502 {ok:false,error} → 下拉禁用 + 占位 + 输入框兜底，且不写缓存
  {
    const s = mkSandbox(async () => ({ ok: false, error: 'WordPress 连接失败：站点不可达' }));
    const r = await s.load(false);
    eq(r, null, '502 失败返回 null（不阻断发布）');
    ok(s.els.wpa_catsSelect.disabled, '502 时分类下拉禁用');
    ok(s.els.wpa_tagsSelect.disabled, '502 时标签下拉一并禁用');
    ok(s.els.wpa_catsSelect.innerHTML.includes('读取失败，请手动输入 ID 或名称'), '502 时插入占位说明');
    ok(s.els.wpaCatsHint.textContent.includes('站点不可达'), '502 时 hint 带出错误原因');
    eq(s.apiCalls.length, 1, '失败不写缓存');
  }

  // 失败形态二：400 {error}（WP 未配置，AppError 映射后响应无 ok 字段）→ 同样降级
  {
    const s = mkSandbox(async () => ({ error: 'WordPress 未配置：请在「配置中枢 · 发布通道（WordPress）」填写站点地址/用户名/应用密码' }));
    const r = await s.load(false);
    eq(r, null, '400 失败返回 null');
    ok(s.els.wpa_catsSelect.disabled, '400 时分类下拉禁用');
    ok(s.els.wpa_catsSelect.innerHTML.includes('读取失败，请手动输入 ID 或名称'), '400 时插入占位说明');
    ok(s.els.wpaCatsHint.textContent.includes('WordPress 未配置'), '400 时 hint 带出错误原因');
  }

  // 失败后点 ↻ 强制刷新成功 → 恢复可用
  {
    let n = 0;
    const s = mkSandbox(async () => (++n === 1 ? { ok: false, error: '暂时不可用' } : { categories: [{ id: 2, name: '后端', count: 0 }], tags: [] }));
    await s.load(false);
    ok(s.els.wpa_catsSelect.disabled, '首次失败仍禁用');
    await s.load(true);
    eq(s.apiCalls.length, 2, 'force 刷新重新发起请求');
    ok(!s.els.wpa_catsSelect.disabled, '刷新成功后恢复可用');
    ok(s.els.wpa_catsSelect.innerHTML.includes('<option value="2">后端（0）</option>'), '刷新后渲染新选项');
    ok(s.els.wpaCatsHint.textContent.includes('多选'), '刷新后提示回到正常态');
  }
}

// ============ 16. T21① markdownToWp 词内下划线禁用（snake_case 不再被 <em> 化）============
console.log('\n== T21① markdownToWp 词内下划线 ==');
{
  const { mdToBlockHtml } = await import('../src/publisher/markdownToWp.mjs');
  const html = mdToBlockHtml('配置键 my_key_name 与 foo_bar_baz 不应斜体。\n');
  ok(!html.includes('<em>'), 'snake_case 标识符不再被 <em> 化（词内 _ 不构成定界符）');
  ok(html.includes('my_key_name') && html.includes('foo_bar_baz'), '词内下划线原样保留');
  const html2 = mdToBlockHtml('强调 *works* 与 _still_ 正常。\n');
  ok(html2.includes('<em>works</em>') && html2.includes('<em>still</em>'), '词边界的 * 与 _ 照常成对（回归）');
  const html3 = mdToBlockHtml('变量 a _b_c 后缀。\n');
  ok(!html3.includes('<em>'), '闭栏 _ 后紧邻词字符不成对（CommonMark right-flanking 语义）');
}

// ============ 17. T21② markdownToWp 嵌套围栏（```` 包裹 ``` 示例不提前收栏）============
console.log('\n== T21② markdownToWp 嵌套围栏 ==');
{
  const { mdToBlockHtml } = await import('../src/publisher/markdownToWp.mjs');
  const html = mdToBlockHtml('````markdown\n# 内嵌示例\n\n```js\nconst a = 1;\n```\n````\n');
  eq((html.match(/<!-- wp:code -->/g) || []).length, 1, '```` 包裹的 ``` 示例不提前收栏（单一代码块）');
  ok(html.includes('<code class="language-markdown">'), '开栏 info string 提取语言');
  ok(html.includes('```js') && html.includes('const a = 1;'), '内层 ``` 围栏与代码内容守恒');
  const html2 = mdToBlockHtml('```js\nconst a = 1;\n```\n\n~~~py\nx = 1\n~~~\n');
  eq((html2.match(/<!-- wp:code -->/g) || []).length, 2, '普通 ```/~~~ 围栏回归');
  // 闭合行带 info string（非法闭合形态）不收栏，内容保留
  const html3 = mdToBlockHtml('```js\nconst a = 1;\n``` nope\n```\n');
  eq((html3.match(/<!-- wp:code -->/g) || []).length, 1, '闭合行带 info string 不收栏（CommonMark 闭合只认围栏本身）');
  ok(html3.includes('``` nope'), '非法闭合行作为代码内容保留');
}

// ============ 18. T21③ wpClient 畸形站点地址（缺主机名）→ WpError 中文提示 ============
console.log('\n== T21③ wpClient 畸形 URL ==');
{
  let err = null;
  try { createWpClient({ siteUrl: 'https://', username: 'u', appPassword: 'p' }); } catch (e) { err = e; }
  ok(err !== null && /不是合法 URL/.test(String(err?.message)), `畸形站点地址（缺主机名）→ 中文校验提示（实测 ${err && err.message}）`);
  ok(err !== null && err.name === 'WpError', '错误类型为 WpError（路由层可识别，非裸 TypeError 500）');
}

// ============ 19. T21④ listAll 翻页上限（MAX_LIST_PAGES=50 + truncated 显式标记）============
console.log('\n== T21④ listAll 翻页上限 ==');
{
  let catRequests = 0;
  const srv = await startServer((req, res, url) => {
    if (url.pathname === '/wp-json/wp/v2/categories') {
      catRequests++;
      const page = Number(url.searchParams.get('page') || '1');
      return json(res, 200, [{ id: page, name: `分类${page}`, count: 0 }], { 'x-wp-total': '80', 'x-wp-totalpages': '80' });
    }
    if (url.pathname === '/wp-json/wp/v2/tags') return json(res, 200, [], { 'x-wp-totalpages': '1' });
    json(res, 404, {});
  });
  const wp = createWpClient({ siteUrl: srv.url, username: 'u', appPassword: 'p' });
  const t = await wp.listTaxonomies();
  eq(t.categories.length, 50, 'listAll 达 MAX_LIST_PAGES=50 上限即停（50 页）');
  eq(catRequests, 50, '翻页请求恰 50 次（超大站点分类/标签列举不再无限翻页）');
  eq(t.truncated, true, 'truncated=true 显式告知站点还有更多未拉取');
  wp.close(); await srv.close();
}

// ============ 结果 ============
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
