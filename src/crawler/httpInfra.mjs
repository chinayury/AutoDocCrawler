// HTTP 基础设施层（F-16 拆分自 recon.mjs）：统一 fetch 收口 + SSRF 安全闸（F-02）+ 浏览器池 + 渲染抓取
// 职责边界：本模块只回答「怎么取」（超时/UA/重定向/安全闸/浏览器池/账号 cookie 注入），
// 不做「取什么」的侦察决策（probe/detect 留在 recon.mjs）。
// 依赖纪律（§1.2 规则 3）：crawler 禁止「静态」import db——账号矩阵（v3）经 setAccountResolver 注入回调；
//   未注入时按需动态 import db/store（仅渲染/智能抓取/kb-repo cookie 路径触库，CLI 纯探测抓取零 DB 依赖）。
// 环境开关（每次调用现读，F-35 同语义）：
//   FETCH_ALLOW_LOOPBACK=0   收紧默认策略：拒绝环回（127.0.0.0/8、::1、localhost）。默认放行环回——
//                            冻结测试套件（smoke/e2e/bench 的 fixture 夹具）全跑在 127.0.0.1，须保持可用；
//   FETCH_ALLOW_PRIVATE=1    完全放开内网段校验（仅限确有内网文档源且风险自担的部署）。
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent } from 'undici';
import { settings } from '../config/config.mjs';
import { log } from '../core/log.mjs';
import { robotsEnforceGuard } from './robotsGate.mjs'; // robots 门（站点抓取链路作用域内生效；api/kb/repo 通道为 no-op）

const MAX_REDIRECTS = 20; // 手动重定向上限（对齐 undici follow 默认量级）

// ===== F-02 SSRF 安全闸 =====
// UrlPolicyError：命中安全策略的 URL 一律拒绝。nonRetryable=true——pipeline.attempt 对其不重试；
// core/errors.mjs 落地后按 AppError('ForbiddenError') 形态映射 403（C-5 契约）。
export class UrlPolicyError extends Error {
  constructor(message, url) {
    super(message);
    this.name = 'UrlPolicyError';
    this.url = url;
    this.nonRetryable = true; // 安全拒绝不可重试（重试只会重复撞墙）
  }
}

// 环境开关现读（部署期可通过 env 收紧/放开，无需改码）
function envOn(name) {
  const v = String(process.env[name] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}
function envOff(name) {
  const v = String(process.env[name] ?? '').trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'no';
}

// IPv4 私网/保留段判定：返回命中段描述（'loopback' | 'private'），未命中返回 null
function classifyIpv4(ip) {
  const m = String(ip).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return 'private'; // 非 IPv4 字面量却进了 v4 分支：按不可信处理
  const [, a, b, c] = m.map(Number);
  if (a === 127) return 'loopback';                    // 127.0.0.0/8 环回
  if (a === 10) return 'private';                      // 10.0.0.0/8
  if (a === 0) return 'private';                       // 0.0.0.0/8 未指定
  if (a === 100 && b >= 64 && b <= 127) return 'private'; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return 'private';        // 169.254.0.0/16 链路本地（含云元数据端点）
  if (a === 172 && b >= 16 && b <= 31) return 'private';  // 172.16.0.0/12
  if (a === 192 && b === 168) return 'private';        // 192.168.0.0/16
  if (a === 192 && b === 0 && c === 0) return 'private';  // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return 'private';  // 192.0.2.0/24 TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return 'private'; // 198.18.0.0/15 基准测试段
  if (a === 198 && b === 51 && c === 100) return 'private';  // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return 'private';   // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return 'private';                      // 224.0.0.0/4 组播 + 240.0.0.0/4 保留
  return null;
}

// 展开 IPv6 字面量为 8 个 16 位无符号组（兼容 :: 压缩、全写、前后缀空段）；解析失败返回 null
function ipv6Groups(s) {
  const halves = String(s).split('::');
  if (halves.length > 2) return null;
  const parse = (p) => (p ? p.split(':').filter(Boolean) : []);
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const okGroup = (g) => /^[0-9a-f]{1,4}$/.test(g);
  if (!head.every(okGroup) || !tail.every(okGroup)) return null;
  const zeros = 8 - head.length - tail.length; // :: 至少代表一个全零组
  if (halves.length === 2) { if (zeros < 1) return null; }   // 含 ::：必须至少省一个组
  else if (zeros !== 0 || head.length !== 8) return null;    // 无 ::：必须正好 8 组
  return [
    ...head.map(g => parseInt(g, 16)),
    ...new Array(zeros).fill(0),
    ...tail.map(g => parseInt(g, 16)),
  ];
}

// 两个 16 位组 → 点分 IPv4（v4 映射 / NAT64 / 6to4 内嵌地址解出用）
function hexToIpv4(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

// 首 16 位位段判定：fe80::/10 链路本地、fc00::/7 ULA、ff00::/8 组播、2001:db8::/32 文档段
function firstGroupVerdict(first, s) {
  if (Number.isNaN(first)) return null;
  if ((first & 0xffc0) === 0xfe80) return 'private';
  if ((first & 0xfe00) === 0xfc00) return 'private';
  if ((first & 0xff00) === 0xff00) return 'private';
  if (s.startsWith('2001:db8:')) return 'private';
  return null;
}

// IPv6 判定（::1 环回；v4 映射、链路本地、ULA、组播、文档段按私网处理）
// 关键前置：new URL().hostname 对 IPv6 字面量返回「带方括号」形态（[::1]），必须先剥括号再判定——
//   否则 isIP() 恒返回 0，字面量分支被整体跳过，伪装成 IPv6 的内网地址会被当成「公网主机名」放行。
// 需额外解出的三类「内嵌 IPv4」形态（解出后一律按 IPv4 复判，让既有私网段规则重新生效）：
//   · ::ffff:a.b.c.d / ::ffff:7f00:1（v4 映射，含全写 0:0:0:0:0:ffff:x:y）
//   · 64:ff9b::/96（NAT64，含 64:ff9b:1::/48 本地前缀形态）
//   · 2002::/16（6to4：前 32 位即内嵌 IPv4）
// 另 ::/96（RFC4291 已废弃的 IPv4 兼容段）高 96 位全零，低 32 位同样是 IPv4，一并复判。
function classifyIpv6(ip) {
  const s = String(ip).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (s === '::1') return 'loopback';
  if (s === '::') return 'private'; // 未指定地址
  // ① 尾部点分 IPv4 形态（::ffff:1.2.3.4 / ::1.2.3.4 / ::ffff:0:1.2.3.4）：
  //    高 96 位全零或为 ::ffff: 映射时，低 32 位即真实 IPv4，解出后按 IPv4 复判；其余形态不可信
  const dotted = s.match(/^((?:[0-9a-f]{0,4}:)*)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    const head = dotted[1].split(':').filter(Boolean);
    const allZero = head.every(g => parseInt(g, 16) === 0);
    const v4mapped = head.length > 0 && parseInt(head[head.length - 1], 16) === 0xffff
      && head.slice(0, -1).every(g => parseInt(g, 16) === 0);
    return allZero || v4mapped ? classifyIpv4(dotted[2]) : 'private';
  }
  const g = ipv6Groups(s);
  if (!g) return firstGroupVerdict(parseInt(s.split(':')[0], 16), s); // 展开失败：退回原首组判定
  // ② ::ffff:x:y 十六进制 v4 映射（含 0:0:0:0:0:ffff:x:y 全写）——低 32 位即 IPv4
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return classifyIpv4(hexToIpv4(g[6], g[7]));
  }
  // ③ NAT64 64:ff9b::/96：前 96 位是 NAT64 前缀，低 32 位即内嵌 IPv4——[64:ff9b::a9fe:a9fe]
  //    就是 169.254.169.254（云元数据端点），必须挡在闸外
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return classifyIpv4(hexToIpv4(g[6], g[7]));
  }
  // ④ 6to4 2002::/16：前 32 位即内嵌 IPv4（可指向内网/元数据），解出后复判
  if (g[0] === 0x2002) return classifyIpv4(hexToIpv4(g[1], g[2]));
  // ⑤ ::/96（IPv4 兼容段，已废弃）：高 96 位全零时低 32 位即 IPv4；其中 ::64:ff9b
  //    （0:0:0:0:0:0:64:ff9b）是 NAT64 前缀的尾组书写形态，直接按私网挡掉
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    if (g[6] === 0x0064 && g[7] === 0xff9b) return 'private';
    return classifyIpv4(hexToIpv4(g[6], g[7]));
  }
  return firstGroupVerdict(g[0], s);
}

