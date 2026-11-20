// 请求处理与全局错误映射（F-13 拆分；F-48/F-55/F-56/F-01 落点；arch-spec §3.1 app.mjs 段）
// 链路：Host/Origin 白名单（F-56）→ 静态页 → 路由匹配（字面量优先）→ 鉴权（download 路由自带）→
//       首登强制改密门（F-01）→ handler → 异常统一按 httpStatusOf 映射（未预期一律 500 + 记服务端日志，F-48）。
// P1 信息泄漏收敛：5xx 一律只回静态文案（safeMessage），真实异常细节写服务端日志。
// 日志通道纪律：服务层 5xx 走 serverLog（直连 console.error），刻意不经 core/log.mjs 的订阅广播——
//   log.err 会把每条消息推给 EventBuffer 等全部订阅者并落 task_events（经 /api/tasks/:id/events 回显给
//   客户端），一条含库错误/绝对路径的原始异常文本因此会进入任务事件表（既泄漏又污染任务日志）。
//   core/log.mjs 不提供免订阅通道，故此处直接用 console.error 并在注释中固化理由。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PUBLIC_DIR, ROOT } from '../core/paths.mjs';
import { log } from '../core/log.mjs';
import { send, SECURITY_HEADERS, getEngine } from './httpKit.mjs';
import { match } from './router.mjs';
import { assertTrustedHost, authCtx, enforceFirstLoginGate, resolveClientIp } from './auth.mjs';
import { AppError, httpStatusOf, safeMessage, ValidationError } from './errors.mjs';

// ===== 健康探针数据源（GET /api/health；编排面用，只回布尔/版本，无密钥/路径/任务数据）=====
// store.query 懒加载（避免 app.mjs 静态环；getDb 单例幂等）
import { query as storeQuery } from '../db/store.mjs';
function dbProbe() {
  try { storeQuery('SELECT 1 AS ok'); return true; } catch { return false; }
}

// 服务层错误日志：不经 log 订阅广播（见文件头日志通道纪律），只写进程 stderr
function serverLog(msg) {
  try { console.error(`${new Date().toISOString()} [server-error] ${msg}`); } catch { /* stderr 不可用 */ }
}

let adminPageCache = null; // admin.html 运行时不可变：首次读取成功后缓存 Buffer（原每次 GET / 都重读+重解析）
async function serveAdminPage(res) {
  try {
    if (!adminPageCache) adminPageCache = await readFile(join(PUBLIC_DIR, 'admin.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
    res.end(adminPageCache);
  } catch {
    adminPageCache = null; // 读取失败不缓存，下次可重试
    throw new AppError('InternalError', 'admin.html 未找到');
  }
}

// 请求目标解析：new URL 对畸形请求行（如 GET http://[）抛 ERR_INVALID_URL → 统一 400（原样 500）
function parseRequestPath(req) {
  try {
    const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    return { url: u, path: u.pathname };
  } catch {
    throw new ValidationError('无效的请求路径');
  }
}

export async function handle(req, res) {
  try {
    assertTrustedHost(req); // F-56：白名单外 Host/Origin → 403
    const parsed = parseRequestPath(req);
    const url = parsed.url;
    // normPath：F-01 门禁的豁免清单（GATE_EXEMPT）与路由匹配必须同口径。原实现门禁拿原始 pathname
    // 比对，`/api/config/`（尾斜杠）与 `//api/config`（重复斜杠）归一化后命中路由、却被门禁判为非豁免
    // → 403，默认密码 + 非回环时管理员无法改密解锁（fail-closed 但功能断裂）。此处用归一化后的路径。
    let normPath = parsed.path;

    // 静态：管理后台主页
    if (parsed.path === '/' || parsed.path === '/admin') { await serveAdminPage(res); return; }

    const m = match(req.method, parsed.path);
    if (!m) throw new AppError('NotFoundError', 'Not Found');
    if (m.normalizedPath) normPath = m.normalizedPath;
    // B-04：客户端 IP 统一经 resolveClientIp 解析（默认=TCP 直连地址，现行为不变；
    // 配置 trustedProxy 后受信代理链路按 XFF 右起第一个非受信跳取值——T23① 右起口径），限流键与首登门同口径。
    const ctx = { req, res, url, params: m.params, ip: resolveClientIp(req), token: null };

    // 显式鉴权档位：未知档位一律视为配置错误（原「非 public/download 即需登录」会把拼写错误静默变成公开路由）
    // B-18（audit 域3#6）首登门顺序收敛：admin 档改为【先鉴权后上门】——原实现门先于 authCtx，
    // 默认密码期匿名请求收到 403 门文案，等于向未认证探测者确认「出厂密码未改」；现在无 token → 401，
    // 已认证 + 默认密码 + 非回环 → 403 门（引导文案保留在 /api/config 豁免路由可达的改密闭环内）。
    // download 档的门下沉到 download.routes 自身鉴权通过之后（匿名 401/404 口径 T6-13 冻结不变），
    // 保持「默认密码期 token 直链不可用」的既有约束不回退。
    switch (m.auth) {
      case 'public':
        return await m.handler(ctx);
      case 'download': // download 自带三轨鉴权（先于全局守卫）；首登门由路由内已认证分支执行
        return await m.handler(ctx);
      case 'admin': {
        const auth = await authCtx(req);
        if (!auth) throw new AppError('AuthError', '未授权');
        ctx.token = auth.token;
        enforceFirstLoginGate(ctx.ip, normPath);
        return await m.handler(ctx);
      }
      default:
        throw new AppError('InternalError', `未知路由鉴权档位：${m.auth}`);
    }
  } catch (e) {
    const status = httpStatusOf(e);
    if (status >= 500) {
      // 细节只进服务端日志（含堆栈，便于排查）；响应侧仅静态文案，绝不回显
      serverLog(`后台请求异常 ${req.method} ${String(req.url || '').slice(0, 120)}：${e?.stack || e?.message || e}`);
    } else if (status === 400) {
      log.warn(`请求被拒绝（400）：${req.method} ${String(req.url || '').slice(0, 120)} ${e?.message || ''}`);
    }
    try {
      if (!res.headersSent) send(res, status, { error: safeMessage(e) });
      else try { res.end(); } catch { /* 连接已断 */ }
    } catch { /* 连接已断 */ }
  }
}

// GET /api/health：编排面存活探针（公开路由，无鉴权）。
// 只回布尔与版本号：无密钥、无路径、无任务数据——db=能否查询，engine=引擎单例在场且未停止。
// 版本号单一来源收敛：运行时读 package.json（权威声明位），不再维护硬编码副本；
// 读取失败回退 'unknown'——探针只报布尔与版本，读取失败不影响 ok 判定。
const APP_VERSION = (async () => {
  try {
    return JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version || 'unknown';
  } catch { return 'unknown'; }
})();

export async function health() {
  let engine = false;
  try {
    const m = getEngine()?.manager;
    engine = !!m && m.stopping !== true && typeof m.create === 'function';
  } catch { engine = false; }
  const db = dbProbe();
  return {
    ok: db && engine,
    db,
    engine,
    uptime: Math.round(process.uptime()),
    version: await APP_VERSION,
  };
}
