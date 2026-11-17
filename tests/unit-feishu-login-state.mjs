// 飞书登录态检测单元测试（T24④：网络探测主判据 / cookie 形态回退 / reason 区分）
// 运行：node tests/unit-feishu-login-state.mjs；断言失败即非零退出。
// 离线：stub 全局 fetch（checkFeishuLogin 经 fetch 探测 https://www.feishu.cn/），零外网。
// 背景真空缺：unit-feishu-headless.mjs 仅覆盖 resolveFeishuHeadless 平台判定，不覆盖 :56 的
// 登录态判定——本文件补齐「探测主判据 / 探测不可达回退 cookie 形态 / reason 如实区分」。
import { checkFeishuLogin } from '../src/server/feishuAuth.mjs';

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok - ${msg}`); }
  else { failed++; console.error(`  FAIL - ${msg}`); }
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(a === e, `${msg}${a === e ? '' : `（期望 ${e}，实际 ${a}）`}`);
}

// fetch stub：按脚本形态回放（pageOk 页面 / passport 登录页 / 网络异常）；结束恢复原实现
const realFetch = globalThis.fetch;
const probeLogins = []; // 记录每次探测携带的 Cookie 头（确认探测真用了给定 cookie 串）
function stubFetch(impl) { globalThis.fetch = async (url, opts) => { probeLogins.push(String(opts?.headers?.Cookie ?? '')); return impl(url, opts); }; }

// 各用例用不同 cookie 串规避模块内 30s 探测缓存（同串结果会被缓存复用）
const cookieWithSession = n => `web_id=aaa${n}; session=SESSIONVALUE${n}; other=x`;
const cookieNoSession = n => `web_id=bbb${n}; other=x`;

try {
  // ── 1. 探测成功 + 页面呈现登录态 → 已登录（主判据；cookie 形态仅透出不参与判定）──
  stubFetch(async () => ({ url: 'https://www.feishu.cn/', text: async () => '<html>工作台 avatar</html>' }));
  let r = await checkFeishuLogin({ cookies: cookieNoSession(1) });
  eq(r.loggedIn, true, '页面呈现登录态 → 已登录（探测主判据，不要求 cookie 含 session）');
  eq(r.pageOk, true, 'pageOk=true 如实透出');
  eq(r.cookieShape, false, 'cookieShape=false（该串无 session cookie）');
  ok(r.reason === '已登录', `reason=已登录（实测 ${r.reason}）`);
  ok(probeLogins[0].includes('web_id=bbb1'), '探测请求携带给定 cookie 串');

  // ── 2. 探测成功 + 页面未呈现登录态（passport 跳转）+ cookie 含 session → 不再被报成已登录 ──
  stubFetch(async () => ({ url: 'https://passport.feishu.cn/suite/passport/page/login', text: async () => '<html>登录</html>' }));
  r = await checkFeishuLogin({ cookies: cookieWithSession(2) });
  eq(r.loggedIn, false, '过期 cookie（页面探测未通过）不再被报成「已登录」');
  eq(r.pageOk, false, 'pageOk=false 如实透出');
  eq(r.cookieShape, true, 'cookieShape=true（cookie 含 session，但仅为形态信号）');
  ok(String(r.reason).includes('过期') || String(r.reason).includes('未通过'), `reason 如实区分（实测 ${r.reason}）`);
  ok(!/已登录$/.test(String(r.reason)), 'reason 不再是单纯的「已登录」');

  // ── 3. 探测成功 + 页面未呈现登录态 + cookie 无 session → 未登录 ──
  r = await checkFeishuLogin({ cookies: cookieNoSession(3) });
  eq(r.loggedIn, false, '页面未通过且无 session cookie → 未登录');
  ok(String(r.reason).includes('未登录'), `reason 说明未登录（实测 ${r.reason}）`);

  // ── 4. 探测不可达 → 回退 cookie 形态判定（含 session → loggedIn=true，reason 标注回退口径）──
  stubFetch(async () => { throw new Error('ETIMEDOUT（模拟断网）'); });
  r = await checkFeishuLogin({ cookies: cookieWithSession(4) });
  eq(r.loggedIn, true, '探测不可达 → 回退 cookie 形态判定（含 session 即已登录的弱信号）');
  eq(r.pageOk, false, '回退路径 pageOk=false（页面未验证）');
  eq(r.cookieShape, true, 'cookieShape=true');
  ok(String(r.reason).includes('探测不可达') && String(r.reason).includes('回退'), `reason 标注回退口径（实测 ${r.reason}）`);

  // ── 5. 探测不可达 + cookie 无 session → 未登录 ──
  r = await checkFeishuLogin({ cookies: cookieNoSession(5) });
  eq(r.loggedIn, false, '探测不可达且无 session cookie → 未登录');
  ok(String(r.reason).includes('探测不可达'), `reason 含探测失败原因（实测 ${r.reason}）`);
} finally {
  globalThis.fetch = realFetch;
}

console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed ? 1 : 0);
