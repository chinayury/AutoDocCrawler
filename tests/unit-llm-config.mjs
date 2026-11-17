// LLM 多供应商多模型：配置层契约单元测试（离线，零外网）
// 运行：node tests/unit-llm-config.mjs；任一断言失败即以非零码退出。
// 覆盖（对应验收 configStore 断言 a~d）：
//   a) DEFAULTS 含 5 个新键且默认值正确；掩码键集合仍只有 4 个（不新增 mask:true）
//   b) setConfig({llmProvider:'bogus'}) → {ok:false, errors:[…]}（SCHEMA values 枚举生效）
//   c) setConfig({llmApiKey:MASK}) 不修改已存 Key
//   d) GET /api/config 回读含新键，且 llmApiKey 为 MASK
//   e) config.mjs settings 快照暴露 4 个 LLM 新键；wpAutoFeaturedImage 按 wp* 惯例不进 settings
// 磁盘纪律：setConfig 会写 data/config.json，故本文件在开跑前备份原文件字节、结束后原样恢复
// （含内存缓存字段还原 + reload 重建 settings），对仓库/开发者配置零副作用。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { reload, hasLlm } from '../src/config/config.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

const ROOT = process.cwd();
const CFG_PATH = join(ROOT, 'data', 'config.json');
const CFG_BACKUP = existsSync(CFG_PATH) ? readFileSync(CFG_PATH) : null;

const configStore = await import('../src/config/configStore.mjs');
const { DEFAULTS, MASK, getConfig, getConfigRaw, setConfig } = configStore;

// ===== a) DEFAULTS / 掩码键集合 =====
await test('a-1: DEFAULTS 含 5 个新键且默认值符合契约', async () => {
  assert2(DEFAULTS.llmProvider === 'custom', `llmProvider 默认应为 custom，实际 ${DEFAULTS.llmProvider}`);
  assert2(DEFAULTS.llmImageModel === '', `llmImageModel 默认应为 ''，实际 ${JSON.stringify(DEFAULTS.llmImageModel)}`);
  assert2(DEFAULTS.llmVideoModel === '', `llmVideoModel 默认应为 ''，实际 ${JSON.stringify(DEFAULTS.llmVideoModel)}`);
  assert2(DEFAULTS.llmImageAspectRatio === '1:1', `llmImageAspectRatio 默认应为 1:1，实际 ${DEFAULTS.llmImageAspectRatio}`);
  assert2(DEFAULTS.wpAutoFeaturedImage === false, `wpAutoFeaturedImage 默认应为 false，实际 ${DEFAULTS.wpAutoFeaturedImage}`);
  // 既有键零回归：三把 LLM 旧键默认值未被改动
  assert2(DEFAULTS.llmBaseUrl === '' && DEFAULTS.llmApiKey === '' && DEFAULTS.llmModel === 'gpt-4o-mini', 'llmBaseUrl/llmApiKey/llmModel 默认值保持原状');
});

await test('a-2: 掩码键集合仍只有 4 个（新键一律 mask:false）', async () => {
  // 行为式判定：把 5 个新键写成非空哨兵值后回读，必须原样返回（掩码键会变成 MASK）
  const cfg = getConfigRaw();
  const snap = {};
  for (const k of ['llmProvider', 'llmImageModel', 'llmVideoModel', 'llmImageAspectRatio', 'wpAutoFeaturedImage', 'llmApiKey']) {
    snap[k] = cfg[k];
  }
  try {
    cfg.llmProvider = 'minimax';
    cfg.llmImageModel = 'img-sentinel';
    cfg.llmVideoModel = 'vid-sentinel';
    cfg.llmImageAspectRatio = '16:9';
    cfg.wpAutoFeaturedImage = true;
    cfg.llmApiKey = 'sk-sentinel-key';
    const c = getConfig();
    assert2(c.llmProvider === 'minimax', `llmProvider 不应被掩码，实际 ${c.llmProvider}`);
    assert2(c.llmImageModel === 'img-sentinel', `llmImageModel 不应被掩码，实际 ${c.llmImageModel}`);
    assert2(c.llmVideoModel === 'vid-sentinel', `llmVideoModel 不应被掩码，实际 ${c.llmVideoModel}`);
    assert2(c.llmImageAspectRatio === '16:9', `llmImageAspectRatio 不应被掩码，实际 ${c.llmImageAspectRatio}`);
    assert2(c.wpAutoFeaturedImage === true, `wpAutoFeaturedImage 不应被掩码，实际 ${c.wpAutoFeaturedImage}`);
    assert2(c.llmApiKey === MASK, `llmApiKey 应仍被掩码，实际 ${c.llmApiKey}`);
  } finally {
    for (const [k, v] of Object.entries(snap)) cfg[k] = v;
    reload();
  }
  // 静态佐证：SCHEMA 里 mask:true 的键仍只有原来的 4 个（防将来误给新键加掩码）
  const src = readFileSync(join(ROOT, 'src', 'config', 'configStore.mjs'), 'utf8');
  const maskKeys = [...src.matchAll(/^\s{2}([A-Za-z0-9_]+):\s*\{[^}]*mask:\s*true/gm)].map(m => m[1]);
  assert2(maskKeys.length === 4, `SCHEMA 中 mask:true 应仍为 4 个，实际 ${maskKeys.length}（${maskKeys.join(',')}）`);
  assert2(['llmApiKey', 'feishuCookies', 'wpAppPassword', 'minioSecretKey'].every(k => maskKeys.includes(k)),
    `掩码键集合应仍为 llmApiKey/feishuCookies/wpAppPassword/minioSecretKey，实际 ${maskKeys.join(',')}`);
});

