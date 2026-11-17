// /api/publish 路由：任务产物发布到 WordPress（图床走 MinIO）
//   POST /api/tasks/:id/publish { merge:'chapter'|'single', includeIndex, status, dryRun, categoryMode, force, diffRemote }
//   POST /api/publish/test-wp   配置页「测试连接」：GET /wp-json/wp/v2/users/me
//   POST /api/publish/test-minio 配置页「测试连接」：桶连通性 + 凭据探测
// 密钥读取一律走 getConfigRaw（发布时刻现值，改配置即生效）；错误经 AppError 家族回安全文案。
//
// B-19（audit 域3#12）：发布端点豁免口径（刻意设计，非遗漏）——wpSiteUrl/minioEndpoint 经 wpClient
//（node:http/https 直连）与 minioStore 直连，不经采集层 F-02 assertPublicUrl 闸门。理由：本仓目标
// 场景含【内网 WP / MinIO】部署（自建图床是发布链路的常态目标），加闸会直接破坏合法内网发布；
// 且发布端点属管理员在「系统参数」显式配置的可信目标（单管理员模型，配置面本身已过 F-01 首登门），
// 与采集层「逐请求防 SSRF（目标来自不可信页面/自主发现）」的威胁模型不同——差异是刻意的，文档已注明。
import { getConfigRaw } from '../../config/configStore.mjs';
import { log } from '../../core/log.mjs';
import { readBody, send, decodePath } from '../httpKit.mjs';
import { AppError, ValidationError } from '../errors.mjs';
import { publishTask } from '../../publisher/publish.mjs';
import { createMinioClient } from '../../publisher/minioStore.mjs';
import { createWpClient, WpError } from '../../publisher/wpClient.mjs';
import { createImageGenerator } from '../../publisher/imageGen.mjs';
import { explainWpError } from '../../publisher/wpDiagnose.mjs';
import { kvSet } from '../../db/store.mjs';
import { KV_PREFIX as AUTO_PUBLISH_KV } from '../../publisher/autoPublish.mjs';

function wpConfigured(c) { return Boolean(c.wpSiteUrl && c.wpUsername && c.wpAppPassword); }
function minioConfigured(c) { return Boolean(c.minioEndpoint && c.minioBucket && c.minioAccessKey && c.minioSecretKey); }

function buildClients() {
  const c = getConfigRaw();
  if (!wpConfigured(c) || !minioConfigured(c)) {
    throw new ValidationError('发布未配置：请在「系统参数 → 发布渠道」填写 WordPress 与 MinIO 图床（含密钥）');
  }
  return {
    cfgRaw: c,
    deps: {
      wp: createWpClient({ siteUrl: c.wpSiteUrl, username: c.wpUsername, appPassword: c.wpAppPassword }),
      minio: createMinioClient({ endpoint: c.minioEndpoint, bucket: c.minioBucket, accessKey: c.minioAccessKey, secretKey: c.minioSecretKey, prefix: c.minioPrefix }),
      // 生图器：未配生图模型/Key 时返回 null（deps.imageGen=null → publishTask 不生图，零回归）。
      // 只读 LLM 三键，与 WP/MinIO 是否齐备无关，故不参与上方 buildClients 的配置校验。
      imageGen: createImageGenerator(c),
    },
  };
}

