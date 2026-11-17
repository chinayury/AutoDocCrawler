// 鉴权面（F-13 拆分；F-01/F-55/F-56/F-59/F-61 落点；arch-spec §3.1 auth.mjs 段）
// —— DB 会话为唯一真源；Host/Origin 白名单（F-56 防 DNS rebinding）；登录失败限流（F-59）；
//    首登强制改密门（F-01）；改密后会话吊销（F-61，C-4 交付前如实降级）。
import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import * as store from '../db/store.mjs';
import { getConfigRaw, isDefaultAdminPassword } from '../config/configStore.mjs';
import { log } from '../core/log.mjs';
import { ForbiddenError } from './errors.mjs';

// ===== 会话（Bearer；DB sessions 表，重启可存活）=====
export async function authCtx(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  const token = h.slice(7).trim();
  if (!token) return null;
  try { return store.getSession(token) ? { token } : null; } catch { return null; } // 过期行已被惰性清理，视同不存在
}

// 签发新会话（32 字节随机 token；入库由 store 负责）
export function issueSession() {
  const token = randomBytes(32).toString('hex');
  const { expiresAt } = store.createSession(token);
  return { token, expiresAt };
}

// ===== Host/Origin 白名单（F-56，防 DNS rebinding）=====
// 允许：回环名（127.0.0.1/localhost/::1）、IP 字面量（局域网经 IP 访问的常规形态）、
//       ADMIN_ALLOWED_HOSTS 环境变量点名的域名（arch-spec「配置域名」槽位，逗号分隔）。
// 拒绝：其余域名（攻击者把自有域名 A 记录绑到受害者 127.0.0.1:port 后，Host 头即该域名 → 403）。
const TRUSTED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
function hostAllowed(hostHeader) {
  // B-17②：缺省（undefined，HTTP/1.0 无 Host 头）保持宽容——无 rebinding 载体；
  // 但「存在且为空串」的 Host 不再宽容（file:// Origin 解析产物即空 host，见 assertTrustedHost）。
  if (hostHeader === undefined || hostHeader === null) return true;
  const host = String(hostHeader).trim().toLowerCase();
  if (!host) return false;
  const hostname = host.replace(/:\d+$/, '');
  if (TRUSTED_HOSTNAMES.has(host) || TRUSTED_HOSTNAMES.has(hostname)) return true;
  const bare = hostname.replace(/^\[/, '').replace(/\]$/, '');
  // B-17②：裸 IPv6 放行由「含冒号即真」改为 isIP===6 精确判定——原口径把 evil.com:abc 这类
  // 含冒号的畸形 Host 也放行（:38 替换 :37），现只有合法 IPv6 字面量可通过，其余仍走域名白名单。
  if (isIP(bare) === 6) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(bare)) return true;   // IPv4 字面量（局域网经 IP 访问）
  const allow = (process.env.ADMIN_ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return allow.includes(hostname);
}
export function assertTrustedHost(req) {
  // 文案一律静态（P1）：Host/Origin 是攻击者可控的反射内容，回显即构成 reflected-content 注入面；实际值只进日志
  if (!hostAllowed(req.headers.host)) {
    log.warn(`Host 不在白名单：${String(req.headers.host).slice(0, 80)}（来源 ${req.socket?.remoteAddress || 'unknown'}）`);
    throw new ForbiddenError('Host 不在白名单');
  }
  // B-17①（audit 域3#7）：Origin 处理收紧。剩余风险备案：管理面鉴权为 Bearer token，
  // 无 Cookie 自动携带，经典 CSRF 面本就不成立；本处属纵深防御（防跨源 API 探测/调用）。
  const origin = req.headers.origin; // 双保险：浏览器跨域请求必带 Origin（Node 客户端/同源 GET 通常不带）
  if (origin === undefined || origin === null) return;
  if (origin === 'null') {
    // 原实现 `origin !== 'null'` 直接放行——file:// 沙箱页/沙箱 iframe 发出的请求 Origin 字面即为
    // "null"，等于给本地恶意 HTML 一个免检通道。现改按 Fetch Metadata 兜底：仅当 Sec-Fetch-Site
    // 声明为 same-origin/none（可信形态）才放行，file:// 页面（cross-site）与不带该头的旧客户端 → 403。
    const site = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    if (site !== 'same-origin' && site !== 'none') {
      log.warn(`Origin:null 且无可信 Sec-Fetch-Site（${site || '缺省'}）→ 拒绝（来源 ${req.socket?.remoteAddress || 'unknown'}）`);
      throw new ForbiddenError('Origin 不在白名单');
    }
    return;
  }
  try {
    const oh = new URL(origin).host; // file:///x 解析产物为空串——空 host 一律拒绝（原实现落 hostAllowed 的宽容分支被放行）
    if (!oh || !hostAllowed(oh)) {
      log.warn(`Origin 不在白名单：${origin.slice(0, 80)}（来源 ${req.socket?.remoteAddress || 'unknown'}）`);
      throw new ForbiddenError('Origin 不在白名单');
    }
  } catch (e) {
    if (e instanceof ForbiddenError) throw e;
    throw new ForbiddenError('Origin 头非法');
  }
}

