// /api/accounts CRUD（F-13 拆分；F-01 脱敏落点；arch-spec §3.1 accounts.routes 段）
// 契约冻结（admin.html 账号页对接）：GET 按 createdAt 倒序；POST name/site 必填非空、cookies 可空串；
// PATCH 部分更新（name/site 拒绝清空）；DELETE 幂等 {ok:true}。
// F-01 P0：GET 响应 cookies 脱敏（字段形状不变、值换 MASK）——凭据保险库不再经 HTTP 明文回读；
// PATCH 对 cookies === MASK 视同未提供（占位符跳过语义，防止「脱敏回显 → 原样保存」把真实 cookie 覆盖成掩码）。
import * as store from '../../db/store.mjs';
import { MASK } from '../../config/configStore.mjs';
import { log } from '../../core/log.mjs';
import { readBody, send } from '../httpKit.mjs';
import { ValidationError, NotFoundError } from '../errors.mjs';

// ===== 账号矩阵入参清洗（域内清洗，原 adminServer 段落迁移）=====
const normAccountText = v => String(v ?? '').trim();
// site 归一为「域名后缀」形态（如 feishu.cn）：剥协议（粘贴完整 URL 取 hostname）/端口/路径/首尾点，小写
function normSiteSuffix(v) {
  let s = normAccountText(v).toLowerCase();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) { try { s = new URL(s).hostname; } catch { /* 非法 URL → 继续按文本清洗 */ } }
  s = s.split('/')[0].split(':')[0].trim(); // 剥路径与端口
  s = s.replace(/^\.+/, '').replace(/\.$/, '');
  return s;
}

function assertSite(site) {
  if (!site) throw new ValidationError('site 不能为空（域名后缀形态，如 feishu.cn）');
  if (!/^[a-z0-9.-]+$/.test(site)) throw new ValidationError('site 需为域名后缀形态（如 feishu.cn）');
  // finding #6：错误文案不再回显 site 原值。site 是攻击者可控的反射内容（含换行/控制字符/注入片段），
  // 回显即 reflected-content 注入面；真实值只进服务端日志供排查。
}

// B-05（audit 域3#5）：写接口响应脱敏。GET 列表自 F-01 起已按 MASK 回显 cookies，但 POST/PATCH
// 把 store 行原样回传——cookies 明文经 HTTP 出 API（动态实测回读原文）。请求体仍收明文（写入语义不变），
// 仅响应面与 GET 对齐：cookies 以 MASK 替换后返回（admin.html 依赖该形状展示「已保存」态）。
// T22②：导出共用——feishu.routes 的 legacy /api/auth/feishu-login 响应同口径脱敏（B-05「凭据不出 API」）。
export const maskCookies = account => ({ ...account, cookies: account.cookies ? MASK : account.cookies });
// B-15：分页单页上限（与 tasks 列表同量级；账号矩阵规模远小于任务）
const ACCOUNTS_PAGE_MAX = 200;

