// LLM 多供应商多模型与生图单元测试（离线：本地 mock 供应商 HTTP 服务 + mock WP，零外网）
// 运行：node tests/unit-imagegen.mjs；断言失败即非零退出。
// 覆盖：imageGen（OpenAI 兼容/MiniMax 两家适配器、url 与 base64 两种响应形态、非 2xx 安全文案、
//   models.list 模态归一、凭据缺失返回 null）、llm.routes（POST /api/llm/models 的 Key 回退与 502 收口）、
//   wpFeaturedImage + 两条发布链路接线（publishMarkdown / publishTask 的开关与零回归）。
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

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
// 假 req/res：llm.routes 的 handler 不经真实 socket 也能被直接调用（readBody 只需要 stream 语义）
function fakeReq(body) {
  const text = JSON.stringify(body);
  const s = new Readable({ read() {} });
  s.push(text); s.push(null);
  return { headers: { 'content-length': Buffer.byteLength(text) }, on: (...a) => s.on(...a), destroy: () => s.destroy() };
}
function fakeRes() {
  return { writeHead() { return this; }, end(body) { this.body = body; } };
}

// 魔数构造的合法 PNG / JPEG（imageGen 靠 sniff 判 contentType，不依赖真实图片文件）
const PNG_BUF = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('IHDR-fake-png-payload')]);
const JPG_BUF = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]), Buffer.from('jpeg-payload')]);
const PNG_B64 = PNG_BUF.toString('base64');
const JPG_B64 = JPG_BUF.toString('base64');

const { createImageGenerator, listModels, LLM_PROVIDERS } = await import('../src/publisher/imageGen.mjs');

// ============ 1. provider='sensenova' → OpenAI 兼容 /v1/images/generations ============
console.log('\n== imageGen：SenseNova（OpenAI 兼容）==');
{
  let seen = null;
  const srv = await startServer((req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/v1/images/generations') {
      seen = { auth: req.headers.authorization, url: url.pathname, body: JSON.parse(body.toString('utf8')) };
      return json(res, 200, { created: 1, data: [{ b64_json: PNG_B64 }] });
    }
    json(res, 404, { error: 'no route' });
  });
  const gen = createImageGenerator({ provider: 'sensenova', baseUrl: `${srv.url}/v1`, apiKey: 'sk-sense-123456' });
  ok(gen && gen.provider === 'sensenova', 'createImageGenerator 返回 sensenova 生图器');
  const out = await gen.generateImage({ model: 'image-model-1', prompt: '测试标题' });
  eq(out.length, 1, '返回 1 张图（n 固定 1）');
  ok(out[0].buffer && out[0].buffer.length > 0, 'buffer 非空');
  eq(out[0].contentType, 'image/png', 'contentType 由魔数判定为 image/png');
  ok(out[0].url === null, 'base64 形态 url 为 null');
  eq(seen.url, '/v1/images/generations', '命中 POST /v1/images/generations');
  eq(seen.body.model, 'image-model-1', 'body 含 model');
  eq(seen.body.prompt, '测试标题', 'body 含 prompt');
  eq(seen.body.n, 1, 'body n=1');
  eq(seen.auth, 'Bearer sk-sense-123456', 'Authorization 用 Bearer Key');
  await srv.close();
}

