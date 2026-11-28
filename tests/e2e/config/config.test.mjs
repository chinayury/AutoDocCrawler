// 配置管理域 E2E 测试（C-01..C-19）—— 只打本沙箱（admin=18902 / fixture=18802），绝不触碰 8787 生产实例。
// 运行：node tests/e2e/config/config.test.mjs
// 产物：stdout 逐用例结果 + data/tmp-e2e-results/config/results.json（data/ 已入 .gitignore）；
//       沙箱目录 data/tmp-e2e-cfgtest1/ 保留作证据（进程杀干净，目录不删）。
import { createSandbox } from '../../e2e-harness.mjs';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// B-02：口令 KDF 迁 scrypt 后，落盘哈希的断言口径从「===sha256(口令)」改为「scrypt 形态 + verifyPassword 语义」。
// verifyPassword 为纯函数（无状态、不触盘、不读配置），在测试进程内直接导入即可核对沙箱落盘值。
import { verifyPassword } from '../../../src/config/configStore.mjs';

const NAME = 'cfgtest1';
const ADMIN_PORT = 18902;
const FIXTURE_PORT = 18802;
// 结果落 data/tmp-e2e-results/config/（gitignored），不再写入 tests/ 源码树
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const RESULT_DIR = join(ROOT, 'data', 'tmp-e2e-results', 'config');
const RESULT_PATH = join(RESULT_DIR, 'results.json');
const MASK = '\u2022'.repeat(8); // configStore.mjs:85 脱敏占位符 '••••••••'（8 × U+2022）
const sha256 = s => createHash('sha256').update(String(s)).digest('hex');
// 登录助手：容忍 429 限流（auth.mjs 按 IP 指数退避，本用例前序有主动制造的失败登录），
// 按响应里的 retryAfterMs 等待后重试——既验证限流契约生效，又避免机器时序掩盖被测功能。
async function loginWithRetry(pwd, tries = 4) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    const r = await sb.request('POST', '/api/login', { password: pwd }, { token: '' });
    last = r;
    if (r.status !== 429) return r;
    const wait = Number(r.json?.retryAfterMs) || 2000;
    await new Promise(res => setTimeout(res, wait + 100));
  }
  return last;
}
const ALL_KEYS = ['llmBaseUrl', 'llmApiKey', 'llmModel', 'outputDir', 'concurrency', 'requestTimeout',
  'userAgent', 'feishuCookies', 'adminPasswordHash', 'adminPort', 'retryMax', 'rateLimitPerMin',
  'rateBurst', 'batchSize', 'flushIntervalMs', 'autoTuneEnabled']; // configStore.mjs DEFAULTS 16 键

const results = [];
const ctx = {};
let sb;

const ok = (cond, msg) => { if (!cond) throw new Error('断言失败：' + msg); };
const j = v => { try { return JSON.stringify(v); } catch { return String(v); } };
const clip = (s, n = 240) => String(s).slice(0, n);
// config.json 仅在首次成功保存时创建（configStore.mjs:69 persist），此前读取返回 null
const cfgObj = () => { const p = join(sb.dataDir, 'config.json'); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null; };
const cfgFile = () => readFileSync(join(sb.dataDir, 'config.json'), 'utf8');

const cases = [];
function caseDef(id, name, type, expected, fn) { cases.push({ id, name, type, expected, fn }); }

// ───────────── normal ─────────────

caseDef('C-01', 'GET /api/config 基线：16 字段齐全、敏感字段脱敏、无明文哈希泄漏', 'normal',
  '200；16 个白名单字段齐全；未配置时 llmApiKey/feishuCookies 返回空串（非占位符非明文）；adminPasswordHash 恒为占位符；响应不含 admin123 的 sha256 原值',
  async () => {
    ok(MASK.length === 8 && MASK.codePointAt(0) === 0x2022, '占位符常量应为 8 × U+2022');
    const r = await sb.request('GET', '/api/config');
    ok(r.status === 200, `应 200，实际 ${r.status} ${clip(j(r.json))}`);
    const c = r.json || {};
    for (const k of ALL_KEYS) ok(k in c, `响应缺字段 ${k}`);
    ok(c.llmApiKey === '', `未配置时 llmApiKey 应为空串，实际 ${j(c.llmApiKey)}`);
    ok(c.feishuCookies === '', `未配置时 feishuCookies 应为空串，实际 ${j(c.feishuCookies)}`);
    ok(c.adminPasswordHash === MASK, `adminPasswordHash 应为占位符，实际 ${j(c.adminPasswordHash)}`);
    ok(!j(c).includes(sha256('admin123')), 'GET 响应不得包含 adminPasswordHash 原始哈希（越权泄漏回归）');
    return `GET /api/config → 200，keys=${Object.keys(c).length}，llmApiKey=${j(c.llmApiKey)}，feishuCookies=${j(c.feishuCookies)}，adminPasswordHash=${j(c.adminPasswordHash)}`;
  });

