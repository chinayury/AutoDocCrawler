// 统一错误类型与 HTTP 映射（arch-spec §4.1 / F-48）
// 规则（§4.1）：
//   1. 路由 handler 只允许 throw，不允许自行 send(5xx)；app.mjs 全局 catch 按 httpStatusOf 映射并记服务端日志。
//   2. 未预期异常一律 500；入参校验 400；未登录/token 失效 401；Host/Origin 白名单外 403；资源缺失 404；
//      引擎缺席 503；登录限流 429（auth.mjs 内聚）；状态冲突 409（引擎拒绝类）。
//   3. code 即 HTTP 语义键；message 为单行安全文案（不含堆栈，§4.2 日志口径）。

const STATUS_BY_CODE = {
  ValidationError: 400,        // 入参非法/校验失败
  PayloadTooLargeError: 413,   // 请求体超限（readBody 1e6 上限）
  AuthError: 401,              // 未登录 / token 失效
  ForbiddenError: 403,         // Host/Origin 白名单外（F-56）/ 首登强制改密门（F-01）
  NotFoundError: 404,          // 任务/目标/账号/路由不存在
  ConflictError: 409,          // 状态冲突（维护中进行中新建任务 / 已取消任务续跑 / 引擎拒绝 resume）
  RateLimitedError: 429,       // 登录失败限流（F-59）
  EngineUnavailableError: 503, // 引擎未就绪（needEngine 语义）
};

export class AppError extends Error {
  constructor(code, message, { details } = {}) {
    super(message);
    this.name = code;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}
export class ValidationError extends AppError { constructor(message, opts) { super('ValidationError', message, opts); } }
export class PayloadTooLargeError extends AppError { constructor(message, opts) { super('PayloadTooLargeError', message, opts); } }
export class AuthError extends AppError { constructor(message, opts) { super('AuthError', message, opts); } }
export class ForbiddenError extends AppError { constructor(message, opts) { super('ForbiddenError', message, opts); } }
export class NotFoundError extends AppError { constructor(message, opts) { super('NotFoundError', message, opts); } }
export class ConflictError extends AppError { constructor(message, opts) { super('ConflictError', message, opts); } }
export class RateLimitedError extends AppError { constructor(message, opts) { super('RateLimitedError', message, opts); } }
export class EngineUnavailableError extends AppError { constructor(message, opts) { super('EngineUnavailableError', message, opts); } }

// AppError → 自映射；JSON/URI 解析类 → 400；其余（未预期异常）一律 500（F-48：现状同因不同码统一于此）
export function httpStatusOf(err) {
  if (err instanceof AppError) return STATUS_BY_CODE[err.code] ?? 500;
  if (err instanceof SyntaxError) return 400; // JSON.parse 类
  if (err instanceof URIError) return 400;    // 解码类（decodePath 已吞，防御兜底）
  if (err?.code === 'ERR_INVALID_URL') return 400; // new URL(畸形请求目标) → 400（app.mjs 主动拦截，此处兜底）
  return 500;
}

// ===== 安全文案（P1 信息泄漏收敛）=====
// 只有「显式声明可对外暴露」的错误（AppError 自身 message 即业务文案，或 expose===true）才回显；
// 其余（SqliteError / TypeError / 绝对路径 / 引擎内部栈文本）一律回退静态文案，真实细节只进服务端日志。
export function safeMessage(e) {
  if (e instanceof AppError) return e.message;
  if (e && e.expose === true && typeof e.message === 'string') return e.message;
  return '内部错误';
}
