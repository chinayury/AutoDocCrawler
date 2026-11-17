// B 域（发布/配置/服务层）行为锁定单测——集成收尾补齐桶 B crossNotes 中「已实证但未落用例」的条目。
// 覆盖（每条均对应桶 B 的一次探针实证，本文件把它固化为可重复断言）：
//   B-01 markdownToWp 表格：单元格内转义竖线 \| 不得被当成列分隔符（splitRow NUL 占位 + 回填）
//   B-02 configStore：scrypt 加盐口令哈希（同口令两次不同、错口令拒验、存量 sha256 仍可验）
//   B-03 auth：账号级失败硬阈值（15min 窗口累计 100 次即锁，与来源 IP 无关）
//   B-04 auth：受信代理显式化（未配置忽略 XFF；配置后取 XFF 左起第一个非受信跳）
//   B-16 paramsWhitelist：ratePerMinute=0 通过清洗（0=不限流）；revalidate/rawHtml 布尔入白
//   B-22 config.mjs：env 严格解析（非法值回退默认，不静默直入 settings）
//   B-23 naming：fm 多行值换行归一；Windows 保留设备名追加后缀
//   B-21 minioStore：.svg 上传带 content-disposition: attachment（防 SVG 内联 XSS）
// 运行：node tests/unit-integration-b.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { reload } from '../src/config/config.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}
const ROOT = join(process.cwd());
// 假 res：send(ctx.res, ...) 只需 writeHead/end（路由 handler 离线直调用，与 unit-imagegen 同口径）
const fakeRes = () => ({ statusCode: 0, body: '', writeHead() { return this; }, end(body) { if (body !== undefined) this.body = body; } });

// store 单例一次性切内存库（账号计数走 kv 持久化）：必须早于任何触库调用，且全程只切一次
const store = await import('../src/db/store.mjs');
store.setDbPath(':memory:');
store.getDb();

// ===== B-01：markdownToWp 表格转义竖线 =====
await test('B-01: 表格单元格内转义竖线 \\| 不被当成列分隔符', async () => {
  const { mdToBlockHtml } = await import('../src/publisher/markdownToWp.mjs');
  const html = mdToBlockHtml('| a \\| b | c |\n| --- | --- |\n| 1 | 3 |\n');
  const ths = (html.match(/<th[ >]/g) || []).length;
  const tds = (html.match(/<td[ >]/g) || []).length;
  assert2(ths === 2, `表头应 2 格（转义竖线不切列），实际 ${ths}`);
  assert2(tds === 2, `数据行应 2 格，实际 ${tds}`);
  assert2(html.includes('a | b') || html.includes('a &#124; b'),
    `竖线应保留在单元格内容里，实际：${html.split('\n')[1]}`);
  // 回归：普通 3 列 + 对齐行不受影响
  const plain = mdToBlockHtml('| A | B | C |\n| --- | :---: | ---: |\n| 1 | 2 | 3 |\n');
  assert2((plain.match(/<th[ >]/g) || []).length === 3, '普通 3 列表头回归');
  assert2((plain.match(/<td[ >]/g) || []).length === 3, '普通 3 列数据行回归');
  assert2(plain.includes('text-align:center'), '对齐样式回归');
});

// ===== B-02：configStore scrypt 口令哈希 =====
await test('B-02: hashPassword 加盐（同口令两次不同）+ verifyPassword 语义 + 存量 sha256 兼容', async () => {
  const { hashPassword, verifyPassword } = await import('../src/config/configStore.mjs');
  const h1 = hashPassword('np#2026x');
  const h2 = hashPassword('np#2026x');
  assert2(h1.startsWith('scrypt$'), `存储形态应为 scrypt$盐$哈希，实际 ${h1.slice(0, 16)}…`);
  assert2(h1 !== h2, '同口令两次哈希应不同（随机盐）');
  assert2(h1.split('$').length === 3 && h1.split('$')[1].length === 32, '盐应为 16 字节 hex');
  assert2(verifyPassword('np#2026x', h1) === true, '正确口令应验过');
  assert2(verifyPassword('np#2026x ', h1) === false, '错口令（尾空格）应拒验');
  assert2(verifyPassword('admin123', h1) === false, '错口令应拒验');
  assert2(verifyPassword('whatever', '') === false, '空哈希应拒验（不因坏数据放行）');
  // 存量 sha256 hex 形态（升级前落盘）仍可验——平滑迁移的关键
  const { createHash } = await import('node:crypto');
  const legacy = createHash('sha256').update('admin123').digest('hex');
  assert2(verifyPassword('admin123', legacy) === true, '存量 sha256 哈希应仍可验');
  assert2(verifyPassword('wrong', legacy) === false, '存量 sha256 哈希错口令应拒验');
});