// ============ 2. provider='minimax' → /v1/image_generation（base64 形态）============
console.log('\n== imageGen：MiniMax（base64）==');
{
  const bodies = [];
  const srv = await startServer((req, res, url, body) => {
    if (req.method === 'POST' && url.pathname === '/v1/image_generation') {
      bodies.push(JSON.parse(body.toString('utf8')));
      return json(res, 200, { data: { image_base64: [JPG_B64] } });
    }
    json(res, 404, {});
  });
  const gen = createImageGenerator({ provider: 'minimax', baseUrl: `${srv.url}/v1`, apiKey: 'sk-mm-123456' });
  ok(gen && gen.provider === 'minimax', 'createImageGenerator 返回 minimax 生图器');
  const out = await gen.generateImage({ model: 'abab-image', prompt: '封面' });
  eq(out.length, 1, '解析出 1 张图');
  ok(out[0].buffer && out[0].buffer.equals(JPG_BUF), 'base64 正确解码为原字节');
  eq(out[0].contentType, 'image/jpeg', 'contentType 由魔数判定为 image/jpeg');
  const b = bodies[0];
  eq(b.model, 'abab-image', 'body 含 model');
  eq(b.prompt, '封面', 'body 含 prompt');
  eq(b.aspect_ratio, '1:1', '默认 aspect_ratio=1:1');
  eq(b.response_format, 'base64', '默认 response_format=base64（免去再抓 URL）');
  eq(b.n, 1, 'body n=1');
  eq(b.seed, 0, 'body seed=0');
  eq(b.prompt_optimizer, false, 'body prompt_optimizer=false（不让供应商改写提示词）');
  // 显式传比例时透传
  await gen.generateImage({ model: 'abab-image', prompt: '封面', aspectRatio: '16:9' });
  eq(bodies[1].aspect_ratio, '16:9', '显式 aspectRatio 透传');
  await srv.close();
}

// ============ 3. MiniMax url 形态（response_format='url'）============
console.log('\n== imageGen：MiniMax（url 形态）==');
{
  const srv = await startServer((req, res, url) => {
    if (req.method === 'POST' && url.pathname === '/v1/image_generation') {
      return json(res, 200, { data: { image_urls: ['https://cdn.test/mm/1.png'] } });
    }
    json(res, 404, {});
  });
  const gen = createImageGenerator({ provider: 'minimax', baseUrl: `${srv.url}/v1`, apiKey: 'sk-mm-123456' });
  const out = await gen.generateImage({ model: 'abab-image', prompt: '封面' });
  eq(out.length, 1, '解析出 1 张图');
  eq(out[0].url, 'https://cdn.test/mm/1.png', 'url 形态返回外链');
  ok(out[0].buffer === null, 'url 形态 buffer 为 null（由调用方决定是否抓取）');
  await srv.close();
}

// ============ 4. 非 2xx：抛错且文案不含 apiKey ============
console.log('\n== imageGen：非 2xx 安全文案 ==');
{
  const KEY = 'sk-secret-mm-654321';
  const srv = await startServer((req, res) => {
    // 供应商把 Authorization 值回显进错误体（极端但存在）：必须被抹掉
    json(res, 401, { error: { message: `invalid api key ${KEY}` } });
  });
  for (const provider of ['sensenova', 'minimax']) {
    const gen = createImageGenerator({ provider, baseUrl: `${srv.url}/v1`, apiKey: KEY });
    let err = null;
    try { await gen.generateImage({ model: 'm', prompt: 'p' }); } catch (e) { err = e; }
    ok(err !== null, `${provider} 非 2xx 抛错`);
    ok(!!err && !String(err.message).includes(KEY), `${provider} 错误文案不含 apiKey（实测：${err && err.message}）`);
    ok(!!err && /401/.test(String(err.message)), `${provider} 错误文案带状态码`);
  }
  await srv.close();
}