export function isPrivateIp(ip) {
  const s = String(ip ?? '').trim().replace(/^\[|\]$/g, ''); // 兼容带方括号的 IPv6 字面量
  const t = isIP(s);
  if (t === 4) return classifyIpv4(s);
  if (t === 6) return classifyIpv6(s);
  return 'private'; // 非法 IP 字面量：不可信
}

// DNS 解析、全部地址复检与连接共享同一份快照；不缓存「可访问」结论。
const normalizeHost = hostname => String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
function assertVerdict(verdict, u) {
  if (!verdict) return;
  if (verdict === 'loopback' && !envOff('FETCH_ALLOW_LOOPBACK')) return;
  if (envOn('FETCH_ALLOW_PRIVATE')) return;
  throw new UrlPolicyError(`目标命中内网/保留地址段（${verdict}），拒绝访问：${u.href}`, u.href);
}

async function resolvePublicUrl(raw) {
  const rawStr = String(raw ?? '');
  let u;
  try { u = new URL(rawStr); } catch { throw new UrlPolicyError(`非法 URL：${rawStr}`, rawStr); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new UrlPolicyError(`仅允许 http/https 协议，拒绝 ${u.protocol.replace(/:$/, '')}：${u.href}`, u.href);
  }
  const host = normalizeHost(u.hostname);
  // localhost 名称仍受环回开关约束，实际解析出的地址另外逐条校验。
  if (/^localhost$|\.localhost$/.test(host)) assertVerdict('loopback', u);
  const family = isIP(host);
  let records;
  try {
    records = family ? [{ address: host, family }] : await lookup(host, { all: true, verbatim: true });
    if (!records.length || records.some(a => !isIP(a.address) || isIP(a.address) !== a.family)) throw new Error('invalid DNS answer');
  } catch {
    throw new UrlPolicyError(`目标主机无法解析（DNS），按安全策略拒绝：${u.hostname}`, u.href);
  }
  for (const record of records) assertVerdict(isPrivateIp(record.address), u);
  // 拷贝原始值，确保异步连接只能使用本跳已校验的地址。
  return { host, records: records.map(({ address, family }) => ({ address, family })) };
}

// 安全闸公共契约保持 Promise<void>；单独调用只校验，timedFetch 内部另外绑定连接。
export async function assertPublicUrl(raw) {
  await resolvePublicUrl(raw);
}

function pinnedDispatcher({ host, records }) {
  return new Agent({
    connect: {
      // 让 Node 的地址族自动选择/失败回退只在本跳全部已校验的地址之间发生。
      autoSelectFamily: true,
      lookup(hostname, options, callback) {
        if (normalizeHost(hostname) !== host) {
          callback(new UrlPolicyError(`连接主机与已校验主机不一致：${hostname}`, hostname));
          return;
        }
        const family = typeof options === 'number' ? options : options?.family;
        const candidates = records.filter(a => !family || a.family === family);
        if (!candidates.length) {
          callback(new UrlPolicyError(`目标主机缺少已校验的地址族：${hostname}`, hostname));
          return;
        }
        if (options?.all) callback(null, candidates.map(a => ({ ...a })));
        else callback(null, candidates[0].address, candidates[0].family);
      },
    },
  });
}

