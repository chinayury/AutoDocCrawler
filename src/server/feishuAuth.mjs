// 飞书登录态管理：弹出浏览器让用户手动登录，登录后自动提取 cookie 存入配置
// 解决：飞书文档正文+图片需登录态，手动复制 cookie 体验差
import { setConfig } from '../config/configStore.mjs';
import { reload, settings } from '../config/config.mjs';
import { log } from '../core/log.mjs';

// finding #49：飞书首页探测加超时与短时缓存。原实现每次请求零超时（Node fetch 默认无整体上限），
// 网络挂起时 admin 的 /api/auth/feishu-status 会无限期占住 HTTP 连接；且前端轮询会每次都真发外网请求。
// 现口径：8s 硬超时 + 30s 成功结果缓存（失败不缓存，下次立即重试）。
const FEISHU_PROBE_TIMEOUT_MS = 8000;
const FEISHU_PROBE_CACHE_MS = 30000;
let probeCache = { at: 0, key: '', value: null };

// finding #50：session cookie 判定改为结构化解析。原 `/session=/.test(cookieStr)` 只要串里出现
// 「session=」子串就算已登录——`not_session=1`、`my_session=x`、甚至备注文本都能误命中，
// 把「未登录」报成「已登录」，用户拿着过期 cookie 去采全量 403。现按 name=value 切分后精确匹配 cookie 名。
function hasSessionCookie(cookieStr) {
  const s = String(cookieStr || '');
  if (!s) return false;
  for (const part of s.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim().toLowerCase() === 'session') return true;
  }
  return false;
}

