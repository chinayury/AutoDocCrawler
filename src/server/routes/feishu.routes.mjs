// /api/auth/feishu-*（F-13 拆分；arch-spec §3.1 feishu.routes 段）
// 旧前端兼容路由保留：响应形状 {ok, cookieCount} / {loggedIn, reason} 不变（legacy-compat 冻结依赖）；
// 内部升级为「登录 + upsert 账号矩阵」，account/source 为 additive。登录态检测统一走 feishuAuth.checkFeishuLogin
// 的可选 cookies 入参（F-46：删除 adminServer 侧逐行镜像副本）。
// T22②（security/medium）：feishu-login 响应与 accounts.routes 同口径脱敏（复用 maskCookies）——
// 此前 account 行原样回传，刚写入的飞书登录态 cookies 明文经 HTTP 出 API（B-05「凭据不出 API」被绕过）。
import * as store from '../../db/store.mjs';
import { log } from '../../core/log.mjs';
import { send } from '../httpKit.mjs';
import { checkFeishuLogin } from '../feishuAuth.mjs';
import { feishuLoginAndUpsertAccount } from '../feishuService.mjs';
import { maskCookies } from './accounts.routes.mjs';

export function register(add) {
  // 飞书登录态：弹出浏览器让用户手动登录，登录后自动保存 cookie
  add('POST', '/api/auth/feishu-login', async ctx => {
    try {
      const r = await feishuLoginAndUpsertAccount();
      send(ctx.res, 200, { ok: true, cookieCount: r.cookieCount, account: r.account ? maskCookies(r.account) : null });
    } catch (e) {
      // finding #4：失败原因（playwright 缺失、CDP 启动错误、导航超时、本地可执行文件绝对路径）
      // 一律不回传客户端，只进服务端日志；响应保持 {ok:false,error} 静态文案（legacy-compat 形状冻结）。
      log.err(`飞书登录失败：${e?.message || e}`);
      send(ctx.res, 500, { ok: false, error: '飞书登录失败，请检查服务端浏览器环境后重试' });
    } // 操作失败（未装 playwright/未完成扫码/超时）：形状冻结
  });

  // 飞书登录态检测：优先用账号矩阵中最新的启用飞书账号 cookie，无则回落全局配置
  add('GET', '/api/auth/feishu-status', async ctx => {
    try {
      let acc = null;
      try { acc = store.listAccounts().find(a => a.enabled && a.cookies && /(^|\.)(feishu\.cn|larksuite\.com)$/i.test(a.site)) || null; } catch { acc = null; }
      const r = acc ? await checkFeishuLogin({ cookies: acc.cookies }) : await checkFeishuLogin();
      send(ctx.res, 200, { ...r, source: acc ? `账号矩阵:${acc.name}` : '全局配置' });
    } catch (e) {
      // finding #4：同上——检测失败的底层原因（网络栈文本/本地路径）不回传，仅记服务端日志
      log.err(`飞书登录态检测失败：${e?.message || e}`);
      send(ctx.res, 500, { error: '飞书登录态检测失败，请稍后重试' });
    } // 形状冻结（旧前端兼容）
  });
}