caseDef('C-02', '未登录访问：无 token GET+POST /api/config 均 401，且不落盘', 'abnormal',
  '无 Authorization → 401 未授权；未登录 POST 不得生效、不得触发任何配置落盘',
  async () => {
    const anonGet = await sb.request('GET', '/api/config', undefined, { token: '' });
    ok(anonGet.status === 401, `无 token GET 应 401，实际 ${anonGet.status} ${clip(j(anonGet.json))}`);
    ok(/未授权/.test(anonGet.json?.error || ''), `401 错误信息应为 未授权，实际 ${clip(j(anonGet.json))}`);
    const anonPost = await sb.request('POST', '/api/config', { concurrency: 7 }, { token: '' });
    ok(anonPost.status === 401, `无 token POST 应 401，实际 ${anonPost.status}`);
    const rawCfg = cfgObj();
    ok(!rawCfg || rawCfg.concurrency !== 7, `未登录 POST 不得生效，实际 concurrency=${rawCfg?.concurrency}`);
    ok(!rawCfg, '未登录 POST 不得触发任何配置落盘');
    // 对照：登录态 GET 恢复 200（沙箱默认 Bearer）
    const authed = await sb.request('GET', '/api/config');
    ok(authed.status === 200, `登录态 GET 应 200（对照），实际 ${authed.status}`);
    return `anon GET=${anonGet.status}(${j(anonGet.json?.error)}) anon POST=${anonPost.status}；config.json ${rawCfg ? `未被改动（concurrency=${rawCfg.concurrency}）` : '未创建，无任何落盘'}；登录态对照 GET=${authed.status}`;
  });

caseDef('C-03', 'POST 合法更新字符串/密钥字段：落盘明文、回读脱敏', 'normal',
  '200 ok:true；GET 与 POST 响应中 llmApiKey/feishuCookies 均为占位符；data/config.json 中为明文原值；其余字符串字段回读一致',
  async () => {
    const body = { llmBaseUrl: 'https://llm.test.local/v1', llmApiKey: 'sk-test-0001-abcdef', llmModel: 'cfg-test-model', outputDir: './output-cfgtest', userAgent: 'CfgTester/1.0 (e2e)', feishuCookies: 'k1=v1; k2=v2' };
    const r = await sb.request('POST', '/api/config', body);
    ok(r.status === 200 && r.json?.ok === true, `应 200 ok:true，实际 ${r.status} ${clip(j(r.json))}`);
    ok(r.json.config?.llmApiKey === MASK, `POST 响应中 llmApiKey 应脱敏，实际 ${j(r.json.config?.llmApiKey)}`);
    const g = await sb.request('GET', '/api/config');
    ok(g.status === 200, `GET 应 200，实际 ${g.status}`);
    ok(g.json.llmBaseUrl === body.llmBaseUrl && g.json.llmModel === body.llmModel && g.json.outputDir === body.outputDir && g.json.userAgent === body.userAgent,
      `GET 回读应一致，实际 ${clip(j({ llmBaseUrl: g.json.llmBaseUrl, llmModel: g.json.llmModel, outputDir: g.json.outputDir, userAgent: g.json.userAgent }))}`);
    ok(g.json.llmApiKey === MASK, `GET 回读 llmApiKey 应脱敏，实际 ${j(g.json.llmApiKey)}`);
    ok(g.json.feishuCookies === MASK, `GET 回读 feishuCookies 应脱敏，实际 ${j(g.json.feishuCookies)}`);
    const raw = cfgObj();
    ok(raw.llmApiKey === body.llmApiKey, `落盘 llmApiKey 应为明文（只写不读），实际 ${clip(j(raw.llmApiKey))}`);
    ok(raw.feishuCookies === body.feishuCookies, `落盘 feishuCookies 应为明文，实际 ${j(raw.feishuCookies)}`);
    ctx.uaAfter03 = body.userAgent;
    return `POST → 200 {"ok":true}；GET llmApiKey=${j(g.json.llmApiKey)}；config.json llmApiKey=${clip(j(raw.llmApiKey))}（明文）`;
  });

