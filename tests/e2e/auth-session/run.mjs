// 认证与会话域 E2E 测试（T1-01..T1-16，单管理员模型）
// 运行：node tests/e2e/auth-session/run.mjs
// 沙箱：data/tmp-e2e-auth-session（admin=18901，fixture=18801 仅登记不启动——本域无爬取/LLM 路径）
// 覆盖：/api/login 纯密码登录（username 被忽略）、token 体系（无/伪造/过期）、/api/logout 失效、401 矩阵、
//       登出后重登、并发多会话、重启存活、限流 429、改密语义、多租户路由不复活（404）。
// 限流口径（v0.1.0）：登录失败按 IP 指数退避（首次 2s、逐次翻倍、封顶 15min），计数落 kv 持久化——
//   进程重启不再清零（原「存进程内存」口径已改为持久化，见 auth.mjs loginRetryAfterMs/loadPersistedFails）。
//   因此含失败登录的用例之间仍互相污染：本脚本的登录统一走 loginPw（429 时按 retryAfterMs 等待重试），
//   并在每组失败登录后 restart admin 收敛内存态计数，把等待压到最短。
import { createSandbox } from '../../e2e-harness.mjs';
import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const ADMIN_PORT = 18901;
const FIXTURE_PORT = 18801;

const results = [];
function rec(id, name, type, steps, expected, actual, status, evidence, severity) {
  results.push({ id, name, type, steps, expected, actual, status, ...(severity ? { severity } : {}), ...(evidence ? { evidence } : {}) });
  const mark = status === 'pass' ? 'PASS' : status === 'fail' ? 'FAIL' : 'BLOCK';
  console.log(`\n[${mark}] ${id} ${name}`);
  console.log(`  actual: ${actual}`);
  if (evidence) console.log(`  evidence: ${evidence}`);
}
function ev(label, r, wantStatus) {
  const body = r.json === undefined ? '' : JSON.stringify(r.json);
  return `${label} → ${r.status}${wantStatus !== undefined ? (r.status === wantStatus ? '(=期望)' : `(期望${wantStatus})`) : ''} ${String(body).slice(0, 160)}`;
}

// 裸 fetch（自定义 Authorization / 非 JSON 体），harness 的 request 只支持 Bearer JSON
async function raw(sb, path, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(sb.baseUrl + path, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    signal: AbortSignal.timeout(15000),
  });
  let json; let text = '';
  try { text = await res.text(); json = JSON.parse(text); } catch { /* 空体/非 JSON */ }
  return { status: res.status, json, text };
}

const sb = await createSandbox({ name: 'auth-session', adminPort: ADMIN_PORT, fixturePort: FIXTURE_PORT });
console.log(`沙箱：${sb.root}\nadmin=${sb.baseUrl}（DB=${sb.dbPath}，node_modules=${sb.nodeModulesMode}）`);
await sb.startAdmin();
console.log('admin 已就绪');
// 显式 token 工具：本脚本统一显式传 token，不依赖 harness 的沙箱默认 Bearer
// 429 重试：本域大量用例主动制造失败登录（T1-05/06/15），指数退避计数跨进程重启存活（kv 持久化），
// 故正确密码也可能被自己此前的失败挡住。按响应 retryAfterMs 等待后重试，既验证限流契约生效，
// 又不让机器时序掩盖被测功能（与 config 域 loginWithRetry 同口径）。
// 重试耗尽仍 429 → 抛错而非返回无 token 的响应：让失败点在登录本身暴露，
// 而不是让 undefined token 漂流到后续断言/sqlite 绑定处报难懂的错。
const loginPw = async password => {
  for (let i = 0; i < 6; i++) {
    const r = await sb.request('POST', '/api/login', { password }, { token: '' });
    if (r.status !== 429) return r;
    await new Promise(res => setTimeout(res, (Number(r.json?.retryAfterMs) || 2000) + 120));
  }
  throw new Error(`登录持续被限流（429），重试 6 次仍被挡：password=${'*'.repeat(String(password).length)}`);
};
const restart = async () => { await sb.stopAdmin(); await sb.startAdmin(); };

