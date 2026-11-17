// 飞书登录 → 账号矩阵 upsert（F-13 拆分；arch-spec §3.1 feishuService 段）
// /api/accounts/feishu-login 与旧 /api/auth/feishu-login 共用。
import * as store from '../db/store.mjs';
import { getConfigRaw } from '../config/configStore.mjs';
import { reload, settings } from '../config/config.mjs';
import { log } from '../core/log.mjs';

// loginFeishu()（src/server/feishuAuth.mjs，只读复用）成功后已把 cookie 写入 config.feishuCookies 并 reload；
// 此处把该 cookie 串 upsert 为账号：已有 feishu.cn 账号 → 更新最新一个（cookies + 置启用，fresh 登录即 intent-to-use）；
// 无 → 新建（name 含时间戳）。矩阵写入失败不推翻登录成功（cookie 已在 config），account=null 由调用方如实返回。
// finding #52：进程内登录互斥。原实现无并发保护——两次 /api/accounts/feishu-login 会各拉起一个浏览器
//（弹两个扫码窗、两份 cookie 互相覆盖、账号矩阵被并发 upsert 写乱）。改为模块级 in-flight promise：
// 并发调用共享同一次登录尝试，后到者直接复用其结果（登录是重操作，复用语义正确）。
let inflightLogin = null;
export async function feishuLoginAndUpsertAccount() {
  if (inflightLogin) return inflightLogin;
  inflightLogin = (async () => {
    try {
      return await feishuLoginAndUpsertAccountUnsafe();
    } finally {
      inflightLogin = null; // 失败也清除，允许下次重试
    }
  })();
  return inflightLogin;
}

async function feishuLoginAndUpsertAccountUnsafe() {
  const { loginFeishu } = await import('./feishuAuth.mjs');
  const r = await loginFeishu(); // 失败抛错（未装 playwright / 未完成扫码 / 超时）→ 路由层转 { ok:false, error }
  let cookieCount = Number(r?.cookieCount) || 0;
  let cookies = '';
  try { cookies = String(settings.feishuCookies || getConfigRaw().feishuCookies || ''); } catch { cookies = ''; }
  if (!cookieCount && cookies) cookieCount = cookies.split(';').filter(s => s.trim()).length; // 兜底按 cookie 对计数
  const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
  let account = null;
  try {
    const feishu = store.listAccounts().filter(a => /(^|\.)feishu\.cn$/i.test(a.site));
    // finding #51：显式按 createdAt 倒序取最新，不再依赖「listAccounts 恰好按 createdAt 倒序」这一
    // 未在 store 契约中钉死的排序假设（排序一旦变化，upsert 会命中最旧账号，把新 cookie 写进废弃行）。
    const latest = feishu.slice().sort((a, b) => {
      const ta = Number(a.createdAt ?? a.created_at ?? 0) || 0;
      const tb = Number(b.createdAt ?? b.created_at ?? 0) || 0;
      return tb - ta || String(b.id ?? '').localeCompare(String(a.id ?? ''));
    })[0];
    account = latest
      ? store.updateAccount(latest.id, { cookies, enabled: true })
      : store.createAccount({ name: `飞书账号 ${ts}`, site: 'feishu.cn', cookies });
  } catch (e) {
    log.warn(`飞书账号矩阵 upsert 失败（cookie 已存 config.feishuCookies）：${e.message}`);
  }
  return { cookieCount, account };
}