// URL userinfo 剥离：页面提取的链接可能形如 https://user:pass@host/x（远端可控输入），
// 直接沿用会把凭据写进请求头、日志与导出账本。抓取不需要 Basic Auth，一律剥掉。
// 非法 URL 原样返回（由 assertPublicUrl 拒绝），无凭据 URL 原样返回（同一字符串，零分配）。
export function stripUrlCredentials(url) {
  const s = String(url ?? '');
  let u;
  try { u = new URL(s); } catch { return s; }
  if (!u.username && !u.password) return s;
  u.username = '';
  u.password = '';
  return u.href;
}

// ===== 响应体读取上限 + HTML 编码探测 =====
// 背景（借鉴 LinkScraper 的 _read_limited / detect_encoding）：
//   ① res.text()/arrayBuffer() 一次性读完全量——故障或恶意响应的数 GB 体会打满进程内存；
//   ② Node fetch 的 res.text() 按规范只按 UTF-8 解码，GBK/GB2312 中文文档站会整篇乱码进产物
//      （浏览器渲染路径无此问题：Chromium 自行处理编码，缺口只在静态路径）。
// 上限取值：HTML 32MB（真实文档页 <5MB，留足内联数据余量）；二进制 128MB（repo tarball 极值）。
export const MAX_HTML_BYTES = 32 * 1024 * 1024;
export const MAX_BINARY_BYTES = 128 * 1024 * 1024;

// 流式读取响应体，超过 limit 即截断。截断的响应由调用方按失败/降级处理——绝不撑大内存。
// 返回 { buffer, truncated }；无 body（HEAD/204）时 buffer 为空、truncated=false。
export async function readCapped(res, limit = MAX_HTML_BYTES) {
  if (!res) return { buffer: Buffer.alloc(0), truncated: false };
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength <= limit) return { buffer: buf, truncated: false };
    return { buffer: buf.subarray(0, limit), truncated: true };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        const keep = limit - (total - value.byteLength);
        if (keep > 0) chunks.push(Buffer.from(value.subarray(0, keep))); // subarray 视图先拷出再拼
        truncated = true;
        break;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { await reader.cancel(); } catch { /* 流已结束/已取消：忽略 */ }
  }
  return { buffer: Buffer.concat(chunks), truncated };
}

// 编码探测（优先级同 LinkScraper detect_encoding）：
//   HTTP Content-Type charset → HTML meta（仅扫前 4KB，latin1 单字节保底不抛错）→
//   utf-8 严格试错 → gb18030（中文站点最常见的非 UTF-8 编码）→ utf-8 非致命兜底。
// iso-8859-1/latin-1 是 RFC 2616 历史默认值，不代表真实编码，跳过（浏览器同语义）。
const _CHARSET_RE = /charset\s*=\s*["']?\s*([a-z0-9_\-:.]+)/i;
const _META_CHARSET_RE = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_\-:.]+)/i;
const _IGNORED_CHARSETS = new Set(['iso-8859-1', 'latin-1', 'ascii', 'us-ascii']);

// 候选标签可用性：未知标签（TextDecoder 构造抛 RangeError）与历史默认值一律视为「没声明」
function _usableLabel(label) {
  if (!label) return null;
  const enc = String(label).toLowerCase();
  if (_IGNORED_CHARSETS.has(enc)) return null;
  try { new TextDecoder(enc); return enc; } catch { return null; }
}

export function detectCharset(buffer, contentType = '') {
  const head = _CHARSET_RE.exec(String(contentType || ''));
  const fromHeader = _usableLabel(head && head[1]);
  if (fromHeader) return fromHeader;

  // meta 只在前 4KB 找：latin1 保底映射保证 ASCII 元信息不丢、扫描本身不抛解码错
  const meta = _META_CHARSET_RE.exec(buffer.subarray(0, 4096).toString('latin1'));
  const fromMeta = _usableLabel(meta && meta[1]);
  if (fromMeta) return fromMeta;

  // Q4（质量审计）：fatal 试错只对前 64KB 判定——编码声明与 BOM 均在头部，全量试错会让
  // 32MB 响应被完整解码最多三遍。{stream:true} 容忍截断处的不完整尾序列（不误报为非法），
  // 最终解码（调用方）仍是全量，判定结果不受采样窗口影响。
  const probe = buffer.byteLength > 65536 ? buffer.subarray(0, 65536) : buffer;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(probe, { stream: true });
    return 'utf-8';
  } catch { /* 非 UTF-8：继续 */ }
  try {
    new TextDecoder('gb18030', { fatal: true }).decode(probe, { stream: true });
    return 'gb18030';
  } catch { /* 继续兜底 */ }
  return 'utf-8'; // 非致命解码产出替换字符，永不抛错（cheerio 仍可解析结构）
}

// HTML 响应 → { html, encoding, truncated, bytes }：读取上限 + 编码探测二合一，fetchHtml 唯一解码入口。
// encoding 必为 _usableLabel 验证过或兜底常量，TextDecoder 构造不会抛错，故不再包 try/catch。
export async function decodeHtmlResponse(res, { limit = MAX_HTML_BYTES } = {}) {
  const { buffer, truncated } = await readCapped(res, limit);
  const encoding = detectCharset(buffer, res && res.headers ? res.headers.get('content-type') : '');
  const html = new TextDecoder(encoding).decode(buffer);
  return { html, encoding, truncated, bytes: buffer.byteLength };
}

// ===== 反爬挑战页内容级检测（P02，borrow:crawlee blocked.ts RETRY_CSS_SELECTORS）=====
// 200 状态码不再是唯一真相：Cloudflare managed challenge / AWS WAF / Imperva 会以 200 返回挑战页。
// 子串/正则特征表命中即 challenged=true（软标记，不改变响应消费——由调用方按渲染重试/退避分流）。
// 导出仅供单测（P02/T12② 验收）。
const CHALLENGE_RES = [
  /challenges\.cloudflare\.com/i,       // Cloudflare challenge/turnstile 资源
  /\/cdn-cgi\/challenge-platform\//i,   // Cloudflare challenge 平台路径（managed challenge 页内嵌）
  /awswaf\.com|\/awswaf\//i,            // AWS WAF challenge.js/captcha.js 资源
  /_Incapsula_Resource/i,               // Imperva/Incapsula 挑战脚本
];
export function looksChallenge(html) {
  const s = String(html ?? '');
  return s.length > 0 && CHALLENGE_RES.some(re => re.test(s));
}