// ===== b) SCHEMA 枚举 / 类型校验 =====
await test('b-1: setConfig({llmProvider:"bogus"}) → {ok:false, errors:[…]}', async () => {
  const r = await setConfig({ llmProvider: 'bogus' });
  assert2(r.ok === false, `非法供应商应被拒绝，实际 ${JSON.stringify(r)}`);
  assert2(Array.isArray(r.errors) && r.errors.some(e => /llmProvider/.test(e)), `errors 应含 llmProvider 文案，实际 ${JSON.stringify(r.errors)}`);
});

await test('b-2: 5 个新键均可合法保存（含 allowEmpty 与布尔宽进）', async () => {
  const r = await setConfig({
    llmProvider: 'minimax',
    llmImageModel: 'img-x',
    llmVideoModel: 'vid-x',
    llmImageAspectRatio: '16:9',
    wpAutoFeaturedImage: 'true', // 布尔宽进：字符串 'true' 落盘为 boolean
  });
  assert2(r.ok === true, `合法保存应 ok:true，实际 ${JSON.stringify(r)}`);
  const raw = getConfigRaw();
  assert2(raw.llmProvider === 'minimax', `llmProvider 落盘应为 minimax，实际 ${raw.llmProvider}`);
  assert2(raw.llmImageModel === 'img-x', `llmImageModel 落盘应为 img-x，实际 ${raw.llmImageModel}`);
  assert2(raw.llmVideoModel === 'vid-x', `llmVideoModel 落盘应为 vid-x，实际 ${raw.llmVideoModel}`);
  assert2(raw.llmImageAspectRatio === '16:9', `llmImageAspectRatio 落盘应为 16:9，实际 ${raw.llmImageAspectRatio}`);
  assert2(raw.wpAutoFeaturedImage === true, `wpAutoFeaturedImage 宽进后应为 boolean true，实际 ${JSON.stringify(raw.wpAutoFeaturedImage)}`);
  // allowEmpty：三个模型/比例字段允许空串（表示「不使用」）
  const r2 = await setConfig({ llmImageModel: '', llmVideoModel: '', llmImageAspectRatio: '' });
  assert2(r2.ok === true, `空串应被接受（allowEmpty），实际 ${JSON.stringify(r2)}`);
  assert2(getConfigRaw().llmImageModel === '', 'llmImageModel 清空后应为空串');
  // 布尔非法值仍被拒
  const r3 = await setConfig({ wpAutoFeaturedImage: 'yes' });
  assert2(r3.ok === false && /wpAutoFeaturedImage 必须是布尔值/.test((r3.errors || []).join('')), `布尔非法值应 400，实际 ${JSON.stringify(r3)}`);
});