// ===== B-03：auth 账号级失败硬阈值 =====
await test('B-03: 账号级硬阈值——轮换 100 个来源 IP 失败后进入延迟惩罚', async () => {
  const auth = await import('../src/server/auth.mjs');
  assert2(auth.accountLoginRetryAfterMs() === 0, '初始应放行');
  for (let i = 0; i < 100; i++) auth.recordAccountLoginFail(`10.0.${Math.floor(i / 250)}.${i % 250 + 1}`);
  const after = auth.accountLoginRetryAfterMs();
  assert2(after > 0, `累计 100 次失败（不同来源 IP）后应进入惩罚态，实际 ${after}`);
  assert2(after <= 15 * 60 * 1000, `惩罚时长不应超过 15 分钟，实际 ${after}`);
  // T23②：成功登录清零计数并解除锁定（延迟惩罚口径下的新语义）
  auth.clearAccountLoginFails();
  assert2(auth.accountLoginRetryAfterMs() === 0, 'clearAccountLoginFails 后应放行（计数清零 + 锁定解除）');
  // 重新灌满，供 T23-03 延迟惩罚用例使用
  for (let i = 0; i < 100; i++) auth.recordAccountLoginFail(`172.16.${Math.floor(i / 250)}.${i % 250 + 1}`);
});

// ===== B-04：auth 受信代理显式化（T23①：XFF 改右起第一个非受信跳——伪造首跳不再能旁路首登门）=====
await test('B-04: resolveClientIp——未配置忽略 XFF；受信代理后取右起第一个非受信跳（追加式代理防伪）', async () => {
  const auth = await import('../src/server/auth.mjs');
  const configStore = await import('../src/config/configStore.mjs');
  const mkReq = (remote, xff) => ({ socket: { remoteAddress: remote }, headers: xff ? { 'x-forwarded-for': xff } : {} });
  // getConfigRaw() 返回模块内缓存对象引用——本用例只在内存里改 trustedProxy 后原样还回，
  // 不调 setConfig（不写盘、不创建 data/config.json），对仓库零副作用。
  const cfg = configStore.getConfigRaw();
  const prev = cfg.trustedProxy;
  try {
    cfg.trustedProxy = '';
    assert2(auth.resolveClientIp(mkReq('10.1.2.3', '1.2.3.4, 10.0.0.9')) === '10.1.2.3',
      `未配置受信代理时应忽略 XFF，实际 ${auth.resolveClientIp(mkReq('10.1.2.3', '1.2.3.4, 10.0.0.9'))}`);
    cfg.trustedProxy = '10.1.2.3';
    // 追加式代理防伪：伪造 XFF 首跳 127.0.0.1 经代理追加真实 IP 后变 '127.0.0.1, realIP'，
    // 右起取 realIP（旧左起口径会取到伪造的 127.0.0.1 → F-01 门被整条旁路）
    assert2(auth.resolveClientIp(mkReq('10.1.2.3', '127.0.0.1, 203.0.113.9')) === '203.0.113.9',
      `追加式代理形态（XFF: '127.0.0.1, realIP'）应取 realIP 不被 127.0.0.1 旁路，实际 ${auth.resolveClientIp(mkReq('10.1.2.3', '127.0.0.1, 203.0.113.9'))}`);
    assert2(auth.resolveClientIp(mkReq('10.1.2.3', '1.2.3.4, 10.0.0.9')) === '10.0.0.9',
      `受信代理后应取 XFF 右起第一个非受信跳，实际 ${auth.resolveClientIp(mkReq('10.1.2.3', '1.2.3.4, 10.0.0.9'))}`);
    // 多级受信代理链（全跳受信）：右起扫到链头取最初入口
    cfg.trustedProxy = '10.1.2.3, 10.0.0.9';
    assert2(auth.resolveClientIp(mkReq('10.0.0.9', '1.2.3.4, 10.0.0.9')) === '1.2.3.4',
      `多级受信代理链全跳受信时应取链头最初入口，实际 ${auth.resolveClientIp(mkReq('10.0.0.9', '1.2.3.4, 10.0.0.9'))}`);
    assert2(auth.resolveClientIp(mkReq('9.9.9.9', '1.2.3.4')) === '9.9.9.9',
      '非受信直连方不应采信 XFF');
  } finally { cfg.trustedProxy = prev; }
});

