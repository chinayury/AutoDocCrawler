// 管理员后台服务器（F-13 拆分后仅剩启动装配；arch-spec §3.1 adminServer 段）
// 单管理员模型。鉴权/路由/视图/错误映射分别见 auth.mjs / router.mjs+routes/* / views.mjs / errors.mjs+app.mjs。
// 鉴权：唯一管理员（configStore.checkAdminPassword 为唯一口令真源）；会话 token 落 DB sessions 表（重启可存活）。
//   POST /api/login {password} → 服务端生成 32 字节随机 token → store.createSession 入库；
//   除 login 与下载直链外，所有 /api/* 校验 Authorization: Bearer → store.getSession。
// 路由面：配置 /api/config GET|POST；账号矩阵 /api/accounts*（含 feishu-login）；飞书 /api/auth/feishu-*；
//   任务 /api/crawl、/api/jobs(/:id)、/api/tasks（列表|批量创建|详情|events|resume|pause|stop/cancel|targets/refetch）；
//   下载 /api/tasks/:id/download（Bearer 或 ?token= 三轨直链，机制保留）；产物 /api/output；
//   LLM /api/llm/models（供应商模型列表，供「配置中枢 · 模型与生成服务」获取模型下拉）。
// 启动链（migrate.ensureMigrated → 引擎 init 含 reconcile 对账）由 run.mjs 负责；本文件只负责起服与装配。
import { createServer } from 'node:http';
import * as store from '../db/store.mjs';
import { getConfigRaw } from '../config/configStore.mjs';
import { log } from '../core/log.mjs';
import { setEngine, getEngine } from './httpKit.mjs';
import { handle, health } from './app.mjs';
import { isDefaultPassword, isLoopbackIp } from './auth.mjs';
import { register as registerAuthRoutes } from './routes/auth.routes.mjs';
import { register as registerDownloadRoutes } from './routes/download.routes.mjs';
import { register as registerConfigRoutes } from './routes/config.routes.mjs';
import { register as registerMaintenanceRoutes } from './routes/maintenance.routes.mjs';
import { register as registerFeishuRoutes } from './routes/feishu.routes.mjs';
import { register as registerAccountsRoutes } from './routes/accounts.routes.mjs';
import { register as registerJobsRoutes } from './routes/jobs.routes.mjs';
import { register as registerOutputRoutes } from './routes/output.routes.mjs';
import { register as registerTasksRoutes } from './routes/tasks.routes.mjs';
import { register as registerPublishRoutes } from './routes/publish.routes.mjs';
import { register as registerWpRoutes } from './routes/wp.routes.mjs';
import { register as registerLlmRoutes } from './routes/llm.routes.mjs';
import { add } from './router.mjs';
import { send } from './httpKit.mjs';

