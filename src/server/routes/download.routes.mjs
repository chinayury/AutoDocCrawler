// 任务打包下载直链（F-13 拆分；F-57/F-58 落点；arch-spec §3.1 download.routes 段）
// 直链路由位于全局鉴权之前自带鉴权（刻意设计，必须保留）：Bearer 或 ?token= 三轨命中即放行——
// sha256==download_token_hash ‖ ==download_token 明文 ‖ ==_task.json 明文（存量直链兼容轨，哈希迁移落地前不删除）。
// F-57：比较一律走 sha256 摘要 + timingSafeEqual（常数时间，规避长度差抛错与时序侧信道）；直链 token 加 24h 有效期。
// F-58：先验凭据再触磁盘/区分任务存在性——无任何凭据或凭据无效一律统一 401，杜绝「404=任务不存在 / 401=存在」探测面。
import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { basename } from 'node:path'; // 跨域授权最小修复：本文件 :65 basename(dir) 缺 import（服务层 F-13 路由拆分遗漏），经总控授权由数据层×前端域代补此一行
import * as store from '../../db/store.mjs';
import { log } from '../../core/log.mjs';
import { loadTaskMeta } from '../../core/manifest.mjs';
import * as tar from 'tar';
import { decodePath, SECURITY_HEADERS } from '../httpKit.mjs';
import { authCtx, enforceFirstLoginGate } from '../auth.mjs';
import { findTaskDir, fld } from '../views.mjs';
import { AuthError, NotFoundError } from '../errors.mjs';

const DIRECT_LINK_TTL_MS = 24 * 3600 * 1000; // F-57：直链 token 有效期（签发时刻取任务 createdAt；存量 _task.json 轨无时刻者不设限）
const sha256Buf = s => createHash('sha256').update(String(s)).digest();
const sha256hex = s => createHash('sha256').update(String(s)).digest('hex'); // B-08①：与 store.createTask 落库形态同口径
// 常数时间等值比较（F-57）：两侧各做一次 sha256 后比较定长摘要——输入长度差异不进入比较路径
function eqSafe(a, b) {
  if (a == null || b == null || b === '') return false;
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}
function linkExpired(issuedAt) {
  const t = Number(issuedAt);
  // finding #39：issuedAt 缺省/0/非数字一律视为「无签发时刻」→ 判过期。
  // 原 `t > 0 && …` 让 0/NaN/undefined 直接返回 false（永不过期）——一个没有 createdAt 的存量任务行
  // 会让直链无限期有效，F-57 的 24h TTL 被静默旁路。
  return !(t > 0) || (Date.now() - t) > DIRECT_LINK_TTL_MS;
}