// ===== T23③：账号锁定延迟惩罚（锁定窗口内的尝试插入恒定耗时后照常验密，不再整体 429）=====
await test('T23-03: 登录延迟惩罚——锁定期非回环来源延迟后仍验密（401 非 429）；回环直连来源不受罚', async () => {
  const auth = await import('../src/server/auth.mjs');
  const { Readable } = await import('node:stream');
  const { register } = await import('../src/server/routes/auth.routes.mjs');
  const routes = {};
  register((method, path, handler) => { routes[`${method} ${path}`] = handler; });
  const handler = routes['POST /api/login'];
  assert2(typeof handler === 'function', 'POST /api/login 已注册');
  const mkReq = () => {
    const s = new Readable({ read() {} });
    s.push(JSON.stringify({ password: 'definitely-wrong-password' }));
    s.push(null);
    return { headers: {}, on: (...a) => s.on(...a), destroy: () => s.destroy() };
  };
  const run = async (ip) => {
    const res = fakeRes();
    const t0 = Date.now();
    await handler({ req: mkReq(), res, ip, url: new URL('http://127.0.0.1/api/login') });
    return { ms: Date.now() - t0, body: JSON.parse(res.body || '{}') };
  };
  try {
    const loopback = await run('127.0.0.1');
    assert2(loopback.body.ok === false && loopback.body.error === '密码错误' && !loopback.body.retryAfterMs,
      `锁定期回环直连来源仍可尝试登录（401 密码错误，非 429；实测 ${JSON.stringify(loopback.body)}）`);
    assert2(loopback.ms < 1000, `回环来源不受延迟惩罚（实测 ${loopback.ms}ms）`);
    const remote = await run('198.51.100.7');
    assert2(remote.body.ok === false && remote.body.error === '密码错误' && !remote.body.retryAfterMs,
      `锁定期非回环来源同样走验密路径（401 密码错误而非 429 全拒；实测 ${JSON.stringify(remote.body)}）`);
    assert2(remote.ms >= 1900, `非回环来源插入恒定延迟惩罚（封顶 ${auth.ACCOUNT_DELAY_CAP_MS}ms，实测 ${remote.ms}ms）`);
  } finally {
    auth.clearAccountLoginFails(); // 还原账号级状态，不污染后续用例
  }
});

// ===== B-16：任务级参数白名单 =====
await test('B-16: paramsWhitelist——ratePerMinute=0 通过（0=不限流）；revalidate/rawHtml 布尔入白', async () => {
  const { sanitizeParams } = await import('../src/server/paramsWhitelist.mjs');
  const r = sanitizeParams({ ratePerMinute: 0, revalidate: true, rawHtml: 'true', noImages: false, rateLimitPerMin: -5 });
  assert2(r.params.ratePerMinute === 0, `任务级 0 应通过清洗，实际 ${JSON.stringify(r.params)}`);
  assert2(r.params.revalidate === true, 'revalidate 布尔应入白');
  assert2(r.params.rawHtml === true, "rawHtml:'true' 应宽进为 true");
  assert2(r.params.noImages === false, 'noImages 布尔应入白');
  assert2(!('rateLimitPerMin' in r.params), '非任务级白名单键应被丢弃');
});