// ===== 统一 fetch 收口（§13.1）：SSRF 闸 + 超时（全程 deadline）+ 手动重定向逐跳复检 + UA 注入 =====
// UA/超时每次调用现读 settings（F-35：管理台改 UA/超时 reload 后立即生效，不再用模块顶层快照）。
// 重定向改为 manual 逐跳跟随：每一跳经 assertPublicUrl 复检（F-02：重定向后被爬内容注入→探内网的链路封死），
// 跨 origin 剥离 Cookie/Authorization（对齐浏览器 follow 语义）；redirect:'manual' 透传时不跟随。
// T12①（security/high）：凭据恢复一次性闸——一旦发生过跨 origin 剥离（stripped），后续任何跳转
// 都不再从 baseHeaders 整体恢复 Cookie/Authorization。堵死「A 302 跨域 B、B 内部再 302 同域 → 第三跳
// 从 baseHeaders 恢复、A 的登录凭据发给 B」泄漏链：完整头仅在「从未跨域剥离 且 目标 origin===最初
// origin」时保留。
export async function timedFetch(url, { method = 'HEAD', ua = settings.userAgent, redirect = 'follow', timeout = settings.requestTimeout, signal, accept, headers, robotsBypass } = {}) {
  url = stripUrlCredentials(url); // 入口剥凭据：调用方传入的 URL 即可远控（页面提取/决策产出），凭据不进请求头与日志
  let pinned = await resolvePublicUrl(url); // 首跳解析、复检；下方连接直接消费这份地址快照
  // robots 门（站点抓取链路作用域内生效）：log 仅记事件；enforce 命中 Disallow 抛 RobotsBlockedError（nonRetryable）。
  // robotsBypass 供 robotsGate 自取 robots.txt 使用（防递归）；off 模式/无作用域（api/kb/repo 通道）本检查为 no-op。
  if (!robotsBypass) await robotsEnforceGuard(url, 'fetch');
  const totalMs = Number(timeout) > 0 ? Number(timeout) : 20000;
  const deadline = Date.now() + totalMs;
  const baseHeaders = { 'User-Agent': ua, 'Accept': accept || '*/*', ...(headers || {}) };
  let origin0 = '';
  try { origin0 = new URL(url).origin; } catch { origin0 = ''; }
  let crossOriginStripped = false; // T12①：跨 origin 剥离发生过一次即永久关闭凭据恢复
  let current = url;
  let m = method;
  let hopHeaders = baseHeaders;
  let hops = 0;
  for (;;) {
    if (++hops > MAX_REDIRECTS) throw new Error(`重定向次数超过上限（>${MAX_REDIRECTS}）：${url}`);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const e = new Error(`请求超时（>${totalMs}ms）：${url}`);
      e.timeout = true;
      throw e;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), remaining);
    // A-26①：abort 监听器保存具名 handler，本跳 fetch 结束（含异常/超时）后在 finally 移除——
    // 原实现用内联 once 监听器，请求正常完成时 never fires、恒挂在调用方 signal 上，长命 signal
    // 随请求数线性累积监听器（长任务数万请求的内存/遍历开销）。
    let onAbort = null;
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else {
        onAbort = () => ctrl.abort();
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    let res;
    const dispatcher = pinnedDispatcher(pinned);
    try {
      // URL 保留原域名，使 Host/TLS SNI/证书校验照旧；仅底层 lookup 使用已校验 IP。
      res = await fetch(current, { method: m, redirect: 'manual', signal: ctrl.signal, headers: hopHeaders, dispatcher });
    } catch (error) {
      // abort/连接失败时无响应体需要保留，立即终止在途连接，避免优雅关闭等待连接超时。
      await dispatcher.destroy().catch(() => {});
      throw error;
    } finally {
      clearTimeout(t);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      // close 为优雅关闭：已有响应体继续流式读取/取消，结束后释放连接；不可 await 阻塞返回响应头。
      void dispatcher.close().catch(() => {});
    }
    const loc = res.headers.get('location');
    if (redirect === 'follow' && [301, 302, 303, 307, 308].includes(res.status) && loc) {
      try { await res.body?.cancel(); } catch { /* 释放重定向中间响应体，防连接悬挂 */ }
      let next;
      try { next = new URL(loc, current); } catch { return res; } // Location 非法：如实返回该 3xx 响应
      // 重定向目标同样可远控：先剥凭据再复检（凭据不参与判定，也不会随 next.href 外泄）
      const cleaned = stripUrlCredentials(next.href);
      pinned = await resolvePublicUrl(cleaned); // 每跳重新解析/复检/钉扎，同域重定向也不复用旧结论
      if (!robotsBypass) await robotsEnforceGuard(cleaned, 'redirect'); // robots 门：重定向落点逐跳复评（跨 host 时按新 host 缓存评估）
      // T12①：跨 origin（相对当前跳）即置位凭据恢复闸；此后仅「目标 origin===最初 origin 且从未
      // 跨域剥离」保留完整头——同域回跳/跨域链一律剥离，凭据不再被恢复发往非预期主机。
      let prevOrigin = '';
      try { prevOrigin = new URL(current).origin; } catch { prevOrigin = ''; }
      if (next.origin !== prevOrigin) crossOriginStripped = true;
      hopHeaders = (!crossOriginStripped && next.origin === origin0) ? baseHeaders : stripSensitiveHeaders(baseHeaders);
      if (res.status === 303 || (![307, 308].includes(res.status) && m !== 'GET' && m !== 'HEAD')) m = 'GET';
      current = cleaned;
      continue;
    }
    return res;
  }
}

function stripSensitiveHeaders(headers) {
  const out = { ...headers };
  delete out['Cookie'];
  delete out['cookie'];
  delete out['Authorization'];
  delete out['authorization'];
  return out;
}

