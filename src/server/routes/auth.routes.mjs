// /api/login、/api/logout（F-13 拆分；arch-spec §3.1 auth.routes 段）
// 登录响应形状冻结（e2e-harness login、smoke ①、config 域 T1-16/T1-18 依赖 {ok,token,expiresAt} / {ok:false,error}）：
// 校验类拒绝在本路由内显式 send 维持既有形状；未预期异常照常 throw 由 app.mjs 统一映射（F-48）。
import * as store from '../../db/store.mjs';
import { checkAdminPassword } from '../../config/configStore.mjs';
import { readBody, send } from '../httpKit.mjs';
import {
  ACCOUNT_DELAY_CAP_MS, accountLoginRetryAfterMs, clearAccountLoginFails, clearLoginFails,
  issueSession, isLoopbackIp, loginRetryAfterMs, recordAccountLoginFail, recordLoginFail,
} from '../auth.mjs';
import { log } from '../../core/log.mjs';

export function register(add) {
  // 登录（免鉴权；单管理员：仅校验 password，username 字段如出现直接忽略）
  add('POST', '/api/login', async ctx => {
    const body = await readBody(ctx.req); // 解析失败 → ValidationError → 400「请求体格式错误」（口径不变）
    // F-59：单 IP 指数退避保持「全拒 429」口径（只影响本 IP 的失败记录，正常管理员不受他人洪泛牵连）。
    // B-03/T23②：账号级硬阈值改「延迟惩罚」——锁定期内的尝试（非回环直连来源）插入恒定耗时后
    // 照常验密，不再对唯一管理员账号整体 429（消除「灌 100 次错误密码把管理员锁在门外」的可用性 DoS）；
    // 回环直连来源（本机/沙箱，与首登门同款可信面口径）不受罚。
    const retryAfter = loginRetryAfterMs(ctx.ip);
    if (retryAfter > 0) {
      // 429 显式 send 而非 throw：路由层响应形状冻结（login 一律 {ok:false,error}，见文件头），
      // 走 app.mjs catch-all 会退化为 {error} 丢 ok 字段；Retry-After 头同步给出秒数。
      ctx.res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfter / 1000))));
      send(ctx.res, 429, {
        ok: false,
        error: `登录失败次数过多，请 ${Math.max(1, Math.ceil(retryAfter / 1000))} 秒后再试`,
        retryAfterMs: retryAfter,
      });
      return;
    }
    const accountWait = Math.min(accountLoginRetryAfterMs(), ACCOUNT_DELAY_CAP_MS);
    if (accountWait > 0 && !isLoopbackIp(ctx.ip)) {
      // 恒定耗时退避（非指数放大）：拖慢爆破节奏，同时不把单请求挂满锁定窗口（防连接占用型 DoS）。
      await new Promise(r => setTimeout(r, accountWait));
    }
    if (!checkAdminPassword(body?.password)) {
      recordLoginFail(ctx.ip);
      recordAccountLoginFail(ctx.ip); // B-03：账号级全局累计（跨 IP 聚合，达阈值进入延迟惩罚）
      send(ctx.res, 401, { ok: false, error: '密码错误' });
      return;
    }
    clearLoginFails(ctx.ip);
    clearAccountLoginFails(); // T23②：成功登录清零账号级计数并解除锁定
    let token, expiresAt;
    try { ({ token, expiresAt } = issueSession()); }
    catch (e) {
      // P1：库错误原文（SqliteError/路径）不外显，细节只进服务端日志
      log.err(`会话写入失败：${e?.message || e}`);
      send(ctx.res, 500, { ok: false, error: '会话创建失败，请稍后重试' });
      return;
    }
    send(ctx.res, 200, { ok: true, token, expiresAt });
  }, { auth: 'public' });

  // 登出：删除会话行（重启可存活的会话即刻失效）
  add('POST', '/api/logout', async ctx => {
    try { store.deleteSession(ctx.token); } catch { /* 尽力而为 */ }
    send(ctx.res, 200, { ok: true });
  });
}