// ===== c) llmApiKey 掩码占位符不修改已存 Key =====
await test('c: setConfig({llmApiKey:MASK}) 不修改已存 Key', async () => {
  const cfg = getConfigRaw();
  const prev = cfg.llmApiKey;
  try {
    cfg.llmApiKey = 'sk-should-not-be-overwritten';
    const r = await setConfig({ llmApiKey: MASK });
    assert2(r.ok === true, `提交占位符应 ok:true（视同未修改），实际 ${JSON.stringify(r)}`);
    assert2(getConfigRaw().llmApiKey === 'sk-should-not-be-overwritten',
      `占位符不得覆盖已存 Key，实际 ${getConfigRaw().llmApiKey}`);
    assert2(getConfig().llmApiKey === MASK, '回读仍应脱敏为占位符');
    // 空串同样不修改（F-10 语义：留空=不修改）
    const r2 = await setConfig({ llmApiKey: '' });
    assert2(r2.ok === true && getConfigRaw().llmApiKey === 'sk-should-not-be-overwritten', '空串同样不得清空已存 Key');
  } finally { cfg.llmApiKey = prev; reload(); }
});

// ===== d) GET /api/config 回读 =====
await test('d: GET /api/config 回读含 5 个新键且 llmApiKey 为 MASK', async () => {
  const { register } = await import('../src/server/routes/config.routes.mjs');
  const routes = {};
  register((method, path, handler) => { routes[`${method} ${path}`] = handler; });
  const get = routes['GET /api/config'];
  assert2(typeof get === 'function', 'GET /api/config 已注册');
  const res = { writeHead() { return this; }, end(body) { this.body = body; } };
  await get({ req: {}, res, url: new URL('http://127.0.0.1/api/config') });
  const c = JSON.parse(res.body);
  for (const k of ['llmProvider', 'llmImageModel', 'llmVideoModel', 'llmImageAspectRatio', 'wpAutoFeaturedImage']) {
    assert2(k in c, `GET /api/config 应含新键 ${k}`);
  }
  // 既有 16 键仍在（e2e C-01 只查存在性，加键不破坏它）
  for (const k of ['llmBaseUrl', 'llmApiKey', 'llmModel', 'outputDir', 'concurrency', 'requestTimeout',
    'userAgent', 'feishuCookies', 'adminPasswordHash', 'adminPort', 'retryMax', 'rateLimitPerMin',
    'rateBurst', 'batchSize', 'flushIntervalMs', 'autoTuneEnabled']) {
    assert2(k in c, `GET /api/config 应仍含既有键 ${k}`);
  }
  const cfg = getConfigRaw();
  const prev = cfg.llmApiKey;
  try {
    cfg.llmApiKey = 'sk-mask-check-123456';
    const res2 = { writeHead() { return this; }, end(body) { this.body = body; } };
    await get({ req: {}, res: res2, url: new URL('http://127.0.0.1/api/config') });
    const c2 = JSON.parse(res2.body);
    assert2(c2.llmApiKey === MASK, `llmApiKey 应为占位符，实际 ${c2.llmApiKey}`);
    assert2(!JSON.stringify(c2).includes('sk-mask-check-123456'), '响应不得含 Key 明文');
  } finally { cfg.llmApiKey = prev; }
});

// ===== e) settings 快照 =====
await test('e: config.mjs settings 暴露 4 个 LLM 新键；wpAutoFeaturedImage 不进 settings', async () => {
  const { settings } = await import('../src/config/config.mjs');
  const cfg = getConfigRaw();
  const snap = { llmProvider: cfg.llmProvider, llmImageModel: cfg.llmImageModel, llmVideoModel: cfg.llmVideoModel, llmImageAspectRatio: cfg.llmImageAspectRatio };
  try {
    cfg.llmProvider = 'sensenova';
    cfg.llmImageModel = 'img-s';
    cfg.llmVideoModel = 'vid-s';
    cfg.llmImageAspectRatio = '9:16';
    const s = reload();
    assert2(s.llmProvider === 'sensenova', `settings.llmProvider 应为 sensenova，实际 ${s.llmProvider}`);
    assert2(s.llmImageModel === 'img-s', `settings.llmImageModel 应为 img-s，实际 ${s.llmImageModel}`);
    assert2(s.llmVideoModel === 'vid-s', `settings.llmVideoModel 应为 vid-s，实际 ${s.llmVideoModel}`);
    assert2(s.llmImageAspectRatio === '9:16', `settings.llmImageAspectRatio 应为 9:16，实际 ${s.llmImageAspectRatio}`);
    assert2(!('wpAutoFeaturedImage' in s), 'wpAutoFeaturedImage 按 wp* 惯例不进 settings（由消费方读 getConfigRaw）');
    assert2(!('wpSiteUrl' in s), '既有 wp* 键同样不进 settings（口径未被破坏）');
  } finally {
    for (const [k, v] of Object.entries(snap)) cfg[k] = v;
    reload();
  }
});