// ============ 5. listModels：模态归一 + 失败抛错 ============
console.log('\n== imageGen：listModels ==');
{
  const srv = await startServer((req, res, url) => {
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      return json(res, 200, {
        object: 'list',
        data: [
          { id: 'sensechat-128k', object: 'model', input_modalities: ['text'], output_modalities: ['text'] },
          { id: 'image-gen-1', object: 'model', input_modalities: ['text'], output_modalities: ['image'] },
          { id: 'bare-model' },
        ],
      });
    }
    json(res, 500, { error: 'boom' });
  });
  const models = await listModels({ baseUrl: `${srv.url}/v1`, apiKey: 'sk-list-123456' });
  eq(models.length, 3, '返回 3 个模型');
  eq(models[0].id, 'sensechat-128k', 'id 原样');
  eq(models[0].inputModalities, ['text'], 'input_modalities 归一为 camelCase');
  eq(models[1].outputModalities, ['image'], 'output_modalities 归一为 camelCase');
  eq(models[2].outputModalities, [], '缺失模态置 []');
  let err = null;
  try { await listModels({ baseUrl: `${srv.url}/v1/other`, apiKey: 'sk-list-123456' }); } catch (e) { err = e; }
  ok(err !== null, '上游 500 时 listModels 抛错');
  let err2 = null;
  try { await listModels({ baseUrl: 'ftp://x/v1', apiKey: 'k' }); } catch (e) { err2 = e; }
  ok(!!err2 && /http\(s\)/.test(err2.message), '非 http(s) Base URL 被本地拒绝');
  await srv.close();
}

// ============ 6. createImageGenerator 的可用性判定 ============
console.log('\n== imageGen：凭据/模型缺失返回 null ==');
{
  ok(createImageGenerator({ llmBaseUrl: '', llmApiKey: '', llmImageModel: '' }) === null, '配置形态三缺 → null');
  ok(createImageGenerator({ llmProvider: 'minimax', llmBaseUrl: '', llmApiKey: 'k', llmImageModel: '' }) === null, '缺生图模型 → null');
  ok(createImageGenerator({ llmProvider: 'minimax', llmBaseUrl: '', llmApiKey: '', llmImageModel: 'm' }) === null, '缺 Key → null');
  const g = createImageGenerator({ llmProvider: 'minimax', llmBaseUrl: '', llmApiKey: 'k', llmImageModel: 'm' });
  ok(g && g.provider === 'minimax' && g.baseUrl === 'https://api.minimax.cn/v1', 'Base URL 缺省时回落供应商预设');
  ok(createImageGenerator({ provider: 'bogus', baseUrl: 'http://x/v1', apiKey: 'k' }).provider === 'custom', '未知供应商回落 custom');
  eq(LLM_PROVIDERS.map(p => p.id), ['sensenova', 'minimax', 'custom'], '供应商清单');
}

// ============ 7. llm.routes：POST /api/llm/models ============
console.log('\n== llm.routes：/api/llm/models ==');
{
  const { register } = await import('../src/server/routes/llm.routes.mjs');
  const routes = {};
  const add = (method, path, handler) => { routes[`${method} ${path instanceof RegExp ? 're' : path}`] = handler; };
  register(add);
  const handler = routes['POST /api/llm/models'];
  ok(typeof handler === 'function', 'POST /api/llm/models 已注册（字面量路由）');
  const { getConfigRaw, MASK } = await import('../src/config/configStore.mjs');
  const cfg = getConfigRaw();
  const prevKey = cfg.llmApiKey;
  const call = async (body) => {
    const res = fakeRes();
    await handler({ req: fakeReq(body), res, url: new URL('http://127.0.0.1/api/llm/models') });
    return JSON.parse(res.body);
  };
  try {
    const srv = await startServer((req, res, url) => {
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        return json(res, 200, { data: [{ id: 'm-img', output_modalities: ['image'] }] });
      }
      json(res, 500, { error: { message: 'upstream down' } });
    });
    cfg.llmApiKey = 'sk-fallback-123456'; // 内存缓存置值（不写盘）：验 Key 回退
    // ① apiKey 省略 → 回退已保存 Key
    let r = await call({ baseUrl: `${srv.url}/v1` });
    ok(r.ok === true && r.models.length === 1, '省略 apiKey → 回退已保存 Key 并返回模型');
    eq(r.models[0].id, 'm-img', '模型 id 正确');
    eq(r.models[0].outputModalities, ['image'], '模态已归一');
    // ② apiKey = 掩码 → 同样回退（前端回显的是占位符）
    r = await call({ baseUrl: `${srv.url}/v1`, apiKey: MASK });
    ok(r.ok === true, 'apiKey=掩码 → 回退已保存 Key');
    // ③ 空串 → 回退
    r = await call({ baseUrl: `${srv.url}/v1`, apiKey: '' });
    ok(r.ok === true, 'apiKey 空串 → 回退已保存 Key');
    // ④ 上游失败 → 502 {ok:false,error}，不含 Key
    r = await call({ baseUrl: `${srv.url}/v1/nope` });
    ok(r.ok === false, '上游失败 → ok:false');
    ok(!JSON.stringify(r).includes('sk-fallback-123456'), '失败响应不含 apiKey');
    // ⑤ 非法 Base URL → 抛 ValidationError（400 语义）
    let bad = null;
    try { await call({ baseUrl: 'ftp://x/v1' }); } catch (e) { bad = e; }
    ok(bad && /http\(s\)/.test(bad.message), '非法 Base URL → ValidationError');
    await srv.close();
  } finally { cfg.llmApiKey = prevKey; }
}