// finding #37：Content-Disposition 文件名编码。原 `filename="${encodeURIComponent(fileName)}"` 是双重错误：
//   ① encodeURIComponent 把中文变成 %E4%B8%AD…，但未按 RFC 5987 提供 filename*=UTF-8''，浏览器收到
//      % 序列不会二次解码（quote 化只去引号/反斜杠），下载名就是一串百分号；
//   ② 中文目录名会让旧式 IE/Safari 解析出畸形头。
// 现口径：filename 用纯 ASCII 兜底名（保证任何客户端都能存盘），真实名走 filename*=UTF-8''<pct-encoded>。
function contentDisposition(fileName) {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download.tar.gz';
  const starred = encodeURIComponent(fileName).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${starred}`;
}

export function register(add) {
  add('GET', /^\/api\/tasks\/([^/]+)\/download$/, async ctx => {
    const { req, res, url, params } = ctx;
    const auth = await authCtx(req);
    const queryToken = url.searchParams.get('token');
    if (!auth && !queryToken) throw new AuthError('未授权'); // F-58：无凭据 → 统一 401（不触磁盘、不区分任务是否存在）

    const id = decodePath(params[0]); // D-12：解码失败按未授权/不存在处理（杜绝 URIError → 500）
    if (!id) { if (auth) throw new NotFoundError('任务不存在'); throw new AuthError('未授权'); }

    let task = null;
    try { task = store.getTask(id); } catch { task = null; }
    let dir = task ? (fld(task, 'outputDir', 'output_dir') || null) : null;

    // 直链 token 三轨校验（均在 TTL 约束下）：DB 哈希轨 / DB 明文轨 / _task.json 明文轨（存量兼容）
    // B-08①（audit 域3#4）：哈希轨修复——存储侧落的是 sha256hex(token)（store.createTask :185），
    // 原实现 eqSafe(queryToken, hash) 对「明文 vs 已哈希值」两侧各再哈希一次，sha256(token) 永远不等于
    // sha256(sha256hex(token))，哈希轨从未命中过（合法 token 只能走明文轨）。现先把 queryToken 摘要为
    // sha256hex 再进 eqSafe（eqSafe 内部仍走常数时间比较，无时序回退）。
    let authed = false;
    if (queryToken) {
      const issuedAt = task ? fld(task, 'createdAt', 'created_at') : null;
      if (!linkExpired(issuedAt)) {
        const hash = task ? fld(task, 'downloadTokenHash', 'download_token_hash') : null;
        const plain = task ? fld(task, 'downloadToken', 'download_token') : null;
        const queryTokenHex = sha256hex(queryToken);
        if ((hash && eqSafe(queryTokenHex, hash)) || (plain && eqSafe(queryToken, plain))) authed = true;
        if (!authed) { // 第三轨：_task.json 明文（存量任务兜底；签发时刻以任务 createdAt 为准，缺任务行时退 startedAt）
          if (!dir) dir = await findTaskDir(id);
          if (dir) {
            const meta = await loadTaskMeta(dir);
            const metaIssued = issuedAt ?? meta?.startedAt ?? null;
            if (!linkExpired(metaIssued) && meta?.downloadToken && eqSafe(queryToken, meta.downloadToken)) authed = true;
          }
        }
      }
    }
    if (!authed && auth) authed = true; // 登录即可下载（单管理员无数据范围概念；会话另受 24h 会话期约束）
    // B-18：首登门下沉到本路由自身鉴权之后——匿名/无效凭据仍走下方统一 401/404（T6-13 冻结口径，
    // 不向未认证者透露「默认密码未改」）；仅对已通过三轨/Bearer 鉴权的请求执行门检查
    // （默认密码 + 非回环来源 → 403 引导改密，保持「默认密码期直链不可用」约束不回退）。
    // 门路径传本请求 pathname：download 路径永不落入 GATE_EXEMPT 豁免集，门恒生效。
    enforceFirstLoginGate(ctx.ip, ctx.url?.pathname || '');
    // finding #38：401/404 分流口径。原实现在「无任务行」时统一 401，两个问题：
    //   ① 任务被维护清除后，持有合法 Bearer 的管理员点下载得到 401「未授权」——误导（明明已登录）；
    //   ② F-58 想要「不区分任务存在性」，但 T6-13 冻结的恰恰是「不存在任务 → 404 {error:任务不存在}」。
    // 冻结用例口径（run.mjs:384-433）：凭据无效/缺失且任务存在 → 401；任务不存在 → 404。
    // 实现：已认证（有效 Bearer）而任务缺失 → 404（登录者理应知道任务在不在）；
    //       未认证且任务缺失 → 401（不向匿名者确认任务是否存在，保留探测面收敛）。
    if (!authed) {
      if (auth && !task) throw new NotFoundError('任务不存在');
      throw new AuthError('未授权'); // F-57/F-58：token 错/过期/任务不存在（匿名）→ 统一 401，不区分
    }

    if (!dir) dir = await findTaskDir(id);
    if (!dir) throw new NotFoundError('任务不存在');
    const folderName = basename(dir);
    const fileName = `${folderName}.tar.gz`;
    res.writeHead(200, {
      // B-08②：直链响应并入全局安全响应头（原仅手写 nosniff 一项）。SECURITY_HEADERS 在前、
      // 本路由必需项在后覆盖：Content-Type/Content-Disposition 维持 tar.gz 下载形态不受 CSP 等影响。
      ...SECURITY_HEADERS,
      'Content-Type': 'application/gzip',
      'Content-Disposition': contentDisposition(fileName),
    });
    const stream = Readable.fromWeb(tar.c({ gzip: true, cwd: dir, onwarn: () => {} }, ['.']));
    stream.pipe(res);
    stream.on('error', e => {
      log.err(`打包失败：${e.message}`);
      try { res.end(); } catch { /* 连接已断 */ }
    });
    // E7（质量审计）：客户端中途断开时销毁打包流——原来只有 stream 'error' 监听，
    // 大产物包下载到一半断开后 tar 仍会把整个目录遍历压缩完（CPU/IO 白烧）。
    res.on('close', () => { try { stream.destroy(); } catch { /* 已自然结束 */ } });
  }, { auth: 'download' });
}