// 检测是否已登录飞书：用 cookie 请求飞书首页，判断是否包含登录态标识。
// F-46：可选 cookies 入参（账号矩阵来源；缺省回落全局配置 settings.feishuCookies）——adminServer 侧的
// 逐行镜像副本（checkFeishuWithCookies）由此收敛为单一实现。
export async function checkFeishuLogin({ cookies } = {}) {
  const fromMatrix = cookies !== undefined; // 调用方显式传 cookies = 账号矩阵来源（含空串）
  const cookieStr = fromMatrix ? String(cookies || '') : settings.feishuCookies;
  if (!cookieStr) return { loggedIn: false, reason: fromMatrix ? '账号矩阵无可用飞书 cookie' : '未配置飞书 cookie' };
  // finding #49：同 cookie 串的重复探测走缓存（前端状态轮询不再每次打飞书）
  const now = Date.now();
  if (probeCache.value && probeCache.key === cookieStr && now - probeCache.at < FEISHU_PROBE_CACHE_MS) {
    return probeCache.value;
  }
  try {
    const r = await fetch('https://www.feishu.cn/', {
      headers: {
        'User-Agent': settings.userAgent,
        'Cookie': cookieStr,
        'Accept': 'text/html',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(FEISHU_PROBE_TIMEOUT_MS),
    });
    const html = await r.text();
    // T24④（bug/low）：网络探测结果作【主判据】——页面特征命中才算已登录。原实现
    // `loggedIn || hasSession` 把「cookie 串里存在名为 session 的 cookie」当并列判据，
    // 过期 cookie 也被报成「已登录」，管理员误以为可用、实际采集全量 403。
    // 现口径：探测成功 → 以 pageOk 为准；仅当【探测不可达】（catch 分支）才回退 cookie 形态判定。
    // pageOk/cookieShape 双字段如实透出（additive），reason 区分「已登录 / 仅 cookie 形态存在」。
    // finding #50：session cookie 按结构化解析（非子串匹配）。
    const pageOk = /passport|login/i.test(r.url) ? false
      : /(工作台|avatar|user-avatar|feishu-user|个人中心)/i.test(html);
    const cookieShape = hasSessionCookie(cookieStr);
    const out = pageOk
      ? { loggedIn: true, reason: '已登录', pageOk: true, cookieShape }
      : { loggedIn: false, reason: cookieShape ? '页面探测未通过（登录态疑似已过期）：cookie 含 session 但页面未呈现登录态' : '未登录或 cookie 已过期（页面探测未通过，cookie 无 session）', pageOk: false, cookieShape };
    probeCache = { at: Date.now(), key: cookieStr, value: out };
    return out;
  } catch (e) {
    // 探测不可达（网络/超时/DNS）：才回退 cookie 形态判定——探测不通时「cookie 含 session」仍是
    // 可用的弱信号，reason 如实标注这是回退口径而非页面验证结论。
    const cookieShape = hasSessionCookie(cookieStr);
    return {
      loggedIn: cookieShape,
      reason: `检测失败（探测不可达）：${e.message}；按 cookie 形态回退判定：${cookieShape ? '含 session（未经验证）' : '无 session'}`,
      pageOk: false,
      cookieShape,
    };
  }
}

// 飞书登录浏览器 headless 判定（finding #48③；导出供单测注入 platform/env，不依赖真实进程环境）。
// 优先级：FEISHU_HEADLESS 环境变量 > 平台缺省。
// 缺省口径：仅 Linux 无 DISPLAY/WAYLAND_DISPLAY（X11/Wayland 专有变量，对应无头服务器/Docker）
// 判 headless；win32/darwin 桌面恒有 GUI 且 DISPLAY 恒未设置，缺省弹窗——扫码窗口必须可见，
// 否则用户无法完成扫码（旧无平台维度判定在此把本机桌面误判为无显示环境，180s 超时报登录失败）。
export function resolveFeishuHeadless({ platform = process.platform, env = process.env } = {}) {
  if (env.FEISHU_HEADLESS === '1') return true;
  if (env.FEISHU_HEADLESS === '0') return false;
  const hasDisplay = platform !== 'linux' || !!(env.DISPLAY || env.WAYLAND_DISPLAY);
  return !hasDisplay;
}

// 弹出浏览器让用户登录飞书，登录成功后自动提取并保存 cookie
export async function loginFeishu({ loginUrl = 'https://www.feishu.cn/', timeoutMs = 180000 } = {}) {
  let pw;
  try {
    pw = (await import('playwright-core')).default;
  } catch {
    throw new Error('未安装 playwright-core，无法弹出浏览器登录');
  }
  // finding #48①：无显示环境（Linux 服务器/Docker 无 X11、无 DISPLAY/WAYLAND_DISPLAY）时默认 headless。
  // 原实现硬编码 headless:false，在无显示环境直接 launch 失败（"Missing X server"），扫码登录在该环境
  // 完全不可用。有显示环境仍弹窗（本地面向管理员的扫码交互保留）。
  // finding #48③：判定必须带平台维度——DISPLAY/WAYLAND_DISPLAY 只存在于 Linux，win32/darwin 桌面
  // 天然有 GUI；无平台维度的旧判定把 Windows/macOS 本机会话误判为无显示环境 → headless 启动 →
  // 扫码窗口不可见 → 用户无法扫码，180s 超时后仍报「飞书扫码登录失败」。口径与测试见
  // resolveFeishuHeadless 与 tests/unit-feishu-headless.mjs。
  const headless = resolveFeishuHeadless();
  if (headless) log.warn(`未检测到显示环境（platform=${process.platform}，DISPLAY/WAYLAND_DISPLAY 均未设置），飞书登录以 headless 模式启动（如需弹窗请设 FEISHU_HEADLESS=0）`);
  log.step('弹出飞书登录窗口，请在浏览器中完成登录…');
  // finding #48②：整体截止时间。原实现只轮询等登录（timeoutMs），但 page.goto 自带 30s 超时、
  // 之后的每轮 context.cookies() 无超时——浏览器卡死时整条链路可远超 timeoutMs 且无上限。
  // 现以 deadline 统一约束导航与轮询两个阶段。
  const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 180000);
  let browser;
  try {
    browser = await pw.chromium.launch({ headless });
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

    // 轮询等待登录成功（受 deadline 约束）
    let loggedIn = false;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 2000));
      try {
        const cookies = await context.cookies();
        // 飞书登录成功后 cookie 中会出现 session 或 passport_web_did 之外的登录态
        const hasSession = cookies.some(c => /^session$/i.test(c.name) && c.value);
        const url = page.url();
        // 登录后 URL 不再是 passport/login 页面
        const notLoginPage = !/passport|login/i.test(url);
        if (hasSession && notLoginPage) { loggedIn = true; break; }
      } catch {}
      if (!browser.isConnected()) break;
    }

    if (!loggedIn) {
      await browser.close().catch(() => {});
      throw new Error('登录超时或未完成，请重试');
    }

    // 收集所有 feishu.cn / larksuite.com 域的 cookie
    // E8（质量审计）：域匹配必须锚定边界——原正则前半未锚定，`evilfeishu.cn` 会命中
    // （与 httpInfra.mjs 已修复的同型问题不一致）。合法域形态：feishu.cn / .feishu.cn / xxx.feishu.cn
    const allCookies = await context.cookies();
    const cookieHeader = allCookies
      .filter(c => /(^|\.)feishu\.cn$|(^|\.)larksuite\.com$/i.test(c.domain))
      .map(c => `${c.name}=${c.value}`)
      .join('; ');
    await browser.close().catch(() => {});

    if (!cookieHeader) throw new Error('未获取到飞书 cookie');

    // 存入配置（feishuCookies 已在 SCHEMA 中，mask: true，走 setConfig 持久化）
    // setConfig 返回 Promise（P2 修复 2026-10-15：落盘成功后才提交缓存 + 串行链），必须 await
    const r = await setConfig({ feishuCookies: cookieHeader });
    if (!r.ok) throw new Error(`保存 cookie 失败: ${r.errors?.join(';')}`);
    reload();
    log.ok(`飞书登录成功，已保存 ${allCookies.length} 个 cookie`);
    return { ok: true, cookieCount: allCookies.length };
  } catch (e) {
    // 任何阶段失败都确保浏览器进程被回收（原实现仅在轮询超时路径 close，goto/解析阶段抛错即泄漏进程）
    try { await browser?.close(); } catch { /* 已关闭或从未启动 */ }
    throw e;
  }
}