// ============ 8. wpFeaturedImage：publishMarkdown 接线 ============
console.log('\n== wpPublishFlow：无特色图则生图 ==');
{
  const { publishMarkdown } = await import('../src/publisher/wpPublishFlow.mjs');
  const genCalls = [], uploadCalls = [], assignCalls = [];
  const imageGen = {
    generateImage: async (a) => { genCalls.push(a); return [{ buffer: PNG_BUF, url: null, contentType: 'image/png' }]; },
  };
  const mk = (over = {}) => ({
    findBySlug: async () => null,
    findByTitle: async () => [],
    createPost: async (p) => { uploadCalls.push(['create', p]); return { id: 4242, link: '', status: 'draft' }; },
    updatePost: async (id, p) => { uploadCalls.push(['update', id]); return { id, link: '', status: 'draft' }; },
    getPostById: async (id) => ({ id, featuredMedia: over.remoteFeatured ?? 0 }),
    uploadMedia: async (a) => { uploadCalls.push(['media', a]); return { id: 77, sourceUrl: 'http://wp/media/77', title: 'x' }; },
    assignFeaturedMedia: async (postId, mediaId) => { assignCalls.push([postId, mediaId]); return { id: postId, featuredMedia: mediaId }; },
  });

  // ① 开关开 + 新建 → 生图并回填
  uploadCalls.length = 0; assignCalls.length = 0; genCalls.length = 0;
  let r = await publishMarkdown({
    markdown: '---\ntitle: 测试文章\n---\n# 测试文章\n正文内容',
    options: { dedupe: true },
    deps: { wp: mk(), imageGen },
    cfgRaw: { wpDedupeMode: 'both', wpAutoFeaturedImage: true, llmImageModel: 'img-1' },
  });
  eq(r.action, 'created', '新建路径');
  eq(genCalls.length, 1, '生图被调用 1 次');
  eq(genCalls[0].model, 'img-1', '生图用 cfgRaw.llmImageModel');
  ok(String(genCalls[0].prompt).includes('测试文章'), '提示词含标题');
  eq(uploadCalls.filter(c => c[0] === 'media').length, 1, 'uploadMedia 调 1 次');
  eq(assignCalls, [[4242, 77]], 'assignFeaturedMedia(postId=4242, mediaId=77) 调 1 次');
  eq(r.featuredMedia, 77, '返回值带回填后的 featuredMedia');

  // ② 同例去掉开关 → 零调用（零回归）
  uploadCalls.length = 0; assignCalls.length = 0; genCalls.length = 0;
  r = await publishMarkdown({
    markdown: '# 测试文章\n正文内容',
    options: { dedupe: true },
    deps: { wp: mk(), imageGen },
    cfgRaw: { wpDedupeMode: 'both' },
  });
  eq(genCalls.length, 0, '开关关 → 不生图');
  eq(uploadCalls.filter(c => c[0] === 'media').length, 0, '开关关 → 不上传媒体');
  eq(assignCalls.length, 0, '开关关 → 不回填特色图');

  // ③ 更新路径：远端已有特色图 → 不覆盖
  uploadCalls.length = 0; assignCalls.length = 0; genCalls.length = 0;
  const wpExisting = mk({ remoteFeatured: 555 });
  wpExisting.findByTitle = async () => [{ id: 888 }];
  r = await publishMarkdown({
    markdown: '# 测试文章\n正文内容',
    options: { dedupe: true },
    deps: { wp: wpExisting, imageGen },
    cfgRaw: { wpDedupeMode: 'both', wpAutoFeaturedImage: true, llmImageModel: 'img-1' },
  });
  eq(r.action, 'updated', '查重命中走更新');
  eq(genCalls.length, 0, '远端已有特色图 → 不生图（不覆盖线上封面）');
  eq(assignCalls.length, 0, '远端已有特色图 → 不回填');

  // ④ 更新路径：远端无特色图 → 生成
  uploadCalls.length = 0; assignCalls.length = 0; genCalls.length = 0;
  const wpUpdate = mk({ remoteFeatured: 0 });
  wpUpdate.findByTitle = async () => [{ id: 888 }];
  r = await publishMarkdown({
    markdown: '# 测试文章\n正文内容',
    options: { dedupe: true },
    deps: { wp: wpUpdate, imageGen },
    cfgRaw: { wpDedupeMode: 'both', wpAutoFeaturedImage: true, llmImageModel: 'img-1' },
  });
  eq(genCalls.length, 1, '远端无特色图 → 生图');
  eq(assignCalls, [[888, 77]], '回填到被更新的文章 id=888');

  // ⑤ 生图失败 → 只记 warning，文章仍发布成功
  genCalls.length = 0; uploadCalls.length = 0; assignCalls.length = 0;
  const badGen = { generateImage: async () => { throw new Error('供应商 502：模型不可用'); } };
  r = await publishMarkdown({
    markdown: '# 测试文章\n正文内容',
    options: { dedupe: true },
    deps: { wp: mk(), imageGen: badGen },
    cfgRaw: { wpDedupeMode: 'both', wpAutoFeaturedImage: true, llmImageModel: 'img-1' },
  });
  ok(r.post && r.post.id === 4242, '生图失败不影响文章发布');
  ok(r.warnings.some(w => /特色图生成失败/.test(w)), `失败进 warnings（实测：${JSON.stringify(r.warnings)}）`);
  eq(assignCalls.length, 0, '生图失败 → 不回填');

  // ⑥ 未注入 imageGen（测试 mock deps 无该键）→ 自动跳过
  genCalls.length = 0; assignCalls.length = 0;
  r = await publishMarkdown({
    markdown: '# 测试文章\n正文内容',
    options: { dedupe: true },
    deps: { wp: mk() },
    cfgRaw: { wpDedupeMode: 'both', wpAutoFeaturedImage: true, llmImageModel: 'img-1' },
  });
  eq(assignCalls.length, 0, 'deps 无 imageGen → 不生图（现有 53/95 断言零回归的保证）');
}