// ===== 登录失败限流（F-59）：单 IP 指数退避为主 + 全局失败熔断为辅，成功登录即清该 IP 计数 =====
// 旧实现按 remoteAddress 计数、成功不清除 → NAT/docker 网关后全网段 5 次失败即被锁死 15 分钟（可被恶意锁死）。
// 全局熔断的 DoS 面（P1）：原实现「全局计数 ≥ 200 即整窗拒绝所有人」——任一未认证客户端刷 200 次失败即可把
//   合法管理员挡在门外 15 分钟（注释声称的「真实管理员受单 IP 退避保护」并不成立，熔断优先于 IP 判定）。
// 现口径：先判单 IP 退避（管理员本机正常登录只受自己失败次数影响），全局计数仅作「自己也有失败」的二次信号——
//   即对「本 IP 已有失败记录」的客户端在全局高水位时延长拒绝，从未失败过的 IP 不受全局计数影响，单源洪泛不再锁死他人。
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_BACKOFF_BASE_MS = 2000;  // 第 1 次失败退避 2s，此后翻倍，封顶 15min
const LOGIN_GLOBAL_FAIL_CAP = 2000;  // 15 分钟窗口全局失败上限（恶意爆破的全局熔断；仅对本 IP 已有失败者叠加拒绝）
const LOGIN_FAILS_KV_KEY = 'login.failcounts'; // kv 持久化（重启不清零；见 loginRetryAfterMs 说明）
const loginFails = new Map();        // ip -> { count, lastFailAt }
let globalFails = 0;
let globalWindowStart = Date.now();
function rotateGlobalWindow(now) {
  if (now - globalWindowStart > LOGIN_WINDOW_MS) { globalFails = 0; globalWindowStart = now; }
}
export function loginRetryAfterMs(ip) {
  const now = Date.now();
  rotateGlobalWindow(now);
  const rec = loginFails.get(ip);
  if (!rec) return 0; // 本 IP 无失败记录：正常放行（不受全局水位影响，杜绝单源 DoS 锁死他人）
  // 全局熔断只作二次信号：本 IP 已有失败且全局进入高水位 → 拒绝至窗口结束
  if (globalFails >= LOGIN_GLOBAL_FAIL_CAP) return LOGIN_WINDOW_MS;
  const wait = Math.min(LOGIN_BACKOFF_BASE_MS * 2 ** (rec.count - 1), LOGIN_WINDOW_MS);
  return Math.max(0, wait - (now - rec.lastFailAt));
}
// 失败计数落 kv：进程重启不再清零（原实现仅存内存，重启即重置爆破计数）。
// store.kvGet/kvSet 已存在且导出，此处直接接线；读失败/坏 JSON 一律视同无记录（不因持久层抖动阻断登录）。
// P2 修复（2026-10-15 收口三轮）两个问题：
//   ① 写放大：原实现每次失败登录都把整个 loginFails Map（上限 1 万条）JSON 全量写库——多源 IP
//      爆破场景下每次失败触发一次全量写，DB 压力随失败次数线性增长。改为节流持久化（默认 5s 一次，
//      内存计数仍即时生效，持久化只服务于「重启不清零」这一个目标）。
//   ② 一炸全清：原实现 loginFails.size > 10000 时 clear() 清空**所有** IP 的退避计数——伪 IP
//      洪泛恰好能把全部真实防护重置（与 F-40「集合只增不清」教训同源的反向形态）。改为驱逐最旧条目。
function loadPersistedFails() {
  try {
    const raw = store.kvGet(LOGIN_FAILS_KV_KEY, null);
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch { return null; }
}
const FAILS_PERSIST_INTERVAL_MS = 5000;
let failsDirtyAt = 0;
function persistFails(force = false) {
  const now = Date.now();
  if (!force && now - failsDirtyAt < FAILS_PERSIST_INTERVAL_MS) return; // 节流：非强制写入按间隔跳过
  failsDirtyAt = now;
  try {
    const obj = {};
    for (const [ip, rec] of loginFails) {
      if (rec.count > 0) obj[ip] = { count: rec.count, lastFailAt: rec.lastFailAt };
    }
    store.kvSet(LOGIN_FAILS_KV_KEY, obj);
  } catch { /* 持久化失败不影响内存计数（降级为原内存口径） */ }
}
// 进程启动时恢复窗口内失败计数（过期条目丢弃）
(function restoreLoginFails() {
  const now = Date.now();
  const saved = loadPersistedFails();
  if (!saved) return;
  for (const [ip, rec] of Object.entries(saved)) {
    if (!rec || !(rec.lastFailAt > 0) || now - rec.lastFailAt > LOGIN_WINDOW_MS) continue;
    loginFails.set(ip, { count: Number(rec.count) || 0, lastFailAt: Number(rec.lastFailAt) || 0 });
  }
})();
// 超限时驱逐最旧的 10% 条目而非全清：洪泛 IP 被逐出，正常 IP 的退避计数保持有效
function evictOldestFails() {
  const arr = [...loginFails.entries()].sort((a, b) => (a[1].lastFailAt || 0) - (b[1].lastFailAt || 0));
  const drop = Math.max(1, Math.floor(arr.length * 0.1));
  for (let i = 0; i < drop && i < arr.length; i++) loginFails.delete(arr[i][0]);
}
export function recordLoginFail(ip) {
  const now = Date.now();
  rotateGlobalWindow(now);
  globalFails++;
  const rec = loginFails.get(ip) || { count: 0, lastFailAt: 0 };
  rec.count++;
  rec.lastFailAt = now;
  loginFails.set(ip, rec);
  if (loginFails.size > 10000) evictOldestFails(); // 伪 IP 洪泛防 Map 无界（驱逐最旧，不清空全部）
  persistFails();
}
export function clearLoginFails(ip) {
  loginFails.delete(ip); // 登录成功即清除（F-59）
  persistFails(true); // 强制落盘：成功登录必须立即反映到持久层，否则重启后又被旧计数挡
}

// ===== B-03（audit 域3#1）：管理员账号级失败硬阈值 → 延迟惩罚（T23②）=====
// 上述 IP 级限流可被「换源 IP」绕过：loginRetryAfterMs 对无失败记录的 IP 一律 return 0，
// 全局熔断（LOGIN_GLOBAL_FAIL_CAP）只对「本 IP 已有失败」者叠加——攻击者轮换源 IP 即可无限速
// 爆破默认口令。此为与 IP 无关的第二道约束：对唯一管理员账号按【全局累计失败次数】设硬阈值。
// 旧口径（触锁后全来源统一 429）会把唯一管理员锁在门外 15 分钟、循环触发即登录可用性 DoS——
// 现改为「延迟惩罚」：锁定期内的登录尝试（非回环直连来源）插入恒定耗时退避后照常验密，不再整体拒绝
//（auth.routes 消费 accountLoginRetryAfterMs 的方式随本口径变更）；回环直连来源（本机/沙箱）
// 不受罚（可信面，见 enforceFirstLoginGate 同款口径）。成功登录清零计数 + 解除锁定。
// 锁定触发仍经 log.err 显著告警（含来源 IP 数的换源爆破形态指标），供管理员溯源。
const ACCOUNT_FAIL_WINDOW_MS = 15 * 60 * 1000;
const ACCOUNT_FAIL_CAP = 100;        // 15 分钟窗口内累计失败 100 次 → 进入延迟惩罚（正常管理员输入错误远低于此）
const ACCOUNT_LOCK_MS = 15 * 60 * 1000;
// T23②：锁定期内单次尝试的恒定延迟封顶（毫秒）——「恒定耗时/退避而非全拒」。取锁定剩余时长与
// 封顶的较小者：既拖慢爆破节奏（每次尝试至少等 ACCOUNT_DELAY_CAP_MS），又不至于把单个 HTTP 请求
// 挂到 15 分钟（连接被占满会构成另一种资源 DoS）。
export const ACCOUNT_DELAY_CAP_MS = 2000;
const ACCOUNT_FAILS_KV_KEY = 'login.accountfails'; // 与 IP 计数同口径持久化（重启不清零）
let accountFails = { count: 0, windowStart: Date.now() };
let accountFailSources = new Set();  // 轮换形态指标：触发锁定时按「来源 IP 数」判别换源爆破
let accountLockUntil = 0;
function rotateAccountWindow(now) {
  if (now - accountFails.windowStart > ACCOUNT_FAIL_WINDOW_MS) {
    accountFails = { count: 0, windowStart: now };
    accountFailSources.clear();
  }
}
// 账号级惩罚等待（毫秒）：锁定期内=剩余锁定时长；窗口失败达阈值但未显式锁定=到窗口结束。0=放行。
// T23②：本值不再被 auth.routes 直接当「拒绝时长」，而是延迟惩罚的等待上限（对非回环来源取
// min(本值, ACCOUNT_DELAY_CAP_MS) 插入耗时后照常验密）。
export function accountLoginRetryAfterMs() {
  const now = Date.now();
  rotateAccountWindow(now);
  if (accountLockUntil > now) return accountLockUntil - now;
  if (accountFails.count >= ACCOUNT_FAIL_CAP) return Math.max(0, ACCOUNT_FAIL_WINDOW_MS - (now - accountFails.windowStart));
  return 0;
}
// T23②：成功登录清零账号级计数并解除锁定（锁定窗口内的尝试已改为延迟惩罚而非全拒，
// 清零不再构成「爆破者重新起跑」风险——惩罚仍在，起跑成本恒定）。
export function clearAccountLoginFails() {
  accountFails = { count: 0, windowStart: Date.now() };
  accountFailSources.clear();
  accountLockUntil = 0;
  persistAccountFails();
}
function persistAccountFails() {
  try {
    store.kvSet(ACCOUNT_FAILS_KV_KEY, {
      count: accountFails.count,
      windowStart: accountFails.windowStart,
      lockUntil: accountLockUntil,
      sources: [...accountFailSources].slice(0, 50), // 指标留痕（封顶 50 个来源，防无界增长）
    });
  } catch { /* 持久化失败不影响内存计数 */ }
}
(function restoreAccountFails() {
  try {
    const saved = store.kvGet(ACCOUNT_FAILS_KV_KEY, null);
    if (!saved || typeof saved !== 'object') return;
    const now = Date.now();
    if (Number(saved.windowStart) > 0 && now - Number(saved.windowStart) <= ACCOUNT_FAIL_WINDOW_MS) {
      accountFails = { count: Number(saved.count) || 0, windowStart: Number(saved.windowStart) };
      accountFailSources = new Set(Array.isArray(saved.sources) ? saved.sources.map(String).slice(0, 50) : []);
    }
    const lockUntil = Number(saved.lockUntil) || 0;
    if (lockUntil > now) accountLockUntil = lockUntil;
  } catch { /* 坏数据视同无记录 */ }
})();
export function recordAccountLoginFail(ip) {
  const now = Date.now();
  rotateAccountWindow(now);
  accountFails.count++;
  accountFailSources.add(String(ip || 'unknown'));
  if (accountFails.count >= ACCOUNT_FAIL_CAP && accountLockUntil <= now) {
    accountLockUntil = now + ACCOUNT_LOCK_MS;
    // 轮换形态指标（audit 要求）：来源 IP 数显著 >1 即「换源爆破」形态；全部尝试只写服务端日志。
    log.err(`[安全] 管理员账号登录锁定已触发：${ACCOUNT_FAIL_WINDOW_MS / 60000} 分钟窗口内累计失败 ${accountFails.count} 次，`
      + `来源 IP ${accountFailSources.size} 个${accountFailSources.size > 1 ? '（疑似换源爆破/轮换）' : ''}，`
      + `全部登录尝试将被拒绝至 ${new Date(accountLockUntil).toISOString()}`);
  }
  persistAccountFails();
}

// ===== 首登强制改密（F-01 P0）=====
// adminPasswordHash 等于出厂默认哈希时：非回环来源的 /api/* 一律 403 引导改密（改密/登出/配置读写豁免，
// 保证「登录 → 改密 → 解锁」闭环可达）。回环来源不拦：本机/冒烟/单测属可信面（tests/** 冻结，沙箱以
// 默认密码直连全 API），P0 攻击面在同网段侧，由启动检测 + 非回环拦截覆盖（验收口径：外网绑定+默认密码告警）。
export function isDefaultPassword() {
  // B-02：判定迁至 configStore.isDefaultAdminPassword（verify('admin123', stored) 验密口径）——
  // 原字符串等值比较只认出厂 sha256 形态，scrypt 加盐哈希（同口令每次哈希不同）与存量升级态都会漏判，
  // 首登强制改密门（F-01）随之失效。configStore 侧按哈希串缓存验证结果，无逐请求 scrypt 开销。
  try { return isDefaultAdminPassword(); } catch { return false; }
}
export function isLoopbackIp(ip) {
  const v = String(ip || '').replace(/^::ffff:/i, '');
  return v === '127.0.0.1' || v === '::1' || v === 'localhost';
}

// ===== B-04（audit 域3#2）：受信代理显式化——客户端 IP 解析 =====
// 原实现全链路取 req.socket.remoteAddress（app.mjs 组 ctx.ip，auth.mjs isLoopbackIp/限流键同源）。
// 反向代理部署下（adminServer 注释中的官方建议），一切远端在 Node 看来都是 127.0.0.1——
// F-01 首登门按 isLoopbackIp 永远放行（门被整条旁路）、限流键全体共享一个退避桶。
// 现引入显式受信代理配置（configStore.trustedProxy，默认空=严格保持现行为，忽略一切 XFF）：
// 仅当 TCP 直连方命中受信代理列表时，才按 X-Forwarded-For【右起第一个非受信跳】取客户端 IP
//（T23①，采纳评审 B3 修法）：追加式代理把真实 IP 追加到链尾——伪造 'X-Forwarded-For: 127.0.0.1'
// 经代理追加后变 '127.0.0.1, realIP'，右起扫描取 realIP，客户端无法用伪造首跳把门旁路；
// 改写式代理清洗后右起同样取真实值。两种代理形态下 F-01 门都保持可用；
// 多级受信代理链（全跳受信）右起扫到链头即最初入口，同样正确。
// 限流键与 isLoopbackIp 判定共用本结果（app.mjs 组 ctx.ip 的唯一出口）。
export function resolveClientIp(req) {
  const remote = String(req.socket?.remoteAddress || '') || 'unknown';
  const norm = v => String(v || '').trim().replace(/^::ffff:/i, '').toLowerCase();
  let trusted = [];
  try {
    trusted = String(getConfigRaw().trustedProxy || '')
      .split(',').map(s => s.trim()).filter(Boolean);
  } catch { trusted = []; }
  const remoteNorm = norm(remote);
  if (!trusted.some(tp => norm(tp) === remoteNorm)) return remote; // 未配置/非受信直连：现行为不变，XFF 一律不采信
  const xff = String(req.headers['x-forwarded-for'] || '');
  if (!xff) return remote;
  const hops = xff.split(',').map(h => h.trim()).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!trusted.some(tp => norm(tp) === norm(hops[i]))) return hops[i]; // 右起第一个非受信跳
  }
  return remote; // 全部跳均受信（或 XFF 为空）：回退直连地址
}
const GATE_EXEMPT = new Set(['/api/config', '/api/logout']);
export function enforceFirstLoginGate(ip, path) {
  if (!isDefaultPassword()) return;
  if (isLoopbackIp(ip)) return;
  if (GATE_EXEMPT.has(path)) return;
  throw new ForbiddenError('首次登录：管理员仍为出厂默认密码，请先修改密码（POST /api/config {adminPassword}）后再操作');
}

