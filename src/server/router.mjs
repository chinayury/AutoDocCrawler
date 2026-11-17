// 表驱动路由（F-13；arch-spec §3.1 router 设计）
// route = { method, path: 'literal 字符串' | RegExp, auth: 'public'|'download'|'admin', handler(ctx) }
// ctx   = { req, res, url, params, ip, token }  // params 为正则捕获组（未解码，路由内统一 decodePath）
// 匹配顺序：字面量路由优先于正则路由——结构性消灭「/api/accounts/feishu-login 必须先于 :id 匹配」的顺序脆弱性；
// 正则路由按声明序。handler 抛 AppError 由 app.mjs 统一按 httpStatusOf 映射（F-48）。
const literal = new Map(); // 'GET /api/config' -> entry
const patterns = [];       // { method, re, auth, handler }

export function add(method, path, handler, { auth = 'admin' } = {}) {
  const entry = { method: String(method).toUpperCase(), auth, handler };
  if (path instanceof RegExp) patterns.push({ ...entry, re: path });
  else literal.set(`${entry.method} ${path}`, entry);
}

export function match(method, pathname) {
  const m = String(method).toUpperCase();
  // finding #44：pathname 归一化——/api/tasks/ 与 /api/tasks 命中同一路由（尾斜杠差异），
  // /api//tasks（段间重复斜杠）与 /api/tasks 同理。B-20（audit 域3#10）注释纠偏：
  // 「//api/tasks（行首双斜杠）归一后与 /api/tasks 同路」的原注释失实——app.mjs 的 parseRequestPath
  // 走 new URL(req.url, base)，行首 // 被按【协议相对引用】解析（host='api'，pathname='/tasks'），
  // 根本不会以 //api/tasks 形态进入本 match()（raw socket 实测 //api/tasks → 404）；归一化真正
  // 覆盖的是「内部重复斜杠」（new URL 对 http://h/api//tasks 保留 pathname=/api//tasks → 归一命中）。
  const norm = normalizePath(pathname);
  const lit = literal.get(`${m} ${norm}`);
  if (lit) return { handler: lit.handler, params: [], auth: lit.auth, normalizedPath: norm };
  for (const p of patterns) {
    if (p.method !== m) continue;
    // finding #45：重置 lastIndex。路由正则全部是非全局（无 /g），理论上 lastIndex 恒 0；但防御性重置
    // 成本为零，且杜绝未来给某个正则加 /g 后「匹配结果依赖上次匹配位置」的幽灵 bug。
    p.re.lastIndex = 0;
    const hit = p.re.exec(norm);
    if (hit) return { handler: p.handler, params: hit.slice(1), auth: p.auth, normalizedPath: norm };
  }
  return null;
}

// 路径归一：折叠重复斜杠 + 去尾斜杠（根路径 / 保留为空串形态时的 '/');空串回落 '/'
function normalizePath(p) {
  let s = String(p ?? '');
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.replace(/\/+$/, '') || '/';
  return s;
}