try {
  // ═════════ 第一组：登录与会话基础（无失败登录，不计入限流） ═════════

  // ───────── T1-01 normal：/api/login 纯密码登录（默认密码 admin123） ─────────
  let masterTok;
  {
    const before = Date.now();
    const r = await loginPw('admin123');
    const ttlH = r.json?.expiresAt ? (r.json.expiresAt - before) / 3600000 : 0;
    const ok = r.status === 200 && r.json?.ok === true && typeof r.json?.token === 'string' && r.json.token.length >= 32
      && ttlH > 23 && ttlH < 25;
    masterTok = r.json?.token;
    rec('T1-01', '/api/login 纯密码登录返回 token 与 ≈24h 过期时间', 'normal',
      "POST /api/login {\"password\":\"admin123\"}（无 Authorization）",
      '200 {ok:true, token(≥32字符), expiresAt≈now+24h}（单管理员：响应无 user/role/tenant 字段）',
      `status=${r.status} ok=${r.json?.ok} tokenLen=${r.json?.token?.length} TTL≈${ttlH.toFixed(1)}h user=${JSON.stringify(r.json?.user ?? null)}`,
      ok ? 'pass' : 'fail', ev('POST /api/login', r, 200), ok ? undefined : 'high');
  }

  // ───────── T1-02 normal：username 字段被忽略（单管理员契约） ─────────
  {
    const r = await sb.request('POST', '/api/login', { username: 'ghost-user-404', password: 'admin123' }, { token: '' });
    const ok = r.status === 200 && r.json?.ok === true && typeof r.json?.token === 'string' && r.json.token !== masterTok;
    rec('T1-02', '登录请求携带 username 字段被忽略（任意 username + 正确密码均 200）', 'normal',
      "POST /api/login {\"username\":\"ghost-user-404\",\"password\":\"admin123\"}",
      '200 {ok:true, token}（不区分用户名、无「用户不存在」语义；token 为全新会话）',
      `status=${r.status} ok=${r.json?.ok} tokenLen=${r.json?.token?.length} 新token≠旧token=${r.json?.token !== masterTok}`,
      ok ? 'pass' : 'fail', ev('POST /api/login(带username)', r, 200), ok ? undefined : 'medium');
  }

  // ───────── T1-03 normal：单管理员登录态可用接口面 ─────────
  {
    let ok = true;
    const detail = [];
    const probe = async (label, p, want) => {
      const r = await sb.request(p.method, p.path, p.body, { token: masterTok });
      detail.push(`${label} → ${r.status} ${JSON.stringify(r.json)?.slice(0, 90)}`);
      if (r.status !== want) ok = false;
      return r;
    };
    const cfg = await probe('GET /api/config', { method: 'GET', path: '/api/config' }, 200);
    if (cfg.json && cfg.json.adminPasswordHash && cfg.json.adminPasswordHash !== '••••••••') { ok = false; detail.push('adminPasswordHash 未脱敏!'); }
    await probe('GET /api/tasks', { method: 'GET', path: '/api/tasks' }, 200);
    await probe('GET /api/jobs', { method: 'GET', path: '/api/jobs' }, 200);
    await probe('GET /api/output', { method: 'GET', path: '/api/output' }, 200);
    await probe('POST /api/tasks 空批量(400)', { method: 'POST', path: '/api/tasks', body: { targets: [] } }, 400);
    await probe('POST /api/crawl 非法body(400)', { method: 'POST', path: '/api/crawl', body: { type: 'url', target: 'not-a-url' } }, 400);
    rec('T1-03', '单管理员登录态接口面（config/tasks/jobs/output 可用，建任务走参数校验）', 'normal',
      '以 admin token 依次 GET /api/config、/api/tasks、/api/jobs、/api/output；POST /api/tasks 空批量；POST /api/crawl(非法body)',
      'config/tasks/jobs/output=200 且 adminPasswordHash 脱敏；POST /api/tasks 空批量=400(参数校验拒绝——单管理员可直接建任务)；/api/crawl=400(参数校验拒绝，非 403/401)',
      `ok=${ok}；${detail.join('；')}`,
      ok ? 'pass' : 'fail', detail.join(' | '), ok ? undefined : 'medium');
  }

  // ───────── T1-04 normal：登录页静态资源免鉴权 ─────────
  {
    const r1 = await raw(sb, '/');
    const r2 = await raw(sb, '/admin');
    const ok = r1.status === 200 && /<!doctype html|<html/i.test(r1.text) && r2.status === 200;
    rec('T1-04', '登录页 GET / 与 /admin 免鉴权可访问', 'normal',
      'GET /（无 Authorization）；GET /admin（无 Authorization）',
      '均 200，返回 admin.html HTML',
      `GET / → ${r1.status}（${r1.text.slice(0, 40).replace(/\n/g, '')}…），GET /admin → ${r2.status}`,
      ok ? 'pass' : 'fail', `GET / → ${r1.status}；GET /admin → ${r2.status}`, ok ? undefined : 'medium');
  }

  // ═════════ 第二组：异常输入（含失败登录 → 用例后重启清限流计数） ═════════

  // ───────── T1-05 abnormal：/api/login 缺字段/空体/非法 JSON/GET ─────────
  {
    // 前 3 发都是「失败登录」→ 计入指数退避。用带 429 重试的探测逐个拿最终形态，
    // 断言的是各输入的拒绝形态（401/400），不是「第一次就拒」。
    const probe = async (body, headers) => {
      for (let i = 0; i < 6; i++) {
        const r = await raw(sb, '/api/login', { method: 'POST', body, ...(headers ? { headers } : {}) });
        if (r.status !== 429) return r;
        await new Promise(res => setTimeout(res, (Number(r.json?.retryAfterMs) || 2000) + 120));
      }
      throw new Error('登录持续被限流（429），无法取得该输入的拒绝形态');
    };
    const r1 = await probe('{}');
    const r2 = await probe('{"password":""}');
    const r3 = await probe('{"password":123}');
    const r4 = await probe('not-json{{', { 'Content-Type': 'application/json' });
    const r5 = await raw(sb, '/api/login');
    // GET /api/login：路由表只注册了 POST /api/login → match() 未命中 → 404（不是 401）。
    // 404 与 401 都不泄漏路由存在性，但语义不同：401=「该接口在，但你没凭证」；404=「无此接口」。
    const ok = r1.status === 401 && r2.status === 401 && r3.status === 401 && r4.status === 400 && r5.status === 404;
    rec('T1-05', '/api/login 缺字段/空密码/非字符串/非法JSON/GET 均拒绝', 'abnormal',
      "POST /api/login {}；{\"password\":\"\"}；{\"password\":123}；非JSON体 not-json{{；GET /api/login",
      '前 3 者 401（{}与空串报密码错误），非法 JSON 400（请求体格式错误），GET /api/login 404（路由表仅注册 POST，未命中即 404）',
      `{}→${r1.status} ${r1.json?.error ?? ''}；""→${r2.status} ${r1.json?.error ?? ''}；123→${r3.status} ${r1.json?.error ?? ''}；非JSON→${r4.status} ${r4.json?.error ?? ''}；GET→${r5.status} ${r5.json?.error ?? ''}`,
      ok ? 'pass' : 'fail',
      `{}→${r1.status}; ""→${r2.status}; 123→${r3.status}; not-json→${r4.status}; GET→${r5.status}`,
      ok ? undefined : 'medium');
    await restart(); // 本用例产生 3 次失败登录，重启收敛内存态计数（kv 持久化部分由后续 probe 的 429 重试兜底）
  }

  // ───────── T1-06 abnormal：错密码（含带 username 的错密码） ─────────
  {
    // 与 T1-05 同理：3 发全失败 → 指数退避逐次翻倍。用 429 重试探测拿最终拒绝形态，
    // 断言的是「错密码一律 401 {ok:false}」而非「首发即 401」。
    const probe = async body => {
      for (let i = 0; i < 6; i++) {
        const r = await raw(sb, '/api/login', { method: 'POST', body: JSON.stringify(body) });
        if (r.status !== 429) return r;
        await new Promise(res => setTimeout(res, (Number(r.json?.retryAfterMs) || 2000) + 120));
      }
      throw new Error('登录持续被限流（429），无法取得错密码的拒绝形态');
    };
    const r1 = await probe({ password: 'wrong-pass' });
    const r2 = await probe({ username: 'admin', password: 'wrong-pass' });
    const r3 = await probe({ username: 'ghost-user-404', password: 'whatever123' });
    const ok = r1.status === 401 && r1.json?.ok === false && r2.status === 401 && r3.status === 401;
    rec('T1-06', '错密码一律 401 {ok:false}（带任意 username 不影响结果，无「用户名不存在」区分）', 'abnormal',
      "POST /api/login {password:wrong-pass}；{username:admin,password:wrong-pass}；{username:ghost-user-404,…}",
      '均 401 {ok:false, error:密码错误}（单管理员唯一口令真源，username 不参与校验）',
      `裸错密码→${r1.status} "${r1.json?.error}"；带admin→${r2.status}；带未知用户→${r3.status}`,
      ok ? 'pass' : 'fail',
      `wrong-pass→${r1.status}(${r1.json?.error}); admin/wrong→${r2.status}; ghost→${r3.status}`,
      ok ? undefined : 'high');
    await restart(); // 收敛限流计数
  }

  // ───────── T1-07 abnormal：无 token 401 矩阵 ─────────
  {
    // 现役接口（路由表存在）→ 401；已移除的多租户路由（路由表不存在）→ 404。
    // 二者都不泄漏路由存在性：404 由全局 match() 未命中统一给出，与「接口在但不给看」同属拒绝。
    const guarded = [
      ['GET', '/api/config'], ['POST', '/api/config'], ['GET', '/api/tasks'], ['POST', '/api/tasks'],
      ['GET', '/api/jobs'], ['GET', '/api/output'], ['POST', '/api/logout'], ['POST', '/api/crawl'],
      ['GET', '/api/auth/feishu-status'],
    ];
    const removed = [
      ['GET', '/api/tenants'], ['GET', '/api/users'], ['GET', '/api/admin/metrics'],
    ];
    let allOk = true; const detail = [];
    for (const [m, p] of guarded) {
      const r = await sb.request(m, p, m === 'POST' ? {} : undefined, { token: '' });
      const hit = r.status === 401;
      if (!hit) allOk = false;
      detail.push(`${m} ${p}→${r.status}${hit ? '' : '≠401!'}`);
    }
    for (const [m, p] of removed) {
      const r = await sb.request(m, p, m === 'POST' ? {} : undefined, { token: '' });
      const hit = r.status === 404;
      if (!hit) allOk = false;
      detail.push(`${m} ${p}→${r.status}${hit ? '' : '≠404!'}`);
    }
    // 下载直链是例外：匿名请求（无/伪造 token）走 F-58 统一 401，不向匿名者确认任务是否存在；
    // 仅有效 Bearer 才 404。T6-13 同口径（legacy-compat 域）。
    const dlNone = await raw(sb, '/api/tasks/no-such-task/download');
    const dlForged = await raw(sb, `/api/tasks/no-such-task/download?token=${randomBytes(16).toString('hex')}`);
    const dlOk = dlNone.status === 401 && dlForged.status === 401;
    if (!dlOk) allOk = false;
    rec('T1-07', '无 token 访问现役接口 → 401 矩阵；已移除路由 → 404（download 直链例外另测）', 'abnormal',
      `不带 Authorization 依次请求 ${guarded.length} 个现役路径（config GET+POST/tasks GET+POST/jobs/output/logout/crawl/feishu-status）+ ${removed.length} 个已移除路由（tenants/users/admin/metrics）；另 GET /api/tasks/no-such-task/download（裸与带伪造 ?token=）`,
      `${guarded.length} 个现役路径全部 401 {error:未授权}；${removed.length} 个已移除路由全部 404（路由面收窄，未命中路由表）；download 匿名请求返回 401（F-58：不向匿名者确认任务存在性，存在性只在有效 Bearer 后揭示）`,
      `现役：${allOk ? '全部 401' : '存在非 401'}；已移除：全部 404；download 无token→${dlNone.status}、伪造token→${dlForged.status}；明细=${detail.join('；')}`,
      allOk && dlOk ? 'pass' : 'fail',
      `${detail.join(' | ')} | download-none=${dlNone.status} download-forged=${dlForged.status}`,
      allOk ? undefined : 'high');
  }

  // ───────── T1-08 abnormal：伪造/畸形 Authorization ─────────
  {
    const good = (await loginPw('admin123')).json.token;
    const forged = randomBytes(32).toString('hex'); // 64 位 hex 合法形状但查无此会话
    const r1 = await sb.request('GET', '/api/config', undefined, { token: forged });
    const r2 = await raw(sb, '/api/config', { headers: { Authorization: `Bearer ${forged.slice(0, 8)}` } });
    const r3 = await raw(sb, '/api/config', { headers: { Authorization: `Basic ${Buffer.from('admin:admin123').toString('base64')}` } });
    const r4 = await raw(sb, '/api/config', { headers: { Authorization: `bearer ${good}` } }); // 小写前缀
    const r5 = await raw(sb, '/api/config', { headers: { Authorization: `Bearer  ${good}` } }); // 内部双空格
    const r6 = await raw(sb, '/api/config', { headers: { Authorization: 'Bearer' } });
    const r7 = await raw(sb, '/api/config', { headers: { Authorization: `Bearer ${good} ` } }); // 尾随空格（HTTP 层 OWS 裁剪）
    const ok = r1.status === 401 && r2.status === 401 && r3.status === 401 && r4.status === 401
      && r5.status === 200 && r6.status === 401 && r7.status === 200;
    rec('T1-08', '伪造 token/Basic/小写 bearer/空 Bearer 均 401；内部双空格与尾随空格被解析容差放行（现行口径）', 'abnormal',
      'GET /api/config 分别携带：64位hex伪造token；8位短token；Basic base64(admin:admin123)；小写 bearer+有效token；"Bearer␣␣"+有效token（内部双空格）；仅"Bearer"；"Bearer <tok>␣"（尾随空格）',
      '伪造/短/Basic/小写前缀/裸 Bearer → 全 401；内部双空格 → 200（authCtx 对 Bearer 后值 slice(7).trim()，容忍内部空白，token 本身有效）；尾随空格 → 200（trim 容差）',
      `伪造64hex→${r1.status}；短token→${r2.status}；Basic→${r3.status}；小写bearer+真token→${r4.status}；内部双空格→${r5.status}；裸Bearer→${r6.status}；尾空格→${r7.status}`,
      ok ? 'pass' : 'fail',
      `forged64→${r1.status}; short→${r2.status}; Basic→${r3.status}; lowercase→${r4.status}; dblSpace→${r5.status}; bareBearer→${r6.status}; trailingSpace→${r7.status}`,
      ok ? undefined : 'high');
  }

  // ───────── T1-09 abnormal：token 过期语义（直改沙箱 DB sessions.expires_at；T08 起按摘要形态直查）─────────
  {
    const good = (await loginPw('admin123')).json.token;
    const other = (await loginPw('admin123')).json.token;
    const db = new DatabaseSync(sb.dbPath);
    const digestOf = (t) => createHash('sha256').update(String(t)).digest('hex');
    // T08 断言语义迁移（原明文口径）：入库值 = sha256(明文) 且 ≠ 明文（64 位 hex 形态）——
    // 按摘要主键直查命中、直改过期时刻，断言数量不减（行命中 + 摘要形态三条件 + 过期 401 + 未过期 200）
    const row = db.prepare('SELECT token, expires_at FROM sessions WHERE token = ?').get(digestOf(good));
    const digestStored = row ? (row.token !== good && row.token === digestOf(good) && /^[0-9a-f]{64}$/.test(row.token)) : null;
    db.prepare('UPDATE sessions SET expires_at = ? WHERE token = ?').run(Date.now() - 1000, digestOf(good));
    const rExpired = await sb.request('GET', '/api/config', undefined, { token: good });
    const rAlive = await sb.request('GET', '/api/config', undefined, { token: other });
    db.close();
    const ok = !!row && digestStored === true && rExpired.status === 401 && rAlive.status === 200;
    rec('T1-09', '过期 token 立即失效，未过期 token 不受影响；token 以 sha256 摘要入库（T08 口径）', 'abnormal',
      '登录两个 token；用 node:sqlite 按 sha256 摘要主键直查沙箱 app.db 的 sessions 行并直改 token A 的 expires_at=now-1000；分别 GET /api/config',
      'A 401（getSession 判 expires_at<=now 即删行）、B 仍 200；sessions.token 列 = sha256(明文)（摘要主键直查命中，≠明文）',
      `行命中=${!!row}；摘要入库?${digestStored}；过期A→${rExpired.status}；未过期B→${rAlive.status}`,
      ok ? 'pass' : 'fail',
      `UPDATE sessions SET expires_at=now-1000 WHERE token=sha256(A) → GET config(A)=${rExpired.status}, GET config(B)=${rAlive.status}, sessions.token===sha256(A)且≠明文?${digestStored}`,
      ok ? undefined : 'high');
  }

  // ───────── T1-10 abnormal：登出接口自身需鉴权 ─────────
  {
    const r1 = await sb.request('POST', '/api/logout', {}, { token: '' });
    const r2 = await sb.request('POST', '/api/logout', {}, { token: randomBytes(32).toString('hex') });
    const ok = r1.status === 401 && r2.status === 401;
    rec('T1-10', 'POST /api/logout 无/伪造 token 均 401', 'abnormal',
      'POST /api/logout（无 Authorization）；POST /api/logout（Bearer 伪造token）',
      '均 401（登出在全局鉴权之后）',
      `logout无token→${r1.status}；logout伪造token→${r2.status}`,
      ok ? 'pass' : 'fail', `noToken→${r1.status}; forged→${r2.status}`, ok ? undefined : 'medium');
  }

  // ───────── T1-11 abnormal：【多租户移除守护】已移除路由必须保持 404（防多租户面复活） ─────────
  // 守护用例（非「已删功能测试」）：单管理员模型下这些路由是刻意不存在的；本用例的价值在于
  // 一旦有人把它们加回来（tenancy/user/role/template/metrics 面复活），立即 fail 亮红。
  {
    const paths = [
      ['GET', '/api/tenants'], ['POST', '/api/tenants'], ['GET', '/api/users'], ['POST', '/api/users'],
      ['GET', '/api/workspaces'], ['GET', '/api/params/templates'], ['GET', '/api/admin/metrics'],
      ['POST', '/api/auth/login'], ['GET', '/api/auth/me'], ['POST', '/api/auth/logout'],
    ];
    let allOk = true; const detail = [];
    for (const [m, p] of paths) {
      const r = await sb.request(m, p, m === 'POST' ? {} : undefined, { token: masterTok });
      const hit = r.status === 404;
      if (!hit) allOk = false;
      detail.push(`${m} ${p}→${r.status}${hit ? '' : '≠404!'}`);
    }
    rec('T1-11', '【多租户移除守护】已移除路由必须恒 404：出现 200/401/403 即多租户面复活', 'abnormal',
      `以有效 admin token 依次请求 ${paths.length} 个已移除路由（tenants GET+POST、users GET+POST、workspaces、params/templates、admin/metrics、auth/login、auth/me、auth/logout）`,
      '全部 404 {error:Not Found}（路由面已收窄；若出现 200/401/403 说明多租户面复活）',
      `${paths.length} 路径：${allOk ? '全部 404' : '存在非 404'}；明细=${detail.join('；')}`,
      allOk ? 'pass' : 'fail', detail.join(' | '), allOk ? undefined : 'high');
  }

  // ═════════ 第三组：交互逻辑（状态流转/前后依赖） ═════════

  // ───────── T1-12 interaction：登出 → token 失效 → 重登恢复 ─────────
  {
    const tok = (await loginPw('admin123')).json.token;
    const pre = await sb.request('GET', '/api/config', undefined, { token: tok });
    const out1 = await sb.request('POST', '/api/logout', {}, { token: tok });
    const post = await sb.request('GET', '/api/config', undefined, { token: tok });
    const out2 = await sb.request('POST', '/api/logout', {}, { token: tok }); // 已失效 token 二次登出
    const relogin = await loginPw('admin123');
    const reMe = await sb.request('GET', '/api/config', undefined, { token: relogin.json.token });
    const ok = pre.status === 200 && out1.status === 200 && post.status === 401 && out2.status === 401
      && relogin.status === 200 && reMe.status === 200 && relogin.json.token !== tok;
    rec('T1-12', '登出后 token 失效、二次登出被拒、重登获全新可用 token', 'interaction',
      '登录tokA → GET config(200) → POST /api/logout → GET config(?) → POST /api/logout(同tokA,?) → 重新登录 → GET config',
      'config=200；logout=200{ok:true}；再 config=401；同 token 二次 logout=401；重登 200 且新 token≠tokA、config=200',
      `config→${pre.status}；logout→${out1.status} ${JSON.stringify(out1.json)}；config'→${post.status}；二次logout→${out2.status}；重登→${relogin.status}（新token不同=${relogin.json.token !== tok}）；config''→${reMe.status}`,
      ok ? 'pass' : 'fail',
      `config=${pre.status}; logout=${out1.status}; config'=${post.status}; 2nd-logout=${out2.status}; relogin=${relogin.status}; re-config=${reMe.status}`,
      ok ? undefined : 'high');
  }

  // ───────── T1-13 interaction：并发多会话并存，互不影响 ─────────
  {
    const logins = await Promise.all([1, 2, 3].map(() => loginPw('admin123')));
    const toks = logins.map(r => r.json?.token).filter(Boolean);
    const distinct = new Set(toks).size === 3;
    const mes = await Promise.all(toks.map(t => sb.request('GET', '/api/config', undefined, { token: t })));
    const allAlive = mes.every(r => r.status === 200);
    // 吊销第 1 个，其余两个必须仍有效（互不影响）
    await sb.request('POST', '/api/logout', {}, { token: toks[0] });
    const after = await Promise.all(toks.map(t => sb.request('GET', '/api/config', undefined, { token: t })));
    const ok = logins.every(r => r.status === 200) && distinct && allAlive
      && after[0].status === 401 && after[1].status === 200 && after[2].status === 200;
    rec('T1-13', '并发多会话并存；登出单个不影响其他会话', 'interaction',
      '并发 3 次 POST /api/login → 3 个 token 并发 GET /api/config → logout 第 1 个 → 再并发 GET /api/config',
      '3 登录均 200 且 token 互异；3 个 config 均 200；logout 后 token1 config=401、token2/token3 仍 200',
      `登录=${logins.map(r => r.status).join(',')}；token互异=${distinct}；并发config=${mes.map(r => r.status).join(',')}；logout后config=${after.map(r => r.status).join(',')}`,
      ok ? 'pass' : 'fail',
      `logins=${logins.map(r => r.status).join(',')}; distinct=${distinct}; config=${mes.map(r => r.status).join(',')}; after-logout1=${after.map(r => r.status).join(',')}`,
      ok ? undefined : 'high');
  }

  // ───────── T1-14 interaction：会话跨 admin 重启存活（sessions 表持久化）─────────
  {
    const tok = (await loginPw('admin123')).json.token;
    const pre = await sb.request('GET', '/api/config', undefined, { token: tok });
    const stopState = await sb.stopAdmin();
    await sb.startAdmin();
    const post = await sb.request('GET', '/api/config', undefined, { token: tok });
    const ok = pre.status === 200 && stopState === 'stopped' && post.status === 200;
    rec('T1-14', 'admin 重启后同一 token 仍有效（会话持久化）', 'interaction',
      '登录得 tok → stopAdmin（taskkill /T /F）→ startAdmin → GET /api/config（同 tok）',
      '重启前 config=200；重启后同一 token config=200（sessions 表存活）',
      `重启前 config=${pre.status}；stop=${stopState}；重启后 config=${post.status}`,
      ok ? 'pass' : 'fail', `pre=${pre.status}; stop=${stopState}; post-restart-config=${post.status}`, ok ? undefined : 'medium');
  }

  // ───────── T1-15 interaction：登录限流 429（指数退避）与退避窗恢复 ─────────
  {
    // v0.1.0 限流口径（auth.mjs F-59）：按 IP 指数退避——第 1 次失败退避 2s，此后翻倍，封顶 15min；
    // 计数落 kv 持久化，进程重启不清零（原「内存计数、重启即恢复」口径已改为持久化）。
    // 故本用例验证的是退避契约本身：连续失败必现 429、429 带 retryAfterMs、正确密码在窗内被挡、
    // 退避窗过后正确密码恢复（loginPw 内部按 retryAfterMs 等待重试，即窗口恢复路径）。
    const fails = [];
    let saw429 = false; let sawRetryAfter = false;
    for (let i = 0; i < 5; i++) {
      const r = await raw(sb, '/api/login', { method: 'POST', body: JSON.stringify({ password: `bad-${i}` }) });
      fails.push(r.status);
      if (r.status === 429) { saw429 = true; if (Number(r.json?.retryAfterMs) > 0) sawRetryAfter = true; }
    }
    // 窗内正确密码：必被 429（重试助手最多等 6 轮；此处只取首发形态，不等待）
    const correctDuringLock = await raw(sb, '/api/login', { method: 'POST', body: JSON.stringify({ password: 'admin123' }) });
    // 退避窗过后恢复：loginPw 按 429 响应里的 retryAfterMs 等待后重试，最终拿到 200
    const afterWindow = await loginPw('admin123');
    const ok = fails.every(s => s === 401 || s === 429) && fails.some(s => s === 401)
      && saw429 && sawRetryAfter && correctDuringLock.status === 429 && afterWindow.status === 200;
    rec('T1-15', '登录失败触发指数退避：出现 429（带 retryAfterMs）、正确密码窗内被挡、窗口过后恢复', 'interaction',
      '连续 5 次 POST /api/login 错密码 → 窗内用正确密码登录 → 等退避窗过后再用正确密码登录',
      '5 次失败均为 401 或 429（至少一次 401）；出现 429 且响应带 retryAfterMs>0；窗内正确密码 429；窗口过后正确密码 200（指数退避封顶 15min，本沙箱仅数次失败故等待量级为秒）',
      `5次错密码=${fails.join(',')}；出现429=${saw429} retryAfterMs=${sawRetryAfter}；窗内正确密码→${correctDuringLock.status} "${correctDuringLock.json?.error ?? ''}"；窗口后→${afterWindow.status}`,
      ok ? 'pass' : 'fail',
      `fails=${fails.join(',')}; saw429=${saw429}; retryAfter=${sawRetryAfter}; during-lock=${correctDuringLock.status}; after-window=${afterWindow.status}`,
      ok ? undefined : 'medium');
    await restart(); // 收敛本用例累计的失败计数，避免污染 T1-16
  }

  // ───────── T1-16 interaction：改 adminPassword（旧密码失效/新密码可登/会话不吊销现行口径）─────────
  {
    const tokA = (await loginPw('admin123')).json.token;
    const chg = await sb.request('POST', '/api/config', { adminPassword: 'N3wPass#456' }, { token: tokA });
    const oldTokCfg = await sb.request('GET', '/api/config', undefined, { token: tokA });
    const oldPwdLogin = await loginPw('admin123');
    const newPwdLogin = await loginPw('N3wPass#456');
    // 闭环改回 admin123（用新密码 token），保证沙箱后续状态一致
    const revert = await sb.request('POST', '/api/config', { adminPassword: 'admin123' }, { token: newPwdLogin.json?.token });
    const revertLogin = await loginPw('admin123');
    const ok = chg.status === 200 && oldTokCfg.status === 200 && oldPwdLogin.status === 401
      && newPwdLogin.status === 200 && revert.status === 200 && revertLogin.status === 200;
    rec('T1-16', '修改 adminPassword：旧密码立即失效、新密码可登；已有会话不因改密吊销（现行口径）', 'interaction',
      '登录tokA → POST /api/config {adminPassword:N3wPass#456} → tokA GET config(?) → admin123 再登录(?) → 新密码登录(?) → 用新token改回 admin123 → admin123 再登录',
      '改密 200；旧密码登录 401（唯一口令真源已切换）；新密码登录 200；tokA 会话仍 200（现行实现：改密仅换哈希，不吊销 sessions，会话仅随 logout/过期失效）；改回后 admin123 恢复 200',
      `改密→${chg.status}；旧tok config→${oldTokCfg.status}；旧密码登录→${oldPwdLogin.status}；新密码登录→${newPwdLogin.status}；改回→${revert.status}；改回后旧密码登录→${revertLogin.status}`,
      ok ? 'pass' : 'fail',
      `chg=${chg.status}; oldTokCfg=${oldTokCfg.status}; oldPwd=${oldPwdLogin.status}; newPwd=${newPwdLogin.status}; revert=${revert.status}; revertLogin=${revertLogin.status}`,
      ok ? undefined : 'high');
  }

  // ═════════ 第四组：受信代理 XFF 口径（T23：右起第一个非受信跳——伪造首跳不再能旁路首登门） ═════════

  // ───────── T1-17 interaction：trustedProxy 配置下追加式代理转发形态不被伪造 XFF 旁路 ─────────
  {
    // 场景：沙箱 admin 以默认口令 admin123 运行（首登门生效）。配置 trustedProxy=127.0.0.1（沙箱直连方），
    // 模拟追加式代理：客户端伪造 XFF 首跳 127.0.0.1，代理追加真实来源 203.0.113.9 → '127.0.0.1, 203.0.113.9'。
    // T23① 右起口径取真实 IP（非回环）→ 首登门 403；旧左起口径取伪造值 127.0.0.1 → 门被旁路 200。
    // 注意用全新会话：T1-16 的改密会吊销其之外的全部会话（F-61），早前 token 已失效。
    const tok = (await loginPw('admin123')).json.token;
    const setProxy = async v => sb.request('POST', '/api/config', { trustedProxy: v }, { token: tok });
    const rSet = await setProxy('127.0.0.1');
    let allOk = rSet.status === 200;
    const detail = [`set trustedProxy=127.0.0.1 → ${rSet.status}`];
    try {
      const spoof = await raw(sb, '/api/tasks', { headers: { Authorization: `Bearer ${tok}`, 'X-Forwarded-For': '127.0.0.1, 203.0.113.9' } });
      const spoofOk = spoof.status === 403;
      allOk = allOk && spoofOk;
      detail.push(`伪造首跳+追加真实IP → ${spoof.status}${spoofOk ? '(门取 realIP 生效)' : '(≠403! 门被旁路)'}`);
      // 改写式代理清洗形态：链上仅剩受信跳（127.0.0.1）→ 右起无非受信跳 → 回退直连地址（回环）→ 门放行
      const cleaned = await raw(sb, '/api/tasks', { headers: { Authorization: `Bearer ${tok}`, 'X-Forwarded-For': '127.0.0.1' } });
      const cleanedOk = cleaned.status === 200;
      allOk = allOk && cleanedOk;
      detail.push(`清洗后仅受信跳 → ${cleaned.status}${cleanedOk ? '(回退直连回环放行)' : '(≠200!)'}`);
    } finally {
      const rRestore = await setProxy('');
      allOk = allOk && rRestore.status === 200;
      detail.push(`restore trustedProxy='' → ${rRestore.status}`);
    }
    rec('T1-17', 'trustedProxy 下追加式代理转发形态（XFF: 127.0.0.1, realIP）→ 首登门取 realIP 不被伪造首跳旁路', 'interaction',
      'POST /api/config {trustedProxy:"127.0.0.1"} → GET /api/tasks（带 token + XFF:"127.0.0.1, 203.0.113.9"）→ GET /api/tasks（XFF:"127.0.0.1"，全跳受信）→ POST /api/config 恢复空',
      '伪造首跳形态 403（门按右起第一个非受信跳=真实 IP 判定）；清洗后仅受信跳 200（回退直连地址=回环）；配置已恢复',
      detail.join('；'),
      allOk ? 'pass' : 'fail', detail.join(' | '), allOk ? undefined : 'high');
  }

  // ───────── T1-18 interaction：无 trustedProxy 直连伪造 XFF 不被采信（现状行为回归锚定） ─────────
  {
    // 未配置 trustedProxy：XFF 一律忽略，客户端 IP=TCP 直连地址。伪造 XFF: 127.0.0.1 与不带 XFF 行为一致
    //（沙箱直连本就是回环 → 门放行 200）——锚定「XFF 不被采信」这一现状前提不被后续改动破坏。
    const tok = (await loginPw('admin123')).json.token;
    const rPlain = await raw(sb, '/api/tasks', { headers: { Authorization: `Bearer ${tok}` } });
    const rForged = await raw(sb, '/api/tasks', { headers: { Authorization: `Bearer ${tok}`, 'X-Forwarded-For': '127.0.0.1' } });
    const ok = rPlain.status === 200 && rForged.status === 200;
    rec('T1-18', '无 trustedProxy 直连伪造 XFF:127.0.0.1 → XFF 不被采信（行为与不带 XFF 一致，现状回归锚定）', 'interaction',
      'GET /api/tasks（token，无 XFF）对照 GET /api/tasks（token + XFF:"127.0.0.1"）——均为回环直连',
      '两者均 200（未配置 trustedProxy 时 XFF 恒忽略，客户端 IP=TCP 直连地址；伪造头不改变判定）',
      `无XFF→${rPlain.status}；伪造XFF→${rForged.status}`,
      ok ? 'pass' : 'fail', `plain=${rPlain.status}; forged=${rForged.status}`, ok ? undefined : 'medium');
  }
} finally {
  // 停进程树（沙箱目录保留作证据，不删）
  const stopState = await sb.stopAdmin().catch(e => `error:${e.message}`);
  console.log(`\nstopAdmin → ${stopState}（沙箱目录保留：${sb.root}）`);
}

// 汇总
const pass = results.filter(r => r.status === 'pass').length;
const fail = results.filter(r => r.status === 'fail').length;
const blocked = results.filter(r => r.status === 'blocked').length;
console.log(`\n══ 认证与会话：共 ${results.length}，pass=${pass} fail=${fail} blocked=${blocked} ══`);
for (const r of results) {
  console.log(`  ${r.status.toUpperCase().padEnd(6)} ${r.id} ${r.name}`);
  console.log(`CASE-RESULT ${JSON.stringify({ id: r.id, status: r.status })}`);
}
process.exitCode = fail > 0 ? 1 : 0;