export function startAdminServer(port, { manager } = {}) { // 外部签名冻结（run.mjs 启动链 / smoke 沙箱 / e2e-harness 依赖）
  const cfg = getConfigRaw();
  const p = parseInt(port, 10) || cfg.adminPort || 8787;
  registerRoutes();
  // 连接层超时（P1）：无超时时慢速/挂起连接会长期占用 socket 与事件循环句柄，
  // 拖垮单管理员后台。requestTimeout 覆盖「收完整请求头」的上限，headersTimeout 略短兜底，keepAliveTimeout 控制空闲长连接。
  const server = createServer((req, res) => handle(req, res));
  server.requestTimeout = 60000;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 5000;
  return new Promise(async (resolveSrv) => {
    // 启动前置（migrate/引擎 init 由 run.mjs 启动链完成；此处兜底打开单例并清理过期会话）
    try { store.getDb(); } catch (e) { log.err(`数据库打开失败：${e.message}`); }
    try { const n = store.deleteExpiredSessions(); if (n > 0) log.info(`启动清理过期会话 ${n} 个`); } catch { /* 尽力而为 */ }
    if (!getEngine()?.manager) {
      if (manager) setEngine({ manager }); // run.mjs 启动链已 init 的引擎单例
      else {
        try {
          const mgr = await import('../engine/manager.mjs'); // 兜底：直接调用方未传时懒加载（调用形态不变）
          // 契约即 getManager(opts)：进程级单例（manager.mjs 导出签名静态已知，不再做形态猜测）
          setEngine({ manager: mgr.getManager({}) });
        } catch (e) { setEngine(null); log.warn(`任务引擎初始化失败（引擎接口 503）：${e.message}`); }
      }
    }
    // HOST：Docker/局域网部署设 0.0.0.0（compose 已配）；本地缺省仍只绑回环，行为不变
    const host = process.env.HOST || '127.0.0.1';
    startupPasswordNotice(host); // F-01/F-48：默认密码检测 + 条件化提示（同点位，替代无条件明文打印）
    // B-09（audit 域3#8）：listen 失败兜底。原实现未挂 'error' 监听，EADDRINUSE 时异步抛出的
    // 未处理 'error' 事件会让进程以原始堆栈裸崩（run.mjs 的 main().catch 捕获不到异步 listen 错误）。
    // 现在错误统一收敛：端口被占用给出可操作指引后 exit(1)。提示走 console.error 直写 stderr
    // （log.err 经订阅广播走 stdout，验收口径要求 stderr 友好提示、非原始堆栈）。
    server.on('error', (e) => {
      if (e?.code === 'EADDRINUSE') {
        console.error(`✗ 管理后台启动失败：端口 ${p} 已被占用。请改用 --port <n> 启动参数，或在「配置中枢 · 安全与访问」中调整 adminPort 后重试。`);
      } else {
        console.error(`✗ 管理后台启动失败：${e?.code || ''} ${e?.message || e}`.trim());
      }
      process.exit(1);
    });
    server.listen(p, host, () => {
      const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${p}/`;
      log.head(`管理后台已启动：${url}`);
      resolveSrv({
        url, port: p,
        close: async () => {
          try { if (getEngine()?.manager && typeof getEngine().manager.stop === 'function') await getEngine().manager.stop(); } catch { /* 尽力而为 */ }
          await new Promise(r => server.close(() => r()));
        },
      });
    });
  });
}

let registered = false;
// 路由表装配（幂等）。registerRoutes 导出供进程内验证面（单测/探针）无需真起端口即可装配完整路由表。
export function registerRoutes() {
  if (registered) return;
  registered = true;
  // GET /api/health：编排面存活探针（公开无鉴权；只回布尔/版本，无密钥/路径/任务数据）
  add('GET', '/api/health', async ctx => {
    const h = await health();
    send(ctx.res, h.ok ? 200 : 503, h);
  }, { auth: 'public' });
  registerAuthRoutes(add);
  registerDownloadRoutes(add);
  registerConfigRoutes(add);
  registerMaintenanceRoutes(add);
  registerFeishuRoutes(add);
  registerAccountsRoutes(add);
  registerJobsRoutes(add);
  registerOutputRoutes(add);
  registerTasksRoutes(add);
  registerPublishRoutes(add);
  registerWpRoutes(add);
  registerLlmRoutes(add);
}

// F-01/F-48：默认密码提示仅在 adminPasswordHash 等于默认哈希时出现，且不再明文打印口令本身
// （口令入日志本身即泄漏面）。非回环绑定 + 默认密码 = F-01 P0 攻击面（同网段任意主机可接管），显式告警。
function startupPasswordNotice(host) {
  if (!isDefaultPassword()) return;
  if (isLoopbackIp(host)) {
    log.warn('管理员密码仍为出厂默认——请尽快在「配置中枢 · 安全与访问」中修改（本机回环绑定，风险受限）');
  } else {
    log.err(`安全告警：服务绑定在非回环地址（${host}）且管理员密码仍为出厂默认——同网段任意主机可接管管理台`
      + '（账号矩阵 Cookie / llmApiKey 明文可读）。请立即修改密码（POST /api/config {adminPassword}），'
      + '或将 HOST 收敛为 127.0.0.1 并置于反向代理/TLS 之后。非本机来源的 API 调用将被强制改密门 403 拦截。');
  }
}