// ===== B-22：config.mjs env 严格解析 =====
await test('B-22: CONCURRENCY 非法值回退默认 4；合法值生效', async () => {
  // config 值优先于 env（buildSettings：`c.concurrency || intFromEnv(...)`），要单独验 env 回退路径，
  // 子进程先把内存缓存里的 concurrency 置虚（不写盘、不创建 data/config.json），再加载 config.mjs。
  const probe = join(ROOT, 'data', 'tmp-cfgprobe.mjs');
  await writeFile(probe, [
    "import { getConfigRaw } from '../src/config/configStore.mjs';",
    'getConfigRaw().concurrency = 0; // 内存缓存置虚 → 走 env 回退分支（零磁盘副作用）',
    "const { settings } = await import('../src/config/config.mjs');",
    'console.log(JSON.stringify({ c: settings.concurrency }));',
    '',
  ].join('\n'));
  try {
    const run = env => {
      const r = spawnSync(process.execPath, [probe], { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8' });
      const line = String(r.stdout || '').trim().split('\n').pop();
      return JSON.parse(line);
    };
    assert2(run({ CONCURRENCY: 'abc' }).c === 4, 'CONCURRENCY=abc 应回退默认 4（Number 严格解析拒 NaN）');
    assert2(run({ CONCURRENCY: '20abc' }).c === 4, "CONCURRENCY='20abc' 应回退默认 4（parseInt 前缀宽松口径已收紧）");
    assert2(run({ CONCURRENCY: '0' }).c === 4, 'CONCURRENCY=0 应回退默认 4（min=1 校验）');
    assert2(run({ CONCURRENCY: '-3' }).c === 4, 'CONCURRENCY=-3 应回退默认 4');
    assert2(run({ CONCURRENCY: '6' }).c === 6, 'CONCURRENCY=6 应生效');
  } finally { await rm(probe, { force: true }); reload(); }
});

// ===== B-23：naming fm 换行归一 + Windows 保留设备名 =====
await test('B-23: fm 多行值不截断（换行归一）；sanitize 命中保留设备名追加后缀', async () => {
  const { fm, sanitize } = await import('../src/core/naming.mjs');
  const s = fm({ title: '第一行\n第二行', tags: 'a,b' });
  assert2(!s.includes('title: 第一行\n'), 'front-matter 值内换行必须归一（否则 YAML 解析截断）');
  assert2(/title: "第一行 第二行"/.test(s), `多行值应以空格归一后完整保留，实际：${JSON.stringify(s)}`);
  assert2(sanitize('CON', 40) !== 'CON', 'CON 应追加后缀');
  assert2(sanitize('con.txt', 40) !== 'con.txt', 'con.txt 应追加后缀');
  assert2(sanitize('CONSOLE', 40) === 'CONSOLE', 'CONSOLE 不受影响');
});

// ===== B-21：minio .svg 上传 content-disposition =====
await test('B-21: .svg 对象上传带 content-disposition: attachment（防内联 XSS）', async () => {
  const seen = [];
  const srv = createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, cd: req.headers['content-disposition'] || '', ct: req.headers['content-type'] || '' });
    if (req.method === 'PUT') { res.writeHead(200, { 'ETag': '"x"' }); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end('<ListBucketResult><Name>b</Name></ListBucketResult>'); // exists 探测：无 <Key> → 视为不存在
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const dir = join(tmpdir(), `minio-svg-${Date.now()}`);
  try {
    const { createMinioClient } = await import('../src/publisher/minioStore.mjs');
    const mc = createMinioClient({ endpoint: `http://127.0.0.1:${port}`, bucket: 'b', accessKey: 'ak', secretKey: 'sk', prefix: 'p', timeoutMs: 5000 });
    await mkdir(dir, { recursive: true });
    const svg = join(dir, 'a.svg'); await writeFile(svg, '<svg/>');
    const png = join(dir, 'a.png'); await writeFile(png, 'PNGDATA');
    await mc.uploadImage(svg);
    await mc.uploadImage(png);
    // 只认 PUT 请求（同 URL 先有一次 exists 探测 GET）
    const svgReq = seen.find(r => r.method === 'PUT' && r.url.includes('.svg'));
    const pngReq = seen.find(r => r.method === 'PUT' && r.url.includes('.png'));
    assert2(!!svgReq && /attachment/.test(svgReq.cd), `svg PUT 应带 content-disposition: attachment，实际 ${svgReq && svgReq.cd}`);
    assert2((svgReq?.ct || '').includes('image/svg+xml'), `svg content-type 应正确，实际 ${svgReq?.ct}`);
    assert2(!!pngReq && !/attachment/.test(pngReq.cd), 'png 不应带 attachment（不受影响）');
    mc.close();
  } finally { srv.close(); await rm(dir, { recursive: true, force: true }); }
});

// ===== B-18：首登门（默认密码期匿名 401 / 已认证非豁免 403 / 豁免路由可达）=====
await test('B-18: enforceFirstLoginGate——默认密码+非回环+非豁免路径拒绝；豁免路由与已改密放行', async () => {
  const auth = await import('../src/server/auth.mjs');
  const configStore = await import('../src/config/configStore.mjs');
  const { httpStatusOf } = await import('../src/server/errors.mjs');
  const cfg = configStore.getConfigRaw();
  const prevHash = cfg.adminPasswordHash;
  const throws = (ip, path) => { try { auth.enforceFirstLoginGate(ip, path); return null; } catch (e) { return e; } };
  try {
    cfg.adminPasswordHash = prevHash; // 出厂默认（DEFAULTS 为 sha256('admin123')）→ isDefaultPassword=true
    assert2(auth.isDefaultPassword() === true, '出厂默认口令应被判为默认密码（首登门前置）');
    const e1 = throws('10.0.0.5', '/api/tasks');
    assert2(e1 && httpStatusOf(e1) === 403, `默认密码+非回环+非豁免路径应 403，实际 ${e1 && httpStatusOf(e1)}`);
    assert2(/修改密码/.test(String(e1?.message || '')), `门禁文案应引导改密，实际 ${e1?.message}`);
    assert2(throws('10.0.0.5', '/api/config') === null, '/api/config 豁免（改密闭环必须可达）');
    assert2(throws('10.0.0.5', '/api/logout') === null, '/api/logout 豁免');
    assert2(throws('127.0.0.1', '/api/tasks') === null, '回环 IP 不门禁（本机/沙箱口径不变）');
    // 已改密 → 全放行（内存缓存改哈希，不写盘）
    cfg.adminPasswordHash = configStore.hashPassword('S0me#StrongPass');
    assert2(auth.isDefaultPassword() === false, '改密后不应再判默认密码');
    assert2(throws('10.0.0.5', '/api/tasks') === null, '已改密后非豁免路径应放行');
  } finally { cfg.adminPasswordHash = prevHash; }
});

// ===== T22①：readBody 多字节 UTF-8 跨分段无损 =====
await test('T22-01: readBody 按 Buffer 收集统一解码——中文长 body（>64KB，7 字节分片）往返无损', async () => {
  const { readBody } = await import('../src/server/httpKit.mjs');
  const { Readable } = await import('node:stream');
  const SENTINEL = '发布助手中文正文'.repeat(6000); // ≈144KB（>64KB；7 字节分片必切开多字节字符）
  const payload = JSON.stringify({ markdown: SENTINEL, n: 42 });
  const buf = Buffer.from(payload, 'utf8');
  const chunks = [];
  for (let i = 0; i < buf.length; i += 7) chunks.push(buf.subarray(i, Math.min(i + 7, buf.length)));
  const s = new Readable({ read() {} });
  const req = { headers: {}, on: (...a) => s.on(...a), destroy: () => s.destroy() };
  const p = readBody(req, { maxBytes: 1e7 });
  for (const c of chunks) s.push(c);
  s.push(null);
  const v = await p;
  assert2(v.n === 42, 'JSON 数字字段往返');
  assert2(v.markdown === SENTINEL, `中文长 body 往返无损（实测长度 ${v.markdown?.length}，期望 ${SENTINEL.length}）`);
  assert2(!String(v.markdown).includes('\uFFFD'), '无 U+FFFD 替换符（原字符串拼接实现分片边界即产生损坏）');
});

// ===== T22②：feishu-login 响应脱敏（B-05 凭据不出 API）=====
await test('T22-02: feishu-login 响应复用 accounts.routes 的 maskCookies 脱敏口径', async () => {
  const { maskCookies } = await import('../src/server/routes/accounts.routes.mjs');
  const { MASK } = await import('../src/config/configStore.mjs');
  const masked = maskCookies({ id: 'a1', name: 'n', site: 'feishu.cn', cookies: 'session=SECRET; other=1' });
  assert2(masked.cookies === MASK, `cookies 已脱敏为 MASK（实测 ${masked.cookies}）`);
  assert2(masked.id === 'a1' && masked.name === 'n', '其余字段原样保留（形状不变）');
  assert2(maskCookies({ id: 'a2', cookies: '' }).cookies === '', '空 cookies 不加 MASK（与 accounts.routes 口径一致）');
  // legacy 路由接线源码锚点：成功登录路径依赖浏览器环境（playwright），离线不可执行，静态锚点守住口径
  const src = readFileSync(join(ROOT, 'src', 'server', 'routes', 'feishu.routes.mjs'), 'utf8');
  assert2(src.includes("import { maskCookies } from './accounts.routes.mjs'"), 'maskCookies 复用自 accounts.routes（脱敏口径单一出处）');
  assert2(src.includes('r.account ? maskCookies(r.account) : null'), 'feishu-login 成功响应经 maskCookies 脱敏（明文 cookies 不出 API）');
});

// ===== T22④：调度守护 API（heartbeat 读 / stop 写）=====
await test('T22-04: 调度守护 API——heartbeat 读不到回 null / stop 写入时间戳；两路由均为 admin 鉴权档', async () => {
  const { register } = await import('../src/server/routes/maintenance.routes.mjs');
  const router = await import('../src/server/router.mjs');
  register(router.add);
  const mhb = router.match('GET', '/api/schedule/heartbeat');
  const mstop = router.match('POST', '/api/schedule/stop');
  assert2(mhb && mhb.auth === 'admin', 'GET /api/schedule/heartbeat 为 admin 鉴权档（沿用 admin API 口径）');
  assert2(mstop && mstop.auth === 'admin', 'POST /api/schedule/stop 为 admin 鉴权档');
  // 心跳：未写入 → null 不报错（「没有心跳」是正常状态）
  const resHb0 = fakeRes();
  await mhb.handler({ req: {}, res: resHb0, url: new URL('http://127.0.0.1/api/schedule/heartbeat') });
  const b0 = JSON.parse(resHb0.body);
  assert2(b0.ok === true && b0.heartbeat === null, `心跳未写入时返回 null 不报错（实测 ${resHb0.body}）`);
  // 写心跳（模拟 T07 daemon 每轮写入）→ 原样读回
  store.kvSet('schedule:heartbeat', 1700000000000);
  const resHb1 = fakeRes();
  await mhb.handler({ req: {}, res: resHb1, url: new URL('http://127.0.0.1/api/schedule/heartbeat') });
  const b1 = JSON.parse(resHb1.body);
  assert2(b1.ok === true && b1.heartbeat === 1700000000000, `心跳原样读回（实测 ${resHb1.body}）`);
  // 停止：写入当前时间戳
  const resStop = fakeRes();
  await mstop.handler({ req: {}, res: resStop, url: new URL('http://127.0.0.1/api/schedule/stop') });
  const bs = JSON.parse(resStop.body);
  assert2(bs.ok === true && Number.isFinite(bs.stopAt), `停止标志写入返回 stopAt（实测 ${resStop.body}）`);
  assert2(store.kvGet('schedule:stop') === bs.stopAt, 'kv schedule:stop 已写入同一时间戳（daemon 轮询自查后优雅退出）');
});

// ===== 汇总 =====
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
