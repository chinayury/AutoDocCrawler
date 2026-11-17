// HTTP 基础件 + 引擎句柄（F-13 拆分；arch-spec §3.1 httpKit 段）
// —— 引擎句柄（原 adminServer 模块级 engine 变量）、请求体解析、统一 send（含安全响应头 F-55）、
//    路径参数安全解码、needEngine 守卫、经引擎创建任务（F-05）。
import { EngineUnavailableError, PayloadTooLargeError, ValidationError } from './errors.mjs';

// ===== 后端句柄：引擎（TaskManager 单例；由 run.mjs 启动链 init 后传入，缺席时 adminServer 兜底懒加载）=====
let engine = null;
export function setEngine(handle) { engine = handle || null; }
export function getEngine() { return engine; }

// ===== 安全响应头（F-55）：管理后台全程明文 HTTP，至少补齐基础加固头 =====
// CSP 允许 inline：admin.html 为单文件内联脚本/样式/内联事件属性（前端域冻结，暂无法外置脚本）——
// script-src 'unsafe-inline' 在此是承重墙，删除会让全部交互失效；保留 default-src 'self' 等其余指令仍可拦截外链注入。
export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
};

// ===== 请求体解析 =====
// 加固（P1）：
//   ① Content-Length 预检——超限在读之前就拒绝，避免先吞完整请求体再报错；
//   ② 流式字节数跟踪 + 首个超限分片即 destroy—— Content-Length 缺失/撒谎（chunked）时仍不可能超读；
//   ③ 'aborted' 显式拒绝——客户端中途断开时 Promise 不再悬挂（原实现只有 error 监听，aborted 时永不 settle）；
//   ④ 解析结果归一为「非数组普通对象」—— JSON.parse('null') → null / '123' → 123 / '[]' → [] 会让
//      调用方 body?.targets 之类抛 TypeError → 500，此处统一按空对象处理（无路由期望数组/标量请求体）。
// T22①（bug/high）：按 Buffer 收集 chunks、长度按字节累计，结束后 Buffer.concat(...).toString('utf8')
// 统一解码——原实现把 Buffer 直接拼进字符串，多字节 UTF-8 字符跨 TCP 分段时被静默替换为 U+FFFD
//（发布助手 24MB 上限的中文长文是核心受影响场景：分片边界落在汉字中间即内容被无痕篡改）。
// 超限仍按字节累计并在首个超限分片立即 reject + destroy（不在超限后继续拼接）。
const READBODY_TIMEOUT_MS = 60000; // 单请求读体上限（与 server.requestTimeout 同量级，防慢速挂起）
export function readBody(req, { maxBytes = 1e6 } = {}) {
  return new Promise((res, rej) => {
    let done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
    const timer = setTimeout(() => { req.destroy(); finish(rej, new PayloadTooLargeError('请求体读取超时')); }, READBODY_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.destroy();
      return finish(rej, new PayloadTooLargeError('请求体超过大小上限'));
    }
    const chunks = [];
    let bytes = 0;
    req.on('data', c => {
      bytes += c.length; // Buffer.length 即字节数（长度口径不变：超限判定按字节）
      if (bytes > maxBytes) { // 超限：立即销毁连接并拒绝（不再累计 chunks）
        req.destroy();
        return finish(rej, new PayloadTooLargeError('请求体超过大小上限'));
      }
      chunks.push(c);
    });
    req.on('end', () => {
      let v = {};
      const data = Buffer.concat(chunks).toString('utf8'); // 统一解码：多字节字符跨分段不再损坏
      if (data) {
        try { v = JSON.parse(data); }
        catch { return finish(rej, new ValidationError('请求体格式错误')); } // JSON 解析类 → 400（httpStatusOf；原样保留既有 400 文案）
      }
      finish(res, v && typeof v === 'object' && !Array.isArray(v) ? v : {});
    });
    req.on('aborted', () => { req.destroy(); finish(rej, new ValidationError('请求已中断')); });
    req.on('error', e => { finish(rej, e); });
  });
}

export function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
  res.end(JSON.stringify(data));
}

// 路径参数安全解码：decodeURIComponent 对非法 UTF-8 百分号序列（如 /api/tasks/%FF%FE）抛 URIError，
// 统一在此吞掉并返回 null，调用方一律按 404（任务/目标不存在）处理，杜绝 500。
export function decodePath(s) {
  if (typeof s !== 'string' || !s) return null;
  try { return decodeURIComponent(s); } catch { return null; }
}

// ===== 守卫：引擎缺席一律 503（needEngine 语义不变，异常化后由 app.mjs 统一映射）=====
export function needEngine() {
  if (!engine?.manager) throw new EngineUnavailableError('任务引擎不可用');
  return engine.manager;
}

// ===== 经引擎创建任务（F-05）：一律走 C-1 create 契约，不再轮询反推 =====
// C-1（arch-spec §5.3）：manager.create(payload) → Promise<{ taskId, downloadToken, name }>，任务行/目标行
// 落库即 resolve（不 await 终态）。旧 submitAndGetTask 的「listTasks 轮询 + name 匹配或唯一候选」启发式
// 在并发同名/100ms 窗口多任务下会返回错误 taskId（F-05 根因），已随 C-1 交付整段删除。
export async function createTaskViaEngine(payload) {
  const m = needEngine();
  if (typeof m.create !== 'function') throw new EngineUnavailableError('任务引擎缺少 create 契约（C-1）');
  return await m.create(payload);
}