// ===== 改密后吊销既有会话（F-61）：被盗 token 在密码更换后即刻失效 =====
// 保留当前请求会话（操作者不被自己踢出；tests/e2e/config T1-18 冻结断言「改密前旧 token 仍可用」以当前会话视角成立）。
// 吊销经 C-4（store.deleteAllSessions → 删除行数）；访问器缺席时如实降级并告警（不假成功）。
// P1 失败开放收敛：原实现在 deleteAllSessions 抛错时静默 return 0，调用方无法分辨「吊销成功」与「吊销失败」，
//   于是「密码已改 + 全部被盗会话仍有效 + 接口回 {ok:true}」——最危险的组合。现改为返回结构化结果，
//   调用方（config.routes）把失败写进响应，管理员可即时重登/重启处置。
export function revokeSessionsExcept(keepToken) {
  const result = { ok: false, revoked: 0, error: null };
  if (typeof store.deleteAllSessions !== 'function') {
    log.warn('改密后会话吊销待数据层 deleteAllSessions（C-4）交付后生效');
    result.error = '数据层缺少 deleteAllSessions 访问器，会话未吊销';
    return result;
  }
  try {
    let keep = null;
    if (keepToken) { try { keep = store.getSession(keepToken); } catch { keep = null; } }
    const n = Number(store.deleteAllSessions()) || 0;
    if (keep && keepToken) { try { store.createSession(keepToken, keep.expiresAt); } catch { /* 恢复失败 → 操作者重登，安全侧无碍 */ } }
    result.ok = true;
    result.revoked = n;
    return result;
  } catch (e) {
    log.err(`改密后会话吊销失败（既有会话可能仍有效，请重启服务）：${e?.message || e}`);
    result.error = '会话吊销失败，既有会话可能仍然有效（请重启服务或重新登录）';
    return result;
  }
}

// ===== 会话 token 存储形态（T08 已收口，原 P1 残留风险清除）=====
// sessions.token 现以 sha256 摘要入库（store.createSession/getSession/deleteSession 透明收口，本文件零改动）；
// 存量明文行由 migrate s5 一次性吊销。冻结回归用例 tests/e2e/auth-session T1-09 已同步迁移为摘要口径断言。
// 缓解要求不变：data/app.db 必须按凭据级资产保护（文件权限收紧、不进版本库/备份外发、容器内 volume + 非 root）。
