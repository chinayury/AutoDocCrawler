// 自动发布（采集完成 → WordPress）：引擎任务收敛 completed 时的完成钩子（同族设计：autoTune 完成钩子）
// 开关优先级（与 autoTune 一致）：任务级 params.autoPublish === false 强制关 / === true 强制开 /
//   未设置沿用全局 wpAutoPublish（configStore，默认 false——不配置绝不自动对外发内容）。
// 幂等（指纹语义，A2 借鉴落地）：kv `wp:autoPublish:<taskId>` 记录上次发布指纹——
//   产物指纹未变（resume/pause 抖动、周期重归档未改内容）→ 零 WP 流量跳过；
//   重归档重写产物（指纹变）→ 再次自动发布，由 publishTask 的 upsert 台账保证「更新而非堆重复文章」；
//   渠道未配置 → 记 skipped 标记（不刷屏），配置齐备后下次钩子自动恢复发布。
// 引擎安全：任何异常只写任务事件，绝不影响任务终态/引擎调度；引擎停止中不触发。
import { kvGet, kvSet, appendEvents, getTask } from '../db/store.mjs';
import { getConfigRaw } from '../config/configStore.mjs';
import { log } from '../core/log.mjs';
import { publishTask, taskPublishFingerprint } from './publish.mjs';
import { createMinioClient } from './minioStore.mjs';
import { createWpClient } from './wpClient.mjs';
import { createImageGenerator } from './imageGen.mjs';

export const KV_PREFIX = 'wp:autoPublish:';

// 纯决策函数（单测直接断言）：开关三态优先级
export function autoPublishDecision({ cfgRaw = {}, params = {} } = {}) {
  if (params.autoPublish === false) return false;
  if (params.autoPublish === true) return true;
  return cfgRaw.wpAutoPublish === true;
}

// 发布渠道配置是否齐备（与 publish.routes 同口径；此处独立实现避免表现层反向依赖）
export function publishChannelsReady(c) {
  return Boolean(
    c?.wpSiteUrl && c?.wpUsername && c?.wpAppPassword &&
    c?.minioEndpoint && c?.minioBucket && c?.minioAccessKey && c?.minioSecretKey,
  );
}

const inFlight = new Set();

/**
 * 任务完成后自动发布（fire-and-forget：调用方不 await，本函数自身吞掉所有异常）。
 * @param {object} opts { getEngineStopping, cfgRaw, factories } —— cfgRaw/factories 为测试注入位
 *   （cfgRaw 缺省读 configStore；factories 缺省用真实 createWpClient/createMinioClient）
 * @returns {Promise<boolean>} 是否实际触发了发布（false = 未触发：开关关/指纹未变/配置不全/引擎停机）
 */
export async function maybeAutoPublish(taskId, { getEngineStopping, cfgRaw: cfgOverride, factories } = {}) {
  if (!taskId) return false;
  if (inFlight.has(taskId)) return false;
  inFlight.add(taskId);
  try {
    if (typeof getEngineStopping === 'function' && getEngineStopping() === true) return false;
    const cfgRaw = cfgOverride || getConfigRaw();
    let raw = null;
    try { raw = getTask(taskId) || null; } catch { raw = null; }
    if (!raw) return false;
    const paramsRaw = raw.params_json ?? raw.params;
    let params = {};
    try { params = (typeof paramsRaw === 'string' ? JSON.parse(paramsRaw) : paramsRaw) || {}; } catch { params = {}; }
    if (!autoPublishDecision({ cfgRaw, params })) return false;

    const kvKey = KV_PREFIX + taskId;
    const prev = kvGet(kvKey);
    const channelsReady = publishChannelsReady(cfgRaw);
    if (!channelsReady) {
      if (!prev) { // 只告警一次；配置齐备后下次钩子自动恢复（prev.skipped 标记不再拦截）
        appendEvents([{ taskId, level: 'warn', msg: '自动发布跳过：发布渠道未配置完整（系统参数 → 发布渠道）' }]);
        kvSet(kvKey, { at: Date.now(), skipped: 'channels-not-ready' });
      }
      return false;
    }
    // 指纹幂等：产物未变（终态任务被 resume/对账反复触碰、重归档空跑）→ 不产生任何 WP 流量
    const fingerprint = await taskPublishFingerprint(taskId);
    if (!fingerprint) return false; // 无产物：无可发布
    if (prev?.fingerprint && prev.fingerprint === fingerprint) return false;

    appendEvents([{ taskId, level: 'info', msg: '自动发布启动：任务已完成，开始发布到 WordPress（状态按默认配置）' }]);
    const mkWp = factories?.createWpClient || createWpClient;
    const mkMinio = factories?.createMinioClient || createMinioClient;
    // 生图器：与手动发布链路同口径注入（复核 SHOULD-FIX #2：此前自动发布不注入 deps.imageGen，
    // 导致「无特色图则生图」开关在自动发布链路恒不生效——手动发布生图、采集后自动发布不生图）。
    // 未配生图模型/Key 时 createImageGenerator 返回 null → deps.imageGen=null → publishTask 不生图（零回归）。
    // 生图失败只降级为 warning（ensureFeaturedImage 内部处理），绝不影响自动发布本身。
    const mkImageGen = factories?.createImageGenerator || createImageGenerator;
    const deps = {
      wp: mkWp({ siteUrl: cfgRaw.wpSiteUrl, username: cfgRaw.wpUsername, appPassword: cfgRaw.wpAppPassword }),
      minio: mkMinio({ endpoint: cfgRaw.minioEndpoint, bucket: cfgRaw.minioBucket, accessKey: cfgRaw.minioAccessKey, secretKey: cfgRaw.minioSecretKey, prefix: cfgRaw.minioPrefix }),
      imageGen: mkImageGen(cfgRaw),
    };
    let rep;
    try {
      rep = await publishTask({ taskId, options: {}, deps, cfgRaw });
    } finally {
      deps.wp.close?.(); deps.minio.close?.();
    }
    const okRun = rep?.ok === true;
    // 部分失败（rep.ok=false，如个别章节/WP 批量失败）同样不落指纹：失败章节下次收敛自动重试
    // （publishTask 台账仅入成功条目，重试按 hash 对账，成功过的章节 unchanged、不会重复发文）
    kvSet(kvKey, okRun
      ? { at: Date.now(), ok: true, posts: (rep.created || 0) + (rep.updated || 0), fingerprint: rep.fingerprint || fingerprint }
      : { at: Date.now(), ok: false, failures: rep?.failures || 0 }); // 不带 fingerprint：:69 的指纹幂等不拦截下次收敛
    if (okRun) log.info(`自动发布完成（任务 ${taskId}）：${rep.created || 0} 新建 / ${rep.updated || 0} 更新`);
    else log.err(`自动发布部分失败（任务 ${taskId}）：${rep?.failures || '?'} 个发布单元失败（指纹未落库，下次收敛将自动重试）`);
    return true;
  } catch (e) {
    // 失败不更新指纹（下次收敛可重试）；事件 + 服务端日志
    try { appendEvents([{ taskId, level: 'err', msg: `自动发布失败（可在任务详情手动重发）：${e?.message || e}` }]); } catch { /* ignore */ }
    log.err(`自动发布失败（任务 ${taskId}）：${e?.stack || e?.message || e}`);
    return false;
  } finally {
    inFlight.delete(taskId);
  }
}