// ============ 9. ensureFeaturedImage 直接断言 ============
console.log('\n== wpFeaturedImage：ensureFeaturedImage ==');
{
  const { ensureFeaturedImage } = await import('../src/publisher/wpFeaturedImage.mjs');
  const calls = [];
  const wp = {
    uploadMedia: async a => { calls.push(['media', a]); return { id: 9, sourceUrl: 'u' }; },
    assignFeaturedMedia: async (p, m) => { calls.push(['assign', p, m]); return { id: p, featuredMedia: m }; },
  };
  // existing>0 直接返回，零调用
  let r = await ensureFeaturedImage({ wp, imageGen: { generateImage: async () => [] }, cfgRaw: { llmImageModel: 'm' }, postId: 1, title: 't', existing: 5 });
  eq(r.featuredMedia, 5, 'existing>0 直接返回现值');
  eq(calls.length, 0, 'existing>0 零调用');
  // 正常链路：提示词=标题+摘要，文件名带文章 id
  calls.length = 0;
  const imageGen = { generateImage: async a => { calls.push(['gen', a]); return [{ buffer: PNG_BUF, url: null, contentType: 'image/png' }]; } };
  r = await ensureFeaturedImage({ wp, imageGen, cfgRaw: { llmImageModel: 'm', llmImageAspectRatio: '16:9' }, postId: 321, title: '标题A', excerpt: '摘要B' });
  eq(r.featuredMedia, 9, '返回回填后的 featuredMedia');
  ok(r.warning === null, '成功无 warning');
  eq(calls[0][0], 'gen', '先生图');
  eq(calls[0][1].aspectRatio, '16:9', '比例透传');
  ok(calls[0][1].prompt.includes('标题A') && calls[0][1].prompt.includes('摘要B'), '提示词=标题：摘要');
  eq(calls[1][1].filename, 'dc-featured-321.png', '文件名带文章 id 与正确扩展名');
  eq(calls[2][1], 321, 'assignFeaturedMedia 用 postId');
  // url 形态：本地抓取字节后再上传
  calls.length = 0;
  const srv = await startServer((req, res) => { res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(PNG_BUF); });
  const urlGen = { generateImage: async () => [{ buffer: null, url: `${srv.url}/x.png`, contentType: '' }] };
  r = await ensureFeaturedImage({ wp, imageGen: urlGen, cfgRaw: { llmImageModel: 'm' }, postId: 5, title: 't' });
  ok(r.featuredMedia === 9 && r.warning === null, 'url 形态抓取后上传成功');
  ok(calls[0][1].data.equals(PNG_BUF), '上传的是抓取到的字节');
  await srv.close();
  // 未配生图模型 → warning，不抛
  r = await ensureFeaturedImage({ wp, imageGen, cfgRaw: {}, postId: 1, title: 't' });
  ok(!!r.warning && /llmImageModel/.test(r.warning), '缺生图模型 → warning');
  // imageGen 缺失 → warning，不抛
  r = await ensureFeaturedImage({ wp, imageGen: null, cfgRaw: { llmImageModel: 'm' }, postId: 1, title: 't' });
  ok(!!r.warning, 'imageGen 缺失 → warning');
}