// ===== T01（--output/--no-llm env 死回退修复）：CLI 显式意图优先级 =====
// 只动内存缓存（getConfigRaw）与 process.env，不写 data/config.json，收尾逐键还原 + reload 复位。
await test('T01-a: OUTPUT_DIR 显式设置 → settings.outputDir 取 env（config.json 不再压过 CLI --output）', async () => {
  const cfg = getConfigRaw();
  const prevOut = cfg.outputDir;
  const prevEnv = process.env.OUTPUT_DIR;
  try {
    cfg.outputDir = './output-from-config';
    process.env.OUTPUT_DIR = join('D:', 'tmp', 't01-output');
    const s = reload();
    assert2(s.outputDir === join('D:', 'tmp', 't01-output'),
      `OUTPUT_DIR 显式设置应优先于 config.json（原实现 env 回退分支不可达，--output 静默失效），实际 ${s.outputDir}`);
    // env 缺席 → 回落 config.json（回退语义不回归）
    delete process.env.OUTPUT_DIR;
    const s2 = reload();
    assert2(s2.outputDir === './output-from-config', `env 缺席应回落 config.json，实际 ${s2.outputDir}`);
  } finally {
    cfg.outputDir = prevOut;
    if (prevEnv === undefined) delete process.env.OUTPUT_DIR; else process.env.OUTPUT_DIR = prevEnv;
    reload();
  }
});

await test("T01-b: LLM_API_KEY=''（CLI --no-llm 意图）→ settings 两键为空且 hasLlm() false（config 已配 key 也压不住）", async () => {
  const cfg = getConfigRaw();
  const snap = { k: cfg.llmApiKey, u: cfg.llmBaseUrl, ek: process.env.LLM_API_KEY, eu: process.env.LLM_BASE_URL };
  try {
    cfg.llmApiKey = 'sk-configured-key';
    cfg.llmBaseUrl = 'https://api.example.com/v1';
    process.env.LLM_API_KEY = ''; // run.mjs:18 --no-llm 的写入形态
    process.env.LLM_BASE_URL = '';
    const s = reload();
    assert2(s.llmApiKey === '' && s.llmBaseUrl === '',
      `CLI 清空意图应生效（原实现 config 已配 key 时 --no-llm 静默失效），实际 ${JSON.stringify({ k: s.llmApiKey, u: s.llmBaseUrl })}`);
    assert2(hasLlm() === false, 'hasLlm() 应为 false（llmAgent.getAgent 短路 → 决策树降级，LLM 零调用）');
  } finally {
    cfg.llmApiKey = snap.k; cfg.llmBaseUrl = snap.u;
    if (snap.ek === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY = snap.ek;
    if (snap.eu === undefined) delete process.env.LLM_BASE_URL; else process.env.LLM_BASE_URL = snap.eu;
    reload();
  }
});

await test('T01-c: LLM_API_KEY 非空 env → config.json 仍优先（config 优先、env 回退语义不回归）', async () => {
  const cfg = getConfigRaw();
  const snap = { k: cfg.llmApiKey, ek: process.env.LLM_API_KEY };
  try {
    cfg.llmApiKey = 'sk-config-wins';
    process.env.LLM_API_KEY = 'sk-env-fallback';
    let s = reload();
    assert2(s.llmApiKey === 'sk-config-wins', `config 与 env 同时存在应 config 优先，实际 ${s.llmApiKey}`);
    // config 为空 → env 回退仍生效
    cfg.llmApiKey = '';
    s = reload();
    assert2(s.llmApiKey === 'sk-env-fallback', `config 缺席应回退 env，实际 ${s.llmApiKey}`);
  } finally {
    cfg.llmApiKey = snap.k;
    if (snap.ek === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY = snap.ek;
    reload();
  }
});

// ===== 收尾：还原 data/config.json 原字节 + 内存缓存字段 =====
try {
  if (CFG_BACKUP === null) rmSync(CFG_PATH, { force: true });
  else writeFileSync(CFG_PATH, CFG_BACKUP);
} catch (e) {
  console.error(`  警告：data/config.json 还原失败（${e.message}），请人工核对`);
}
reload();

console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exit(failures.length ? 1 : 0);