caseDef('C-04', 'POST 合法更新整数字段及边界值（concurrency=1/64、requestTimeout=1000、retryMax=0 等）', 'normal',
  '200 ok:true；边界值全部接受；GET/落盘回读一致且为 number 类型',
  async () => {
    const r1 = await sb.request('POST', '/api/config', { concurrency: 1, requestTimeout: 1000, retryMax: 0 });
    ok(r1.status === 200 && r1.json?.ok === true, `下边界应 200，实际 ${r1.status} ${clip(j(r1.json))}`);
    const r2 = await sb.request('POST', '/api/config', { concurrency: 64, batchSize: 10000, flushIntervalMs: 50 });
    ok(r2.status === 200 && r2.json?.ok === true, `上边界应 200，实际 ${r2.status} ${clip(j(r2.json))}`);
    const g = await sb.request('GET', '/api/config');
    ok(g.json.concurrency === 64 && g.json.requestTimeout === 1000 && g.json.retryMax === 0 && g.json.batchSize === 10000 && g.json.flushIntervalMs === 50,
      `回读应 64/1000/0/10000/50，实际 ${clip(j({ c: g.json.concurrency, t: g.json.requestTimeout, r: g.json.retryMax, b: g.json.batchSize, f: g.json.flushIntervalMs }))}`);
    const raw = cfgObj();
    ok(raw.concurrency === 64 && typeof raw.concurrency === 'number', `落盘应为 number 64，实际 ${j(raw.concurrency)}(${typeof raw.concurrency})`);
    return `POST{concurrency:1,requestTimeout:1000,retryMax:0}→200；POST{concurrency:64,batchSize:10000,flushIntervalMs:50}→200；GET=${clip(j({ c: g.json.concurrency, t: g.json.requestTimeout, r: g.json.retryMax, b: g.json.batchSize, f: g.json.flushIntervalMs }))}`;
  });

caseDef('C-05', '整数宽进：数字字符串 concurrency:"8" 落盘为 number 8', 'normal',
  '200 ok:true；config.json 中 concurrency === 8 且 typeof === number（前端表单字符串可接受）',
  async () => {
    const r = await sb.request('POST', '/api/config', { concurrency: '8' });
    ok(r.status === 200 && r.json?.ok === true, `应 200，实际 ${r.status} ${clip(j(r.json))}`);
    const raw = cfgObj();
    ok(raw.concurrency === 8 && typeof raw.concurrency === 'number', `落盘应为 number 8，实际 ${j(raw.concurrency)}(${typeof raw.concurrency})`);
    const g = await sb.request('GET', '/api/config');
    ok(g.json.concurrency === 8, `GET 回读应为 8，实际 ${j(g.json.concurrency)}`);
    return `POST{concurrency:"8"}→200；config.json concurrency=${j(raw.concurrency)}（number）；GET=${g.json.concurrency}`;
  });

caseDef('C-06', '布尔宽进：autoTuneEnabled 接受 true/false/"true"/"false"/1/"1"/0/"0" 并统一落盘 boolean', 'normal',
  "各宽进变体均 200；config.json 恒为 boolean（'false'→false、'1'→true、0→false、true→true）",
  async () => {
    const seq = [['false', false], ['1', true], [0, false], [true, true]];
    const ev = [];
    for (const [input, want] of seq) {
      const r = await sb.request('POST', '/api/config', { autoTuneEnabled: input });
      ok(r.status === 200 && r.json?.ok === true, `autoTuneEnabled=${j(input)} 应 200，实际 ${r.status} ${clip(j(r.json))}`);
      const v = cfgObj().autoTuneEnabled;
      ok(v === want && typeof v === 'boolean', `落盘应为 boolean ${want}，实际 ${j(v)}(${typeof v})`);
      ev.push(`${j(input)}→${v}`);
    }
    return `POST 序列：${ev.join('，')}（全部落盘 boolean）`;
  });

caseDef('C-08', 'allowEmpty 字段清空：llmBaseUrl="" / feishuCookies="" 成功且空值 GET 返回空串', 'normal',
  "200 ok:true；GET 回读 llmBaseUrl/feishuCookies === ''（mask 仅对非空值生效，空值返回空串非占位符）；落盘为空串",
  async () => {
    const r = await sb.request('POST', '/api/config', { llmBaseUrl: '', feishuCookies: '' });
    ok(r.status === 200 && r.json?.ok === true, `应 200，实际 ${r.status} ${clip(j(r.json))}`);
    const g = await sb.request('GET', '/api/config');
    ok(g.json.llmBaseUrl === '', `llmBaseUrl 应清空为 ''，实际 ${j(g.json.llmBaseUrl)}`);
    ok(g.json.feishuCookies === '', `空值 feishuCookies GET 应返回 ''（非占位符），实际 ${j(g.json.feishuCookies)}`);
    const raw = cfgObj();
    ok(raw.llmBaseUrl === '' && raw.feishuCookies === '', `落盘应为空串，实际 ${j({ b: raw.llmBaseUrl, c: raw.feishuCookies })}`);
    ok(g.json.llmApiKey === MASK, 'llmApiKey（未清空）应仍脱敏');
    return `POST{llmBaseUrl:"",feishuCookies:""}→200；GET llmBaseUrl=${j(g.json.llmBaseUrl)} feishuCookies=${j(g.json.feishuCookies)}；llmApiKey 仍=${j(g.json.llmApiKey)}`;
  });