// ============ 10. publishTask 接线（内存库 + 临时产物）============
console.log('\n== publishTask：批量链路特色图兜底 ==');
{
  const store = await import('../src/db/store.mjs');
  store.setDbPath(':memory:');
  store.getDb();
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const ROOT = resolve(__dirname, '..');
  const TMP = join(ROOT, 'data', 'tmp-imagegen');
  await rm(TMP, { recursive: true, force: true });
  const taskOut = join(TMP, 'out', 't1_测试站');
  const siteRoot = join(taskOut, 'targets', '1_站', '01_站');
  await mkdir(join(siteRoot, '001_栏'), { recursive: true });
  await writeFile(join(siteRoot, '001_栏', '001.001_章节一.md'), '---\ntitle: "1.1 章节一"\nexcerpt: "摘要一"\n---\n\n# 1.1 章节一\n\n正文一。\n');
  await writeFile(join(siteRoot, '001_栏', '002.001_章节二.md'), '---\ntitle: "2.1 章节二"\n---\n\n# 2.1 章节二\n\n正文二。\n');
  await writeFile(join(siteRoot, '_manifest.json'), '{"site":"站"}');
  const task = store.createTask({ name: '测试站', mode: 'url', outputDir: taskOut });

  const minio = { async uploadImage(abs) { return { key: 'k', url: 'https://minio.test/k', existed: false }; } };
  let postIdSeq = 700;
  const posts = new Map();
  const genCalls = [], mediaCalls = [], featuredCalls = [];
  const imageGen = { generateImage: async a => { genCalls.push(a); return [{ buffer: PNG_BUF, url: null, contentType: 'image/png' }]; } };
  const wp = {
    async ensureCategory() { return 5; },
    async ensureTag() { return 9; },
    async createPost(p) { const id = ++postIdSeq; posts.set(id, { ...p, slug: p.slug }); featuredCalls.push(['create', id]); return { id, link: '', status: 'draft' }; },
    async updatePost(id, p) { featuredCalls.push(['update', id]); return { id, link: '', status: 'draft' }; },
    async getPost(id) { const p = posts.get(id); return p ? { id, title: { raw: p.title }, status: p.status, content: { raw: p.content }, featuredMedia: p.featuredMedia || 0 } : null; },
    async findBySlug(slug) { for (const [id, p] of posts) if (p.slug === slug) return { id, link: '', status: p.status }; return null; },
    async uploadMedia(a) { mediaCalls.push(a); return { id: 55, sourceUrl: 'u' }; },
    async assignFeaturedMedia(postId, mediaId) { featuredCalls.push(['assign', postId, mediaId]); posts.get(postId).featuredMedia = mediaId; return { id: postId, featuredMedia: mediaId }; },
  };

  const { publishTask } = await import('../src/publisher/publish.mjs');
  // ① 开关开 + 注入 imageGen → 每篇 create 后都回填特色图
  let rep = await publishTask({
    taskId: task.id, options: {}, deps: { minio, wp, imageGen },
    cfgRaw: { wpCategoryEnabled: true, wpDefaultStatus: 'draft', wpAutoFeaturedImage: true, llmImageModel: 'img-1' },
  });
  ok(rep.ok, '发布整体成功');
  eq(rep.created, 2, '新建 2 篇');
  eq(genCalls.length, 2, '每篇生图 1 次');
  eq(mediaCalls.length, 2, '每篇上传媒体 1 次');
  eq(featuredCalls.filter(c => c[0] === 'assign').length, 2, '每篇 assignFeaturedMedia 1 次');
  ok(featuredCalls.filter(c => c[0] === 'assign').every(c => c[2] === 55), '回填的媒体 ID 正确');
  ok(genCalls.every(c => c.model === 'img-1'), '生图模型来自 cfgRaw.llmImageModel');

  // ② dryRun → 零外发生成请求（dryRun 的 planned 清单不读台账，无需清账）
  genCalls.length = 0; mediaCalls.length = 0; featuredCalls.length = 0;
  rep = await publishTask({
    taskId: task.id, options: { dryRun: true, force: true }, deps: { minio, wp, imageGen },
    cfgRaw: { wpCategoryEnabled: true, wpAutoFeaturedImage: true, llmImageModel: 'img-1' },
  });
  ok(rep.dryRun === true, '试运行报告');
  eq(genCalls.length, 0, 'dryRun 零生图请求');
  eq(featuredCalls.filter(c => c[0] === 'assign').length, 0, 'dryRun 零特色图回填');

  // ③ 同内容重发布（开关仍开）→ 走 unchanged 短路，不生图
  genCalls.length = 0; mediaCalls.length = 0; featuredCalls.length = 0;
  rep = await publishTask({
    taskId: task.id, options: {}, deps: { minio, wp, imageGen },
    cfgRaw: { wpCategoryEnabled: true, wpAutoFeaturedImage: true, llmImageModel: 'img-1' },
  });
  eq(rep.created + rep.updated, 0, '同内容重发布 → 0 建 0 更');
  eq(genCalls.length, 0, 'unchanged 路径不生图');

  // ④ 开关关（或不注入 imageGen）→ 零回归
  genCalls.length = 0; mediaCalls.length = 0; featuredCalls.length = 0;
  store.kvSet('wp:publish:' + task.id, { at: Date.now(), posts: {} });
  rep = await publishTask({
    taskId: task.id, options: { upsert: false }, deps: { minio, wp },
    cfgRaw: { wpCategoryEnabled: true, wpAutoFeaturedImage: true, llmImageModel: 'img-1' },
  });
  eq(rep.created, 2, '未注入 imageGen 时仍正常建文');
  eq(genCalls.length, 0, '未注入 imageGen → 零生图');
  eq(featuredCalls.filter(c => c[0] === 'assign').length, 0, '未注入 imageGen → 零回填');

  await rm(TMP, { recursive: true, force: true });
}