// 抓取一页 HTML（带 UA、跟随重定向）：编码自适应 + 响应体上限（GBK 站点不再整篇乱码，见 decodeHtmlResponse）
// A-17① additive：返回对象补透 etag/lastModified（源端条件校验 If-None-Match/If-Modified-Since 的凭据源；
// 缺头为空串，调用方按「无凭据」处理）。
// P02/T12②：返回对象补 challenged 标记（200 反爬挑战页内容级检测——looksChallenge 命中即 true）。
// T12③：返回对象透出 headers（get(name) 大小写不敏感代理到底层响应头）——修复 recon pageHeaders
// 恒 null、HTTP Link 头声明的 markdown 变体直取优化永不生效。
export async function fetchHtml(url, { ua = settings.userAgent, accept } = {}) {
  // P50：accept 可选透传（内容协商；未传时请求形状与旧版逐字节一致）
  const r = await timedFetch(url, { method: 'GET', ua, ...(accept ? { headers: { Accept: accept } } : {}) });
  const { html, encoding, truncated } = await decodeHtmlResponse(r);
  if (truncated) log.dim(`  ${url} 响应体超过 ${MAX_HTML_BYTES} 字节上限，已截断`);
  return {
    html, finalUrl: r.url || url, status: r.status,
    contentType: r.headers.get('content-type') || '', encoding, truncated,
    etag: r.headers.get('etag') || '', lastModified: r.headers.get('last-modified') || '',
    challenged: looksChallenge(html),
    headers: { get: (name) => { try { return r.headers.get(name); } catch { return null; } } },
  };
}

// ===== 账号矩阵 cookie 选用（F-16 注入化 / F-08 收口）=====
// 引擎/宿主经 setAccountResolver(fn) 注入：fn(hostname, { touch }) → { id, cookies, site } | null
//（注入方自行决定 pickAccountForHost/touchAccount 的触库时机）；未注入时按需动态 import db/store 兜底
//（保持既有行为：仅真正需要 cookie 的路径触库，store 缺席/损坏一律静默回落）。
let accountResolver = null;
export function setAccountResolver(fn) {
  accountResolver = typeof fn === 'function' ? fn : null;
}
let storeMod; // 动态加载缓存（undefined=未加载；加载失败保持 null 语义）
async function resolveAccountCookie(hostname, { touch = true } = {}) {
  if (!hostname) return null;
  if (accountResolver) {
    try { return accountResolver(hostname, { touch }) || null; } catch { return null; }
  }
  try {
    storeMod ??= await import('../db/store.mjs'); // 动态 import：CLI 纯探测/静态抓取路径永不触库（F-16）
    const acc = storeMod.pickAccountForHost(hostname);
    if (acc && acc.cookies && touch) { try { storeMod.touchAccount(acc.id); } catch { /* 轮换记账失败不致命 */ } }
    return acc && acc.cookies ? acc : null;
  } catch { return null; }
}

// 飞书域判定（全局 feishuCookies 回落的唯一前置条件）。
// 必须只匹配 hostname 后缀（feishu.cn / larksuite.com，含任意子域）：早先用 /feishu\.cn|larksuite\.com/i
// 对整条 URL 做匹配，导致 https://evil.example.com/redirect?to=feishu.cn 也命中回退分支，
// 把登录 cookie 注入到攻击者可控站点（cookie 泄漏）；现在只认权威域名本身。
const FEISHU_HOST_RE = /(^|\.)feishu\.cn$/i;
const LARKSUITE_HOST_RE = /(^|\.)larksuite\.com$/i;
export function isFeishuHost(url) {
  let host = '';
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { return false; }
  return FEISHU_HOST_RE.test(host) || LARKSUITE_HOST_RE.test(host);
}

// 为下载 URL 解析 Cookie 请求头（F-08 采集侧：kb/repo 归档下载按域名后缀匹配启用账号携带登录态）：
// 账号矩阵命中（touch 记轮换）→ 全局飞书 cookie 域名回落（旧行为）→ 空串
export async function cookieHeaderForUrl(url) {
  let hostname = '';
  try { hostname = new URL(String(url)).hostname; } catch { return ''; }
  const acc = await resolveAccountCookie(hostname, { touch: true });
  if (acc && acc.cookies) return acc.cookies;
  if (settings.feishuCookies && isFeishuHost(url)) return settings.feishuCookies;
  return '';
}

// ===== 浏览器池（§10.5 / F-38）：上限取「所有活跃 run 声明值的最大值」，run 结束归还 =====
// per-run 覆写全局的旧行为废除（F-38：多目标并发各带 browserPoolSize 时后启动 run 不再静默改写先启动 run 的上限）。
// beginBrowserScope(n) 返回解除函数，由通道 run 入口（base.runStageAdapter）在 run 结束时调用；
// setBrowserPoolSize(n) 保留为兼容导出（engine createRunCtx 现有调用点）：仅设定「无活跃 scope 时」的默认上限。
let defaultPoolSize = 1;
const activeRunLimits = new Set(); // 活跃 run 声明的池上限集合
const idleBrowsers = [];           // [{ browser, idleAt }] 空闲可复用实例
let liveBrowsers = 0;              // 已创建且未判失联的实例数（含空闲）
let launchingBrowsers = 0;         // 在途 launch 数（同步预占上限名额，见 acquireBrowser 内修复注释）
const acquireWaiters = [];         // 上限占满时的排队等待者
const BROWSER_IDLE_CLOSE_MS = 30000; // 空闲回收阈值（playwright 管道句柄会挂住事件循环，必须收）
let browserReapTimer = null;

const clampPoolSize = (n) => Math.max(1, Math.min(Math.floor(Number(n) || 1), 8));

export function setBrowserPoolSize(n) {
  defaultPoolSize = clampPoolSize(n);
}
export function beginBrowserScope(n) {
  const v = clampPoolSize(n);
  activeRunLimits.add(v);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    activeRunLimits.delete(v);
  };
}
function currentPoolSize() {
  return activeRunLimits.size ? Math.max(...activeRunLimits) : defaultPoolSize;
}