// ───────────── abnormal ─────────────

caseDef('C-09', 'concurrency 越界：0 → 400 不能小于 1；65 → 400 不能大于 64；失败后原值保留', 'abnormal',
  '两次均 400 {ok:false,errors:[对应文案]}；config.json 与 GET 中 concurrency 保持更新前原值',
  async () => {
    const pre = (await sb.request('GET', '/api/config')).json.concurrency;
    const r0 = await sb.request('POST', '/api/config', { concurrency: 0 });
    ok(r0.status === 400 && (r0.json?.errors || []).some(e => /concurrency 不能小于 1/.test(e)), `0 应 400「不能小于 1」，实际 ${r0.status} ${clip(j(r0.json))}`);
    const r65 = await sb.request('POST', '/api/config', { concurrency: 65 });
    ok(r65.status === 400 && (r65.json?.errors || []).some(e => /concurrency 不能大于 64/.test(e)), `65 应 400「不能大于 64」，实际 ${r65.status} ${clip(j(r65.json))}`);
    const post = (await sb.request('GET', '/api/config')).json.concurrency;
    ok(post === pre, `失败更新后原值应保留 ${pre}，实际 ${post}`);
    ok(cfgObj().concurrency === pre, '落盘 concurrency 不得被失败请求改动');
    return `POST{concurrency:0}→400 ${clip(j(r0.json))}；POST{concurrency:65}→400 ${clip(j(r65.json))}；concurrency 保持=${post}`;
  });

caseDef('C-10', 'requestTimeout 非整数/低于下限：1500.5 与 "abc" → 400 必须是整数；500 → 400 不能小于 1000', 'abnormal',
  '三类非法值均 400 且 errors 文案匹配；原值保留',
  async () => {
    const pre = (await sb.request('GET', '/api/config')).json.requestTimeout;
    const seq = [[1500.5, /requestTimeout 必须是整数/], ['abc', /requestTimeout 必须是整数/], [500, /requestTimeout 不能小于 1000/]];
    const ev = [];
    for (const [val, re] of seq) {
      const r = await sb.request('POST', '/api/config', { requestTimeout: val });
      ok(r.status === 400 && (r.json?.errors || []).some(e => re.test(e)), `requestTimeout=${j(val)} 应 400 ${re}，实际 ${r.status} ${clip(j(r.json))}`);
      ev.push(`${j(val)}→400`);
    }
    const post = (await sb.request('GET', '/api/config')).json.requestTimeout;
    ok(post === pre, `原值应保留 ${pre}，实际 ${post}`);
    return `POST 序列：${ev.join('，')}；requestTimeout 保持=${post}（注：空串 "" 会被 Number() 强转为 0，落「不能小于 1000」口径，见 summary）`;
  });

caseDef('C-11', '必填字符串留空：llmModel/outputDir/userAgent 传 "" → 400 不能为空', 'abnormal',
  '三者均 400 {errors:["<key> 不能为空"]}；原值保留',
  async () => {
    const pre = (await sb.request('GET', '/api/config')).json;
    const ev = [];
    for (const k of ['llmModel', 'outputDir', 'userAgent']) {
      const r = await sb.request('POST', '/api/config', { [k]: '' });
      ok(r.status === 400 && (r.json?.errors || []).includes(`${k} 不能为空`), `${k}='' 应 400「不能为空」，实际 ${r.status} ${clip(j(r.json))}`);
      ev.push(`${k}:""→400`);
    }
    const post = (await sb.request('GET', '/api/config')).json;
    ok(post.llmModel === pre.llmModel && post.outputDir === pre.outputDir && post.userAgent === pre.userAgent, '三个必填字段原值应保留');
    return `POST 序列：${ev.join('，')}；回读 llmModel=${j(post.llmModel)} outputDir=${j(post.outputDir)} 保持不变`;
  });

caseDef('C-12', '布尔非法值：autoTuneEnabled:"yes" → 400 必须是布尔值', 'abnormal',
  "400 {errors:[\"autoTuneEnabled 必须是布尔值\"]}；原值保留",
  async () => {
    const pre = cfgObj().autoTuneEnabled;
    const r = await sb.request('POST', '/api/config', { autoTuneEnabled: 'yes' });
    ok(r.status === 400 && (r.json?.errors || []).some(e => /autoTuneEnabled 必须是布尔值/.test(e)), `应 400，实际 ${r.status} ${clip(j(r.json))}`);
    ok(cfgObj().autoTuneEnabled === pre, `原值应保留 ${pre}，实际 ${j(cfgObj().autoTuneEnabled)}`);
    return `POST{autoTuneEnabled:"yes"}→400 ${clip(j(r.json))}；落盘 autoTuneEnabled=${cfgObj().autoTuneEnabled}`;
  });