export function register(add) {
  // 发布任务产物（同步等待完成：章节量已被 publishTask 上限约束；长任务建议 dryRun 预检后再发）
  add('POST', /^\/api\/tasks\/([^/]+)\/publish$/, async ctx => {
    const taskId = decodePath(ctx.params[0]);
    if (!taskId) throw new AppError('NotFoundError', '任务不存在');
    const body = await readBody(ctx.req);
    const { deps, cfgRaw } = buildClients();
    try {
      const rep = await publishTask({ taskId, options: body, deps, cfgRaw });
      // G1（质量审计）：手动发布成功后把指纹写回 autoPublish 台账——闭合重试环：
      // 自动发布失败（kv 记 ok:false 无指纹）→ 管理员在任务详情手动重发（本端点）→ 成功后落指纹，
      // 之后任务再收敛（重归档等）时指纹幂等跳过，不会把已发内容再发一遍。
      // 仅全量成功（rep.ok）才落指纹；部分失败保持无指纹，与 autoPublish 自身口径一致。
      if (rep?.ok === true && rep.fingerprint && !body.dryRun) {
        try {
          kvSet(AUTO_PUBLISH_KV + taskId, {
            at: Date.now(), ok: true, manual: true,
            posts: (rep.created || 0) + (rep.updated || 0),
            fingerprint: rep.fingerprint,
          });
        } catch { /* 台账写失败不阻断发布结果（下次收敛会按内容对账兜底） */ }
      }
      send(ctx.res, 200, rep);
    } catch (e) {
      if (e instanceof WpError || e?.expose === true) { send(ctx.res, 502, { error: e.message }); return; } // 远端业务失败：回显安全文案
      if (e?.status === 400 || e?.status === 404) throw new AppError(e.status === 400 ? 'ValidationError' : 'NotFoundError', e.message);
      log.err(`发布任务失败：${e?.stack || e?.message || e}`);
      throw new AppError('InternalError', '发布失败（原因见服务端日志）');
    }
  });

  // 配置页连通性测试：WordPress
  // T22③：探测抛错路径也要关闭 keep-alive Agent（try/finally）——原实现仅成功路径 close，
  // 凭据错误/网络不通时反复点「测试连接」会累积泄漏 socket（长驻进程连接池膨胀，E1 同类漏修）。
  add('POST', '/api/publish/test-wp', async ctx => {
    const c = getConfigRaw();
    if (!wpConfigured(c)) { send(ctx.res, 400, { ok: false, error: 'WordPress 未配置完整（站点地址/用户名/应用密码）' }); return; }
    let wp = null;
    try {
      wp = createWpClient({ siteUrl: c.wpSiteUrl, username: c.wpUsername, appPassword: c.wpAppPassword, timeoutMs: 15000 });
      const me = await wp.me();
      send(ctx.res, 200, { ok: true, user: me.name || c.wpUsername, roles: me.roles });
    } catch (e) {
      // 安全审计 L3：连通性测试错误经 explainWpError 收口为中文诊断，不回显内网主机名/远端原始报文
      const d = explainWpError(e);
      send(ctx.res, 502, { ok: false, error: d.hint ? `${d.title}：${d.hint}` : d.title });
    } finally {
      try { wp?.close?.(); } catch { /* 已关闭或从未创建 */ }
    }
  });

  // 配置页连通性测试：MinIO 图床（T22③：try/finally 关闭 keep-alive Agent，同 test-wp）
  add('POST', '/api/publish/test-minio', async ctx => {
    const c = getConfigRaw();
    if (!minioConfigured(c)) { send(ctx.res, 400, { ok: false, error: 'MinIO 未配置完整（端点/桶/AccessKey/SecretKey）' }); return; }
    let mc = null;
    try {
      mc = createMinioClient({ endpoint: c.minioEndpoint, bucket: c.minioBucket, accessKey: c.minioAccessKey, secretKey: c.minioSecretKey, prefix: c.minioPrefix, timeoutMs: 15000 });
      await mc.ping();
      send(ctx.res, 200, { ok: true, endpoint: c.minioEndpoint, bucket: c.minioBucket });
    } catch (e) {
      // 安全审计 L3：同 test-wp，错误经 explainWpError 收口为中文诊断，不回显内网主机名/远端原始报文
      const d = explainWpError(e);
      send(ctx.res, 502, { ok: false, error: d.hint ? `${d.title}：${d.hint}` : d.title });
    } finally {
      try { mc?.close?.(); } catch { /* 已关闭或从未创建 */ }
    }
  });
}