// 空闲实例看门狗：超时未复用则关闭（unref 定时器，绝不阻塞进程退出）
function startBrowserReaper() {
  if (browserReapTimer) return;
  browserReapTimer = setInterval(() => {
    const now = Date.now();
    for (let i = idleBrowsers.length - 1; i >= 0; i--) {
      if (now - idleBrowsers[i].idleAt < BROWSER_IDLE_CLOSE_MS) continue;
      const { browser } = idleBrowsers.splice(i, 1)[0];
      liveBrowsers--;
      try { browser.close().catch(() => {}); } catch { /* 关闭失败不致命 */ }
    }
    if (!idleBrowsers.length) { clearInterval(browserReapTimer); browserReapTimer = null; }
  }, 5000);
  if (typeof browserReapTimer.unref === 'function') browserReapTimer.unref();
}

function recycleBrowser(browser) {
  if (browser.isConnected && !browser.isConnected()) liveBrowsers--; // 崩溃/失联实例直接回收
  else { idleBrowsers.push({ browser, idleAt: Date.now() }); startBrowserReaper(); }
  const w = acquireWaiters.shift();
  if (w) w();
}

// 唤醒全部排队等待者：唤醒后各自重查 idle/容量，无名额者重新入队（多唤无副作用）。
// 与 recycleBrowser 的逐个唤醒不同——launch 失败释放的是「预占名额」而非可用实例，且 playwright 缺失时
// 全部队列者应尽快级联拿到 null 回落静态抓取，故失败路径用全量唤醒防漏唤。
function wakeAcquireWaiters() {
  while (acquireWaiters.length) acquireWaiters.shift()();
}

// 取一个共享 Chromium：空闲复用 → 上限内新建 → 排队等待；用毕必须 release()（复用而非关闭）
// 返回 null = playwright-core 未安装「或」浏览器启动失败（F-24：Chromium 二进制缺失/崩溃不再向上抛错，
// 调用方统一按「缺能力」回落静态抓取）
export async function acquireBrowser() {
  for (;;) {
    while (idleBrowsers.length) {
      const { browser } = idleBrowsers.shift();
      if (browser.isConnected && !browser.isConnected()) { liveBrowsers--; continue; }
      return { browser, release: () => recycleBrowser(browser) };
    }
    if (liveBrowsers + launchingBrowsers < currentPoolSize()) {
      // 修复（2026-10-31）：并发启动突破池上限——原实现「检查 liveBrowsers<上限」与「liveBrowsers++」之间
      // 跨 getPlaywright/launch 两个 await，并发调用各自通过检查可同时 launch（poolSize=1 实测放出 4 个
      // Chromium，超额持续整个 run、直到空闲 30s 后才被 reaper 收殓）。改为进入创建段先同步预占名额
      //（launchingBrowsers 计入占用），await 归来再转正/释放——检查与占用之间不再有 await，并发无法挤过。
      launchingBrowsers++;
      try {
        const pw = await getPlaywright();
        if (!pw) { wakeAcquireWaiters(); return null; }
        // CHROMIUM_PATH：Docker 等环境下显式指定 Chromium 可执行文件（如 /usr/bin/chromium）；缺省走 playwright 注册表
        let browser;
        try {
          browser = await pw.chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined });
        } catch (e) {
          log.warn(`Chromium 启动失败（回落静态抓取）：${e.message}`); // F-24：launch 失败返回 null 而非抛错
          wakeAcquireWaiters(); // 名额随失败释放：唤醒排队者重查容量，否则释放无人知晓、排队者饿死
          return null;
        }
        liveBrowsers++; // 名额转正（finally 的 launchingBrowsers-- 与之抵消，总占用不变，无需唤醒）
        return { browser, release: () => recycleBrowser(browser) };
      } finally {
        launchingBrowsers--;
      }
    }
    await new Promise(res => acquireWaiters.push(res));
  }
}

// 把 Cookie 请求头字符串解析为 Playwright cookie 数组
function parseCookieHeader(cookieStr, domain) {
  if (!cookieStr) return [];
  return cookieStr.split(';').map(s => s.trim()).filter(Boolean).map(part => {
    const i = part.indexOf('=');
    if (i < 0) return null;
    return { name: part.slice(0, i).trim(), value: part.slice(i + 1).trim(), domain, path: '/' };
  }).filter(Boolean);
}

// cookie 挂域推导：多标签域名挂 '.host'（子域共享，原行为）；IP/单标签主机挂裸 host
//（RFC6265 IP 不可作 domain cookie，'.127.0.0.1' 会被 Chromium 拒收导致整个注入失败）；非法字符返回 undefined
function cookieDomainFor(host) {
  const h = String(host || '').toLowerCase().trim().replace(/^www\./, '');
  if (!h || !/^[a-z0-9.-]+$/.test(h)) return undefined;
  return (/^[0-9.]+$/.test(h) || !h.includes('.')) ? h : '.' + h;
}

// 可选浏览器渲染（playwright-core 未安装则返回 null）
let _pw = undefined;
// A-02 测试注入位（additive，仅单测使用；undefined=未启用，按常规动态 import playwright-core）：
// 单测以桩模块验证 fetchHtmlRendered 的 route 装配/unroute 调用序，无需真实 Chromium。
let _pwOverride = undefined;
export function setPlaywrightOverride(mod) { _pwOverride = mod === undefined ? null : mod; }
export function clearPlaywrightOverride() { _pwOverride = undefined; }
async function getPlaywright() {
  if (_pwOverride !== undefined) return _pwOverride;
  if (_pw !== undefined) return _pw;
  try { _pw = (await import('playwright-core')).default; log.ok('已加载 playwright-core（可渲染 SPA）'); }
  catch { _pw = null; log.warn('playwright-core 未安装，SPA 页面将无法抓取正文'); }
  return _pw;
}