caseDef('C-13', '未知字段与 adminPasswordHash 直写被白名单忽略', 'abnormal',
  'POST {evilField, adminPasswordHash:"attacker…", autoTuneEnabled:true} → 200 ok；未知字段不落盘；adminPasswordHash 保持 sha256(admin123) 原值不可被篡改',
  async () => {
    const beforeHash = cfgObj().adminPasswordHash;
    ok(beforeHash === sha256('admin123'), `前置：当前哈希应为 sha256("admin123")，实际 ${clip(beforeHash, 16)}…`);
    const r = await sb.request('POST', '/api/config', { evilField: 'pwn', adminPasswordHash: 'a'.repeat(64), autoTuneEnabled: true });
    ok(r.status === 200 && r.json?.ok === true, `应 200（白名单外字段忽略），实际 ${r.status} ${clip(j(r.json))}`);
    const raw = cfgFile();
    ok(!raw.includes('evilField') && !raw.includes('"pwn"'), '未知字段不得落盘');
    ok(!raw.includes('"a".repeat') && cfgObj().adminPasswordHash === beforeHash, `adminPasswordHash 直写应被忽略，实际 ${clip(cfgObj().adminPasswordHash, 16)}…`);
    return `POST{evilField:"pwn",adminPasswordHash:"aaa…"}→200 {"ok":true}；config.json 无 evilField；adminPasswordHash 保持=${clip(beforeHash, 16)}…`;
  });

caseDef('C-14', '超长字符串：userAgent≈300KB 被接受、不崩溃、服务仍健康（随后恢复默认值）', 'abnormal',
  '200 接受并完整落盘/回读；GET / 仍 200（进程存活）；无字段级长度上限属口径观察项，记录不判失败',
  async () => {
    const long = 'A'.repeat(300 * 1024);
    const r = await sb.request('POST', '/api/config', { userAgent: long });
    ok(r.status === 200 && r.json?.ok === true, `300KB userAgent 应被接受，实际 ${r.status} ${clip(j(r.json))}`);
    const g = await sb.request('GET', '/api/config');
    ok((g.json.userAgent || '').length === long.length, `回读长度应 ${long.length}，实际 ${(g.json.userAgent || '').length}`);
    ok(cfgObj().userAgent === long, '落盘应完整无损');
    const h = await fetch(sb.baseUrl + '/', { signal: AbortSignal.timeout(5000) });
    await h.arrayBuffer().catch(() => {});
    ok(h.status === 200, `服务应仍健康，GET / 实际 ${h.status}`);
    const r2 = await sb.request('POST', '/api/config', { userAgent: ctx.uaAfter03 });
    ok(r2.status === 200, '恢复 userAgent 应 200');
    return `POST 300KB userAgent→200 {"ok":true}；回读/落盘长度=${long.length}；GET /→${h.status}；已恢复 userAgent=${j(ctx.uaAfter03)}`;
  });

caseDef('C-15', '请求体 >1MB：readBody 1e6 上限保护——请求失败、配置不变、服务存活', 'abnormal',
  '约 1.2MB 的 POST 不得成功保存（连接被服务端中断或非 200）；config.json 不变；admin 进程与 GET / 存活',
  async () => {
    const big = JSON.stringify({ userAgent: 'A'.repeat(1200 * 1024) });
    ok(big.length > 1e6, `构造请求体应 >1e6，实际 ${big.length}`);
    let outcome = '';
    try {
      const res = await fetch(sb.baseUrl + '/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sb.token}` },
        body: big, signal: AbortSignal.timeout(15000),
      });
      const txt = await res.text().catch(() => '');
      outcome = `HTTP ${res.status} ${clip(txt, 120)}`;
    } catch (e) {
      outcome = `fetch 抛错：${e.cause?.code || e.name || ''} ${clip(e.message, 100)}`;
    }
    ok(!/^HTTP 200/.test(outcome), `超限请求不得成功保存，实际 ${outcome}`);
    ok(cfgObj().userAgent === ctx.uaAfter03, `配置不得被超限请求改动，实际 userAgent 长度=${(cfgObj().userAgent || '').length}`);
    const h = await fetch(sb.baseUrl + '/', { signal: AbortSignal.timeout(5000) });
    await h.arrayBuffer().catch(() => {});
    ok(h.status === 200, `服务应存活，GET / 实际 ${h.status}`);
    ok(sb.proc && sb.proc.exitCode === null, `admin 进程应存活，exitCode=${sb.proc?.exitCode}`);
    return `POST 1.2MB → ${outcome}；config.json userAgent 未变（长度 ${(cfgObj().userAgent || '').length}）；GET /→${h.status}；admin 进程存活`;
  });