// ============ 11. T24①② downloadImage：SSRF 闸（每跳复检）+ 重定向计时器/总时长 ============
console.log('\n== downloadImage：SSRF 闸 + 重定向 ==');
{
  const { downloadImage } = await import('../src/publisher/imageGen.mjs');
  // 合法重定向（loopback mock）→ 跟随成功且字节完整（本跳终结后旧 res 不再以空 buffer 抢先结算）
  const srv = await startServer((req, res, url) => {
    if (url.pathname === '/hop1.png') { res.writeHead(302, { Location: '/final.png' }); return res.end(); }
    if (url.pathname === '/final.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG_BUF); }
    res.writeHead(404); res.end();
  });
  const rOk = await downloadImage(`${srv.url}/hop1.png`, { timeoutMs: 5000 });
  ok(rOk.buffer.equals(PNG_BUF), '合法 302（loopback）→ 跟随并取回完整字节');
  const rU = await downloadImage(`http://user:pass@${new URL(srv.url).host}/hop1.png`, { timeoutMs: 5000 });
  ok(rU.buffer.equals(PNG_BUF), '带 userinfo 的外链 → stripUrlCredentials 剥离后正常下载（凭据不出站）');
  await srv.close();
  // SSRF：302 落点为链路本地元数据地址 → 每跳复检拒绝
  const srv2 = await startServer((req, res) => { res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }); return res.end(); });
  let err = null;
  try { await downloadImage(`${srv2.url}/x.png`, { timeoutMs: 5000 }); } catch (e) { err = e; }
  ok(err !== null && /内网|保留地址|安全策略/.test(String(err?.message)),
    `302 指向 169.254.169.254 → SSRF 闸拒绝（实测 ${err && err.message}）`);
  await srv2.close();
  // SSRF：首跳即内网 IP 字面量 → 拒绝
  let err2 = null;
  try { await downloadImage('http://10.1.2.3/x.png', { timeoutMs: 5000 }); } catch (e) { err2 = e; }
  ok(err2 !== null && /内网|保留地址|安全策略/.test(String(err2?.message)),
    `首跳 10.x → SSRF 闸拒绝（实测 ${err2 && err2.message}）`);
  // 跨跳总时长受控：3 跳每跳 1.2s、总配额 3s → deadline 截断（旧实现每跳独立计时、可等满 4×timeoutMs）
  const srv3 = await startServer((req, res, url) => {
    const next = { '/a': '/b', '/b': '/c', '/c': '/d' }[url.pathname];
    setTimeout(() => {
      if (next) { res.writeHead(302, { Location: next }); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG_BUF);
    }, 1200);
  });
  const t0 = Date.now();
  let errT = null;
  try { await downloadImage(`${srv3.url}/a`, { timeoutMs: 3000 }); } catch (e) { errT = e; }
  const elapsed = Date.now() - t0;
  ok(errT !== null && /超时/.test(String(errT?.message)),
    `跨跳总时长受 deadline 约束（3 跳 ×1.2s、总配额 3s → 截断，实测 ${errT && errT.message}）`);
  ok(elapsed < 4500, `总耗时 ≈ deadline（实测 ${elapsed}ms；旧实现逐跳计时可拖到 ~4.8s 仍判成功）`);
  await srv3.close();
}

// ============ 结果 ============
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