// 用浏览器渲染 JS 重渲染页面，返回 {html, finalUrl, status, cookieHeader}；缺能力/渲染失败返回 null（F-24 契约）
// waitUntil 默认 domcontentloaded（networkidle 在持续轮询的站如飞书会一直等不到而超时）
// 附带 cookieHeader：浏览器会话 cookie，供后续下载同站图片（如飞书 drive-stream）时鉴权
// §10.5：浏览器经 acquireBrowser 池化复用；cookie 选用序（v3 账号矩阵）：显式 cookies 参数优先 →
// 账号矩阵命中启用账号（用其 cookies 并记轮换）→ settings.feishuCookies 全局回落（仅飞书域）。
// store 不可用/异常一律静默回落，不得破坏渲染主路径。
export async function fetchHtmlRendered(url, { waitUntil = 'domcontentloaded', waitMs = 2500, timeout, cookies } = {}) {
  url = stripUrlCredentials(url); // 剥凭据后再过闸/导航：Chromium 会把 URL 里的 userinfo 当 Basic Auth 发出
  await assertPublicUrl(url); // F-02：渲染路径同样过闸（违规抛 UrlPolicyError，不回落静态——闸门不可被渲染路径绕过）
  // robots 门（page.goto 前评估，浏览器渲染路径与静态路径同闸位语义）：enforce 命中即抛 RobotsBlockedError
  //（在浏览器启动/池占用之前拦截；log 模式仅记事件不改变行为）
  await robotsEnforceGuard(url, 'render');
  const pw = await getPlaywright();
  if (!pw) return null;
  const handle = await acquireBrowser();
  if (!handle) return null;
  const { browser, release } = handle;
  let context = null;
  let page = null;        // 提到外层：finally 里要 unroute，try 块内 const 声明在 finally 不可见
  let routeGuardBound = false;
  try {
    context = await browser.newContext();
    // 注入登录态 cookie（文档正文需登录才能查看文字+图片）；选用序见上注释
    try {
      // explicit 语义：显式传 cookies（含空串 '' = 明确「不带 cookie」）时，其后两级回落一律不触发。
      // 此前把 '' 与 undefined/null 混同，导致调用方「显式要求无 cookie」时仍被账号矩阵/全局飞书 cookie
      // 注入登录态（意图无法表达，鉴权上下文错乱）。
      const explicit = cookies !== undefined && cookies !== null;
      let header = explicit ? cookies : '';
      let domain;
      if (explicit) { try { domain = cookieDomainFor(new URL(url).hostname); } catch { domain = undefined; } }
      if (!header) {
        // 账号矩阵优先：命中站点的启用账号（注入回调缺席时动态触库；异常/无匹配 → 静默走下一级回落）
        const acc = await resolveAccountCookie(new URL(url).hostname, { touch: true });
        if (acc && acc.cookies) {
          header = acc.cookies;
          domain = cookieDomainFor(acc.site); // cookie 挂账号站点后缀域
        }
      }
      if (!header && settings.feishuCookies && isFeishuHost(url)) {
        header = settings.feishuCookies;
        domain = /(^|\.)larksuite\.com$/i.test(new URL(url).hostname) ? '.larksuite.com' : '.feishu.cn';
      }
      if (header) await context.addCookies(parseCookieHeader(header, domain));
    } catch (e) { log.dim(`cookie 注入失败: ${e.message}`); }
    // A-02 修复：此处原为 `const page = await context.newPage()`，遮蔽 572 行专为 finally 声明的外层
    // `let page` —— finally 的 `page.unroute('**/*')` 恒对 null 调用，TypeError 被空 catch 吞掉，
    // SSRF route 拦截器随 page 泄漏。改为对外层变量赋值，使 finally unroute 真正作用于本页。
    page = await context.newPage();
    // P1 修复（2026-10-15 收口三轮）：page.goto 与页面子资源（脚本/样式/XHR/图片）由浏览器自行
    // 跟随重定向，首跳过闸后重定向目标不过闸——公网 URL 的服务器 302 到 169.254.169.254/10.x/::1
    // 即可让 Chromium 替我们探内网。用 page.route 在请求发出前逐条复检 assertPublicUrl，把闸位
    // 延伸到浏览器路径（与 timedFetch 的逐跳复检同语义）。
    try {
      await page.route('**/*', async (route) => {
        try { await assertPublicUrl(route.request().url()); } catch { await route.abort('blockedbyclient'); return; }
        await route.continue();
      });
      routeGuardBound = true;
    } catch (e) { log.dim(`浏览器请求闸装配失败（继续渲染，闸位仅覆盖首跳）：${e.message}`); }
    const resp = await page.goto(url, { waitUntil, timeout: timeout || Math.max(settings.requestTimeout, 30000) });
    // 等正文容器出现或固定等待，兼顾渲染时间与不卡死
    try { await page.waitForSelector('article, main, .doc-content, .docx-reader, [role="main"]', { timeout: 8000 }).catch(() => {}); } catch {}
    if (waitMs > 0) await page.waitForTimeout(waitMs);
    // 收集会话 cookie，拼成 Cookie 请求头（供图片下载复用鉴权）
    let cookieHeader = '';
    try {
      const cs = await context.cookies();
      cookieHeader = cs.map(c => `${c.name}=${c.value}`).join('; ');
    } catch {}
    // 修复（2026-10-31）：status 此前硬编码 200，page.goto 的真实 Response 被丢弃——渲染目标的 403/404
    // 错误页被当正常章节落盘，siteCrawl 的 http403/http404 计数与 llmAgent「403→开浏览器」自愈信号整体失真
    // （pipeline.get 按 p.status>=400 判 HttpError，渲染成功路径此前永不触发）。改取 goto 主帧最终响应
    // 状态（多级重定向取末跳）；非 HTTP 导航等状态不可得时回落 0（下游 >=400 判定视为未失败，口径同
    // probeUrl 的不可达），不因取不到状态而误杀正常渲染结果。
    let status = 0;
    try { status = resp ? resp.status() : 0; } catch { status = 0; }
    return { html: await page.content(), finalUrl: page.url(), status, cookieHeader };
  } catch (e) {
    log.warn(`浏览器渲染失败（回落静态抓取）：${e.message}`); // F-24：newContext/newPage/goto 异常统一 null，保持「缺能力返回 null」
    return null;
  } finally {
    // 泄漏修复：newContext/newPage 抛错也必须 release，否则池被占死后永久排队
    // A-02：page 已指向真实页面（遮蔽修复），unroute 真正生效；失败不再静默——log.dim 留痕
    if (routeGuardBound) {
      try { await page.unroute('**/*'); } catch (e) { log.dim(`浏览器请求闸卸载失败：${e?.message || e}`); }
    }
    try { if (context) await context.close(); } catch { /* 关闭失败不致命 */ }
    await release(); // 归还池复用（不再 browser.close()）
  }
}