caseDef('C-16', 'adminPassword 弱口令："abc"/"" → 400 至少 8 位，默认密码未被改动', 'abnormal',
  '两次均 400 {errors:["管理员密码至少 8 位"]}；config.json 哈希不变；admin123 仍可登录',
  async () => {
    const before = cfgObj().adminPasswordHash;
    const ev = [];
    for (const pwd of ['abc', '']) {
      const r = await sb.request('POST', '/api/config', { adminPassword: pwd });
      ok(r.status === 400 && (r.json?.errors || []).some(e => /管理员密码至少 8 位/.test(e)), `adminPassword=${j(pwd)} 应 400「至少 8 位」，实际 ${r.status} ${clip(j(r.json))}`);
      ev.push(`${j(pwd)}→400`);
    }
    ok(cfgObj().adminPasswordHash === before, '失败更新不得改动密码哈希');
    const l = await loginWithRetry('admin123');
    ok(l.status === 200 && l.json?.token, `默认密码应仍可登录，实际 ${l.status} ${clip(j(l.json))}`);
    return `POST adminPassword 序列：${ev.join('，')}；哈希未变；POST /api/login{admin123}→200 含 token`;
  });

// ───────────── interaction ─────────────

caseDef('C-07', '局部更新合并语义：仅提交 concurrency，其余字段保持不变', 'interaction',
  '200 ok:true；concurrency 变为 12；llmModel/llmBaseUrl/outputDir/requestTimeout/userAgent/retryMax/batchSize/autoTuneEnabled/llmApiKey 等未提交字段全部保持',
  async () => {
    const before = (await sb.request('GET', '/api/config')).json;
    const r = await sb.request('POST', '/api/config', { concurrency: 12 });
    ok(r.status === 200 && r.json?.ok === true, `应 200，实际 ${r.status} ${clip(j(r.json))}`);
    const after = (await sb.request('GET', '/api/config')).json;
    ok(after.concurrency === 12, `concurrency 应为 12，实际 ${j(after.concurrency)}`);
    for (const k of ['llmBaseUrl', 'llmApiKey', 'llmModel', 'outputDir', 'requestTimeout', 'userAgent', 'adminPort', 'retryMax', 'batchSize', 'autoTuneEnabled']) {
      ok(j(after[k]) === j(before[k]), `未提交字段 ${k} 应保持 ${j(before[k])}，实际 ${j(after[k])}`);
    }
    return `POST{concurrency:12}→200；GET：concurrency=12，其余 10 个抽查字段逐一相等（含脱敏字段占位符）`;
  });

caseDef('C-17', '脱敏占位符整包回传：GET 响应原样 POST 不被误改', 'interaction',
  '设真实密钥后 GET 得占位符；把 GET 响应整体 POST 回去 → 200；config.json 中 llmApiKey/feishuCookies 明文保持原值（占位符被识别为未修改），回读仍脱敏',
  async () => {
    const setKey = await sb.request('POST', '/api/config', { llmApiKey: 'sk-live-e2e-777', feishuCookies: 'sessionid=XYZ; gr_user_id=abc' });
    ok(setKey.status === 200 && setKey.json?.ok === true, `设置真实密钥应 200，实际 ${setKey.status} ${clip(j(setKey.json))}`);
    const g = await sb.request('GET', '/api/config');
    ok(g.json.llmApiKey === MASK && g.json.feishuCookies === MASK, `前置：GET 应双脱敏，实际 ${j(g.json.llmApiKey)}/${j(g.json.feishuCookies)}`);
    const echo = await sb.request('POST', '/api/config', g.json);
    ok(echo.status === 200 && echo.json?.ok === true, `整包回传应 200，实际 ${echo.status} ${clip(j(echo.json))}`);
    ok(cfgObj().llmApiKey === 'sk-live-e2e-777', `密钥不得被占位符覆盖，实际 ${clip(j(cfgObj().llmApiKey))}`);
    ok(cfgObj().feishuCookies === 'sessionid=XYZ; gr_user_id=abc', `cookies 不得被占位符覆盖，实际 ${clip(j(cfgObj().feishuCookies))}`);
    const g2 = await sb.request('GET', '/api/config');
    ok(g2.json.llmApiKey === MASK && g2.json.feishuCookies === MASK, '回读仍应脱敏');
    return `GET→占位符；原样 POST 回传→200 {"ok":true}；config.json llmApiKey=${clip(j(cfgObj().llmApiKey))} feishuCookies=${clip(j(cfgObj().feishuCookies))}（明文保持）；GET 仍占位符`;
  });

