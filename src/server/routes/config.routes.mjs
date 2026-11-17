// /api/config GET/POST（F-13 拆分；F-48/F-60/F-61 落点；arch-spec §3.1 config.routes 段）
// 响应形状冻结（config 域 T1-01..T1-19）：GET → 脱敏后全量 config；POST 失败 → 400 {ok:false,errors:[...]}；
// POST 成功 → 200 {ok:true, config}（adminPasswordHash 由 configStore.getConfig 统一以 MASK 掩码，F-48 单一占位符）。
import * as store from '../../db/store.mjs';
import { getConfig, setConfig } from '../../config/configStore.mjs';
import { reload } from '../../config/config.mjs';
import { log } from '../../core/log.mjs';
import { readBody, send } from '../httpKit.mjs';
import { revokeSessionsExcept, clearLoginFails } from '../auth.mjs';

export function register(add) {
  // 全局配置（configStore.getConfig 兜底脱敏：mask 字段与 adminPasswordHash 统一 MASK 占位符）
  add('GET', '/api/config', async ctx => {
    send(ctx.res, 200, getConfig());
  });

  add('POST', '/api/config', async ctx => {
    const input = await readBody(ctx.req);
    // finding #22：管理员密码最短 8 位。
    // 原口径 4 位（configStore.setConfig 内 `pwd.length < 4`），对一个可被同网段访问的后台而言过弱：
    // 4 位纯数字口令在在线爆破下秒破，而登录限流是「指数退避」而非硬锁。
    // v0.1.0 已全链对齐 8 位：configStore.setConfig 同步收紧，C-16/C-18 用例断言已更新为 8 位口径。
    // 此处路由层先行收紧（早于 setConfig，密码不被写入），文案与真实口径一致。
    if (input.adminPassword !== undefined) {
      const pwd = String(input.adminPassword ?? '');
      if (pwd.length < 8) { send(ctx.res, 400, { ok: false, errors: ['管理员密码至少 8 位'] }); return; }
    }
    // setConfig 返回 Promise（P2 修复 2026-10-15：内部改为「落盘成功后才提交缓存」+ 模块级串行链），
    // 故此处必须 await——原来同步读 r.ok 会拿到 undefined，把失败当成功、成功当失败。
    const r = await setConfig(input); // 白名单/类型/掩码占位符/空串加固（F-10）/outputDir 工作区约束（F-60）均在 L1 内聚
    if (!r.ok) { send(ctx.res, 400, { ok: false, errors: r.errors }); return; } // 形状冻结（T1-09..T1-12/T1-16）
    reload(); // 刷新运行时配置（setConfig 内部已广播过一次，此处显式再刷保持路由层语义自明）
    // F-61：adminPassword 修改成功 → 吊销既有会话（保留当前请求会话）
    // P1 失败开放收敛（finding #20）：吊销失败时不能仍回 {ok:true}——那意味着「密码已改 + 被盗会话仍有效」。
    // 现口径：吊销结果写进响应 errors，管理员可即时重登/重启处置；真实细节只进服务端日志。
    const errors = [];
    if (input.adminPassword !== undefined) {
      const rv = revokeSessionsExcept(ctx.token);
      if (rv.ok) {
        if (rv.revoked > 0) log.info(`管理员密码已修改，吊销既有会话 ${rv.revoked} 个（当前会话保留）`);
      } else {
        log.err(`管理员密码已修改，但会话吊销失败：${rv.error || '未知原因'}（既有会话可能仍然有效）`);
        errors.push(rv.error || '会话吊销失败，既有会话可能仍然有效，请重新登录或重启服务');
      }
      // 改密成功即清除本 IP 的登录失败退避：请求方持有有效会话（已过鉴权），一次成功的密码变更
      // 本身就是强身份证明。否则「改密后用新密码立即登录」会被自己此前失败的旧密码尝试挡住
      // （旧密码拒登计入爆破退避 → 指数退避 2s 起，紧接着的新密码登录被 429）。
      // 不影响爆破防护：未认证客户端的失败仍照常累计退避。
      clearLoginFails(ctx.ip);
    }
    if (errors.length > 0) { send(ctx.res, 500, { ok: false, errors }); return; }
    send(ctx.res, 200, { ok: true, config: getConfig() });
  });
}