// SPA 判定：html 短、或不含正文标记、或含 #app/#root mount 点且无内联文本
// 「短」必须与「无正文标记」同时成立才算 SPA：短但带 article/main/p/hN 的页面通常是内容已完整的小文档，
// 原来只按长度判定会让这类页白白走一遍浏览器渲染（~2.5s+ 等待 + 一次 Chromium 启动）。
const SPA_CONTENT_MARK_RE = /<(?:article|main|p|h[1-6])\b/i;
export function looksSpa(html) {
  const h = html || '';
  return (h.length < 5000) && !SPA_CONTENT_MARK_RE.test(h)
    || (!SPA_CONTENT_MARK_RE.test(h) && /<div id="(?:app|root)"/i.test(h));
}

// 智能抓取：先静态 fetch，若返回疑似 SPA（html 短或无正文信号）则用浏览器渲染重试
export async function fetchHtmlSmart(url, opts = {}) {
  url = stripUrlCredentials(url); // 入口剥凭据：三个分支（渲染/带 cookie 静态/纯静态）最终都经 timedFetch/fetchHtmlRendered，此处保持日志与预检口径一致
  await assertPublicUrl(url); // F-02：智能抓取入口过闸
  // 需登录态的站直接走渲染，跳过静态抓取（未登录静态抓取会陷入登录 302 循环——每跳秒级、直至超时中止）：
  // 全局飞书 cookie（旧行为）或账号矩阵命中该站点（v3；注入回调/动态触库，异常静默视为未命中）。
  // 显式 cookies（含 '' = 明确不带 cookie）时不探测账号矩阵——与 fetchHtmlRendered 的 explicit 语义对齐：
  // 调用方已表达鉴权意图时，本层不再自作主张补 cookie。
  const explicitCookies = !!(opts && opts.cookies !== undefined && opts.cookies !== null);
  // A-26③：同一 URL 的 hostname 与账号矩阵在本函数内只解析一次（原实现探测 touch:false → 渲染内再查
  // touch:true → 渲染失败静态重试又查 touch:true，三连触库）；解析结果显式传递给渲染与静态重试分支
  //（cookies 扩展位本就存在），矩阵未命中时向下传显式空串 = 明确不带 cookie，下游不再自作主张补查。
  let host = '';
  try { host = new URL(url).hostname; } catch { /* 上游 assertPublicUrl 已校验合法 URL */ }
  let resolvedHeader = null; // null=未解析（explicitCookies 路径）；''=解析完成且无命中；非空=命中的 cookie
  if (!explicitCookies) {
    let header = '';
    try {
      const a = host ? await resolveAccountCookie(host, { touch: true }) : null; // 命中即记账（与渲染内原 touch:true 口径一致）
      if (a && a.cookies) header = a.cookies;
    } catch { /* 查询失败视为未命中 */ }
    if (!header && settings.feishuCookies && isFeishuHost(url)) header = settings.feishuCookies;
    resolvedHeader = header;
  }
  const header = explicitCookies ? opts.cookies : resolvedHeader;
  // 渲染优先的触发条件与旧实现逐字等价：账号矩阵命中（或飞书域回落）。explicitCookies 时沿用旧口径
  // ——显式 cookie 本身不触发渲染优先，仅飞书域照旧（渲染内 explicit 空串 = 明确不带 cookie）。
  const wantsAuthRender = explicitCookies
    ? Boolean(settings.feishuCookies && isFeishuHost(url))
    : Boolean(header);
  if (wantsAuthRender) {
    const rendered = await fetchHtmlRendered(url, { ...opts, cookies: header });
    if (rendered) return rendered; // playwright 缺失/渲染失败 → 回落静态（保持既有降级语义）
    // P2 修复（2026-10-15 收口三轮）：账号矩阵命中但 playwright 缺失/渲染失败时，原实现直接走
    // fetchHtml(url)——该函数无 cookie 扩展位，需登录站只拿到登录页/空正文，且失败无声。
    // 改为带 Cookie 头走 timedFetch 重试一次（与 pipeline.mjs:141-147 的静态注 cookie 分支同构），
    // 让「缺浏览器能力」不再等于「丢登录态」。A-26③：header 复用首查结果，不再二次触库。
    if (header) {
      log.dim(`  账号命中但渲染不可用，带 Cookie 静态重试 ${url}`);
      try {
        const r = await timedFetch(url, { method: 'GET', accept: 'text/html', headers: { Cookie: header } });
        if (r.status < 400) {
          const { html, encoding, truncated } = await decodeHtmlResponse(r);
          const p2 = {
            html, finalUrl: r.url || url, status: r.status,
            contentType: r.headers.get('content-type') || '', encoding, truncated,
            challenged: looksChallenge(html),
            headers: { get: (name) => { try { return r.headers.get(name); } catch { return null; } } },
          };
          if (!looksSpa(p2.html)) return p2;
        }
      } catch (e) { log.dim(`  带 Cookie 静态重试失败（回落无 cookie 静态）：${e.message}`); }
    }
  }
  const page = await fetchHtml(url);
  const html = page.html || '';
  if (!looksSpa(html)) return page;
  log.dim(`  静态抓取疑似 SPA（${html.length}B），浏览器渲染重试 ${url}`);
  // A-26③：已解析过的鉴权结论显式下传（null=未解析时保持 undefined 让渲染层自行选用；''=明确不带）
  const spaCookie = explicitCookies ? opts.cookies : (resolvedHeader === null ? undefined : resolvedHeader);
  const rendered = await fetchHtmlRendered(url, { ...opts, ...(spaCookie === undefined ? {} : { cookies: spaCookie }) });
  return rendered || page;
}