caseDef('C-18', '修改管理员密码：旧密码拒登、新密码可登、哈希双写（会话不因改密吊销——现行口径）', 'interaction',
  "POST {adminPassword:'np#2026x'} → 200；旧密码 admin123 登录 → 401；新密码 /api/login → 200 且新 token 可用；改密前旧 token 仍可用（现行实现：改密仅换哈希不吊销 sessions）；config.json 哈希为 scrypt 加盐形态且 verifyPassword(新密码) 为真",
  async () => {
    const oldToken = sb.token;
    const r = await sb.request('POST', '/api/config', { adminPassword: 'np#2026x' });
    ok(r.status === 200 && r.json?.ok === true, `改密应 200，实际 ${r.status} ${clip(j(r.json))}`);
    // B-02 口径变更：口令 KDF 由「裸 sha256(口令)」升级为「scrypt$盐$哈希」（防彩虹表/同口令同哈希）。
    // 原冻结断言写的是 adminPasswordHash===sha256('np#2026x')，与 B-02 直接矛盾，故改为形态+语义双断言：
    // ① startsWith('scrypt$') 且不再等于 sha256(新密码)（确认迁移生效，而非回退旧算法）；
    // ② verifyPassword(新密码, 落盘哈希)===true / verifyPassword(旧密码, …)===false（语义等价于旧断言）。
    const storedHash = cfgObj().adminPasswordHash;
    ok(String(storedHash).startsWith('scrypt$'), `落盘哈希应为 scrypt 加盐形态，实际 ${clip(storedHash, 16)}…`);
    ok(storedHash !== sha256('np#2026x'), `落盘哈希不应再是裸 sha256(新密码)（B-02 已迁移 scrypt），实际 ${clip(storedHash, 16)}…`);
    ok(verifyPassword('np#2026x', storedHash) === true, 'verifyPassword(新密码, 落盘哈希) 应为 true');
    ok(verifyPassword('admin123', storedHash) === false, 'verifyPassword(旧密码, 落盘哈希) 应为 false');
    const gOld = await sb.request('GET', '/api/config', undefined, { token: oldToken });
    ok(gOld.status === 200, `改密前旧 token 应仍可用（现行口径：改密不吊销会话，仅 logout/过期失效），实际 ${gOld.status} ${clip(j(gOld.json))}`);
    const lOld = await sb.request('POST', '/api/login', { password: 'admin123' }, { token: '' });
    ok(lOld.status === 401, `旧密码应拒登 401，实际 ${lOld.status} ${clip(j(lOld.json))}`);
    const lNew = await loginWithRetry('np#2026x');
    ok(lNew.status === 200 && lNew.json?.token, `新密码应可登录，实际 ${lNew.status} ${clip(j(lNew.json))}`);
    sb.token = lNew.json.token;
    const gNew = await sb.request('GET', '/api/config');
    ok(gNew.status === 200 && 'llmModel' in (gNew.json || {}), `新 token 应可用，实际 ${gNew.status} ${clip(j(gNew.json))}`);
    return `POST adminPassword→200；旧 token GET→${gOld.status}（未吊销）；旧密码登录→${lOld.status}；新密码登录→200 token=${clip(lNew.json.token, 8)}…；新 token GET /api/config→${gNew.status}；哈希=scrypt$…（verifyPassword 新真/旧假）`;
  });

caseDef('C-19', '恢复默认密码 admin123：可登录、配置接口恢复可用、哈希复原', 'interaction',
  "POST {adminPassword:'admin123'} → 200；admin123 登录 → 200；GET /api/config → 200；落盘哈希为 scrypt 形态且 verifyPassword('admin123') 为真",
  async () => {
    const r = await sb.request('POST', '/api/config', { adminPassword: 'admin123' });
    ok(r.status === 200 && r.json?.ok === true, `恢复默认密码应 200，实际 ${r.status} ${clip(j(r.json))}`);
    const l = await loginWithRetry('admin123');
    ok(l.status === 200 && l.json?.token, `admin123 应可登录，实际 ${l.status} ${clip(j(l.json))}`);
    sb.token = l.json.token;
    const g = await sb.request('GET', '/api/config');
    ok(g.status === 200, `GET /api/config 应恢复 200，实际 ${g.status}`);
    // B-02 口径变更（同 C-18）：不再断言 sha256(admin123) 形态，改为 scrypt 形态 + verifyPassword 语义。
    const storedHash = cfgObj().adminPasswordHash;
    ok(String(storedHash).startsWith('scrypt$'), `哈希应为 scrypt 加盐形态，实际 ${clip(storedHash, 16)}…`);
    ok(storedHash !== sha256('admin123'), `哈希不应再是裸 sha256(admin123)（B-02 已迁移 scrypt），实际 ${clip(storedHash, 16)}…`);
    ok(verifyPassword('admin123', storedHash) === true, 'verifyPassword(admin123, 落盘哈希) 应为 true');
    return `POST adminPassword:admin123→200；admin123 登录→200；GET /api/config→${g.status}；哈希=scrypt$…（verifyPassword 为真）`;
  });