export function register(add) {
  add('GET', '/api/accounts', async ctx => {
    let accounts = [];
    let total = 0;
    // finding #3：DB 读失败不再把 SqliteError.message 回给客户端（含 SQL 文本/绝对路径/栈片段）。
    // 统一静态文案，真实细节只进服务端日志；形状保持 {ok:false,error}（旧前端兼容）。
    // B-15（borrow:F3）+ 集成收尾（数据层下推）：A-30 落地后 limit/offset 直接下推
    // store.listAccountsPage（SQL LIMIT/OFFSET + COUNT），删除路由层全量拉取再内存切片的过渡实现。
    // 不带分页参数的调用保持旧行为（全量数组，total=全量计数）；响应恒增 total（前端翻页依赖）。
    try {
      const url = new URL(ctx.req.url, 'http://x');
      const hasPage = url.searchParams.has('limit') || url.searchParams.has('offset');
      if (hasPage) {
        const rawLimit = Number(url.searchParams.get('limit'));
        const rawOffset = Number(url.searchParams.get('offset'));
        const limit = (Number.isInteger(rawLimit) && rawLimit >= 1) ? Math.min(rawLimit, ACCOUNTS_PAGE_MAX) : ACCOUNTS_PAGE_MAX;
        const offset = (Number.isInteger(rawOffset) && rawOffset >= 0) ? rawOffset : 0;
        const page = store.listAccountsPage({ limit, offset });
        accounts = page.accounts || []; total = page.total || 0;
      } else {
        accounts = store.listAccounts(); total = accounts.length;
      }
    } catch (e) {
      log.err(`账号列表读取失败：${e?.message || e}`);
      send(ctx.res, 500, { ok: false, error: '账号读取失败，请稍后重试' });
      return;
    }
    // F-01：cookies 明文不再出 API（单管理员接口此前自认不脱敏）；形状仅值脱敏，admin.html 渲染兼容
    send(ctx.res, 200, { ok: true, total, accounts: accounts.map(maskCookies) });
  });

  add('POST', '/api/accounts', async ctx => {
    const body = await readBody(ctx.req);
    const name = normAccountText(body?.name);
    const site = normSiteSuffix(body?.site);
    if (!name) throw new ValidationError('name 不能为空');
    assertSite(site);
    const account = store.createAccount({ name, site, cookies: String(body?.cookies ?? '') });
    send(ctx.res, 200, { ok: true, account: maskCookies(account) }); // B-05：cookies 明文不出 API（请求体收明文不变）
  });

  // 扫码登录飞书并把 cookie 串 upsert 进账号矩阵（字面量路由天然先于 :id 正则匹配，顺序脆弱性由 router 消灭）
  add('POST', '/api/accounts/feishu-login', async ctx => {
    try {
      const { feishuLoginAndUpsertAccount } = await import('../feishuService.mjs');
      const r = await feishuLoginAndUpsertAccount();
      // B-05：扫码登录回显与 POST/PATCH 同口径脱敏（同一泄漏面：账号行 cookies 明文不出 API）
      send(ctx.res, 200, { ok: true, cookieCount: r.cookieCount, account: r.account ? maskCookies(r.account) : r.account });
    } catch (e) {
      // finding #3：扫码登录失败原因（浏览器缺失/CDP 超时/导航错误）含本地路径与栈片段，不回传客户端
      log.err(`飞书扫码登录失败：${e?.message || e}`);
      send(ctx.res, 500, { ok: false, error: '飞书扫码登录失败，请检查服务端浏览器环境后重试' });
    } // 形状冻结（旧前端兼容：{ok:false,error}）
  });

  const idRoute = (ctx, fn) => {
    const id = ctx.params[0];
    if (!id) throw new NotFoundError('账号不存在');
    return fn(id);
  };

  add('PATCH', /^\/api\/accounts\/([^/]+)$/, async ctx => idRoute(ctx, async id => {
    const body = await readBody(ctx.req);
    const patch = {};
    if (body?.name !== undefined) {
      const name = normAccountText(body.name);
      if (!name) throw new ValidationError('name 不能为空');
      patch.name = name;
    }
    if (body?.site !== undefined) {
      const site = normSiteSuffix(body.site);
      assertSite(site);
      patch.site = site;
    }
    if (body?.cookies !== undefined && String(body.cookies ?? '') !== MASK) patch.cookies = String(body.cookies ?? ''); // 掩码占位符 = 未修改
    if (body?.enabled !== undefined && body?.enabled !== null) patch.enabled = body.enabled; // null 视同未提供
    let account;
    try { account = store.updateAccount(id, patch); } // 空 patch → 仅校验存在性（行不存在抛错）
    catch (e) {
      if (/^accounts 行不存在/.test(String(e.message))) throw new NotFoundError('账号不存在'); // 404 语义显式化（原 /行不存在/ 启发式）
      throw e;
    }
    send(ctx.res, 200, { ok: true, account: maskCookies(account) }); // B-05：与 GET 同口径脱敏
  }));

  add('DELETE', /^\/api\/accounts\/([^/]+)$/, async ctx => idRoute(ctx, async id => {
    const deleted = store.deleteAccount(id); // 幂等：不存在也 {ok:true}（deleted=0 additive）
    send(ctx.res, 200, { ok: true, deleted });
  }));
}