// ───────────── runner ─────────────

function printSummary() {
  const pass = results.filter(r => r.status === 'pass').length;
  const fail = results.filter(r => r.status === 'fail').length;
  const blocked = results.filter(r => r.status === 'blocked').length;
  console.log('\n══════ 配置管理域测试结果 ══════');
  for (const r of results) {
    console.log(`CASE-RESULT ${JSON.stringify({ id: r.id, status: r.status })}`);
    const tag = r.status === 'pass' ? '\x1b[32m✓' : r.status === 'blocked' ? '\x1b[33m◌' : '\x1b[31m✗';
    console.log(`${tag} ${r.id} [${r.type}] ${r.name}\x1b[0m`);
    console.log(`    预期：${r.expected}`);
    console.log(`    实际：${r.status === 'pass' ? '符合预期' : r.actual}`);
    if (r.evidence) console.log(`    证据：${r.evidence}`);
  }
  console.log(`\n合计：${results.length} = pass ${pass} + fail ${fail} + blocked ${blocked}`);
}

async function main() {
  let exitCode = 0;
  try {
    sb = await createSandbox({ name: NAME, adminPort: ADMIN_PORT, fixturePort: FIXTURE_PORT });
    console.log(`[sandbox] root=${sb.root} admin=${sb.baseUrl} node_modules=${sb.nodeModulesMode}`);
    await sb.startAdmin();
    console.log(`[sandbox] admin pid=${sb.proc?.pid} 就绪，DB=${sb.dbPath}`);
    const login = await sb.login();
    ok(login.status === 200 && login.token, `admin 登录应成功，实际 ${login.status} ${clip(j(login.json))}`);
    console.log(`[sandbox] admin/admin123 登录成功 token=${clip(login.token, 8)}…`);
  } catch (e) {
    console.error(`\x1b[31m✗ 沙箱搭建失败：${e.message}\x1b[0m\n[admin 日志尾部]\n${sb?.tail(30) || '(无)'}`);
    if (sb) await sb.stopAdmin().catch(() => {});
    process.exit(2);
  }

  for (const c of cases) {
    const started = Date.now();
    try {
      const evidence = await c.fn();
      results.push({ id: c.id, name: c.name, type: c.type, status: 'pass', expected: c.expected, actual: '符合预期', evidence: evidence || '' });
      console.log(`PASS ${c.id}（${Date.now() - started}ms）`);
    } catch (e) {
      results.push({ id: c.id, name: c.name, type: c.type, status: 'fail', expected: c.expected, actual: e.message, evidence: '' });
      console.log(`FAIL ${c.id}（${Date.now() - started}ms）:: ${e.message}\n[admin 日志尾部]\n${sb.tail(15)}`);
      exitCode = 1;
    }
  }

  printSummary();
  mkdirSync(RESULT_DIR, { recursive: true });
  writeFileSync(RESULT_PATH, JSON.stringify({
    domain: '配置管理', adminPort: ADMIN_PORT, fixturePort: FIXTURE_PORT, sandbox: sb.root,
    casesTotal: results.length,
    passed: results.filter(r => r.status === 'pass').length,
    failed: results.filter(r => r.status === 'fail').length,
    blocked: results.filter(r => r.status === 'blocked').length,
    cases: results,
  }, null, 2), 'utf8');
  console.log(`[results] 已写入 ${RESULT_PATH}`);

  // 纪律 4：杀干净进程树；沙箱目录保留作证据（不删目录）
  const stopState = await sb.stopAdmin();
  const fState = await sb.stopFixture();
  let portClosed = false;
  try { const r = await fetch(sb.baseUrl + '/', { signal: AbortSignal.timeout(2000) }); portClosed = r.status !== 200; } catch { portClosed = true; }
  console.log(`[cleanup] stopAdmin=${stopState} stopFixture=${fState} 端口18902已释放=${portClosed} 沙箱目录保留=${sb.root}`);
  if (stopState !== 'stopped') exitCode = 1;
  process.stdout.write('', () => process.exit(exitCode));
}

main();
