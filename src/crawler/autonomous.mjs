// 自主 Agent 循环（用户需求：输入关键词 → 自主发现官网文档 → 建爬取任务 → 卡住时 LLM 自愈 → 完全自主）
// 阶段：Discover → Recon+Decide → Execute → Detect Anomalies → Heal(≤3 轮) → Done
import { resolve } from 'node:path';
import { mkdir, rm } from 'node:fs/promises';
import { settings } from '../config/config.mjs';
import { log } from '../core/log.mjs';
import { recon } from './recon.mjs';
import { decideChannel, discoverOfficialDocs, healRules } from './llmAgent.mjs';
import { newManifest, saveManifest, bump } from '../core/manifest.mjs';
import { siteDirName } from '../core/naming.mjs';
import { makeEmitHook } from '../channels/base.mjs';
import { resolveChannel } from '../channels/registry.mjs'; // F-17：通道映射唯一来源（原本地 pickChannel 映射删除）

const MAX_HEAL_ROUNDS = 3;

// 关键词驱动的全自主入口
// additive（§4.8）：params（分层参数，透传 channel.run）；emit/onProgress（可选进度回调钩子——缺省不传时
// 行为与 CLI 现状完全一致）
export async function runAutonomous({ keyword, outputDir = settings.outputDir, noImages = false, idx = 1, siteName, params, emit, onProgress, cancelled }) {
  const out = resolve(outputDir);
  await mkdir(out, { recursive: true });
  log.head(`🤖 自主爬虫 ｜ 关键词 "${keyword}"`);
  const hook = makeEmitHook({ emit, onProgress });

  // ===== 阶段 1：自主发现官网文档入口 =====
  const found = await discoverOfficialDocs(keyword);
  if (!found.docsUrl) {
    log.err(`未能发现 "${keyword}" 的官方文档入口（${found.reason}）`);
    const m = newManifest({ site: siteName || keyword, source: keyword, channel: 'gated' });
    bump(m, { note: found.reason, failures: 1 });
    await saveManifest(out, m);
    return m;
  }
  let currentUrl = found.docsUrl;
  const product = found.product || keyword;

  // ===== 阶段 2~4：侦察 → 决策 → 执行 → 自愈循环 =====
  let currentRules = {};
  let needsBrowser = false;
  let lastResult = null;
  let forcedChannel = null; // F-12：switch_channel 跨轮持久变量（原实现写局部 decision 即被下一轮重建覆盖，切换从未生效）

  for (let round = 0; round <= MAX_HEAL_ROUNDS; round++) {
    // P2 修复（2026-10-15 收口三轮）：自愈循环体原来没有协停检查点。cancelled 只透传给 channel.run，
    // 而轮次间的 recon/decideChannel（全是网络 + LLM 调用）不查——任务取消后最多再空跑 3 轮，
    // 每轮若干秒到几十秒。在循环头收敛，取消后立刻退出。
    // A-08：协停早退前对 lastResult（或合成 manifest）补 saveManifest——对比轮次耗尽（末尾）与无异常
    // （循环内）两条路径均已落盘，唯独此处早退不落盘：章节产物在而任务索引/补抓计划缺目标记录。
    if (typeof cancelled === 'function' && cancelled()) {
      log.warn('自主模式已协停，退出自愈循环');
      const m = lastResult
        ? { ...lastResult, product, keyword, coStopped: true }
        : { ...newManifest({ site: siteName || product, source: currentUrl, channel: 'gated' }), product, keyword, coStopped: true };
      try { await saveManifest(out, m); } catch (e) { log.warn(`协停落盘台账失败（不影响返回）：${e?.message || e}`); }
      return lastResult || m;
    }
    log.step(`轮次 ${round + 1} ｜ URL=${currentUrl} ｜ rules=${JSON.stringify(currentRules)} ｜ browser=${needsBrowser}`);

    // 2. 侦察（robots 接线：params 透传 → recon 内按 robotsMode 激活评估作用域）
    const r = await recon(currentUrl, { params });
    if (r.probe && !r.probe.ok && !r.needsBrowser) {
      log.err(`目标不可达 HTTP ${r.probe.status}`);
      const m = newManifest({ site: siteName || product, source: currentUrl, channel: 'gated' });
      bump(m, { note: `HTTP ${r.probe.status} 不可达`, failures: 1 });
      await saveManifest(out, m);
      return m;
    }

    // 3. 通道决策（LLM 联网搜知识库 + 自动生成规则）
    const decision = await decideChannel({ url: currentUrl, reconReport: r });
    // F-12：自愈的通道切换在此覆盖本轮决策（决策每轮重建，副作用必须持久在循环变量上才不丢）
    if (forcedChannel && forcedChannel !== decision.channel) {
      log.info(`自愈强制通道生效：${decision.channel} → ${forcedChannel}`);
      decision.channel = forcedChannel;
    }
    // 注入自愈产生的规则（覆盖 LLM 初始生成的同名字段）
    decision.rules = { ...(decision.rules || {}), ...currentRules };

    if (decision.channel === 'gated') {
      log.warn('通道⑤：受控/需授权，如实标注不爬');
      const m = newManifest({ site: siteName || product, source: currentUrl, channel: 'gated' });
      bump(m, { note: decision.reason, failures: 1 });
      await saveManifest(out, m);
      return m;
    }

    // 4. 执行通道（F-17：经注册表解析）
    // T16②（quality/low 修复）：未知通道（LLM 偶发词表外输出）不再 `continue` 空转整轮——视为可自愈
    // 异常：合成带 unknown_channel 异常的结果走既有自愈分支（healRules 收到 phase=unknown_channel，
    // LLM 可改通道 switch_channel / 换规则 retry），lastResult 同步补齐，轮次耗尽时台账不再缺基础字段。
    const channel = resolveChannel(decision.channel);
    let result;
    if (!channel) {
      log.err(`未知通道 ${decision.channel}（合法值见 channels/registry.CHANNELS + gated），按可自愈异常进入自愈`);
      result = {
        channel: decision.channel, sections: 0, chapters: 0, files: 0, bytes: 0, failures: 1,
        anomalies: [{
          type: 'unknown_channel',
          msg: `LLM 决策输出词表外通道「${decision.channel}」`,
          hint: '通道词表：api|kb|repo|crawl|gated——请修正 channel 后重试或 switch_channel',
        }],
      };
    } else {
      try {
        result = await channel.run({
          decision: { ...decision, url: currentUrl, source: currentUrl },
          outputDir: out, siteName: siteName || product, idx,
          finalUrl: r.finalUrl || currentUrl, indexHtml: r.html,
          needsBrowser: r.needsBrowser || needsBrowser, noImages,
          params, emit: hook,
          cancelled, // 协停回调（R8）：引擎路径由 manager 注入，CLI 缺省 undefined
        });
      } catch (e) {
        log.warn(`通道执行异常：${e.message}`);
        result = { channel: decision.channel, sections: 0, chapters: 0, files: 0, bytes: 0, failures: 1,
          anomalies: [{ type: 'channel_error', msg: e.message, hint: '通道执行抛错' }] };
      }
    }
    lastResult = result;
    const anomalies = (result.anomalies || []).filter(a => a.type !== 'channel_error' || result.failures > 0);

    if (anomalies.length === 0) {
      log.ok(`无异常，轮次 ${round + 1} 完成`);
      await saveManifest(out, { ...result, product, keyword, rounds: round + 1 });
      log.head(`✅ 自主完成 ｜ ${result.sections} 栏目 / ${result.chapters} 章节 / ${result.files} 文件 / ${(result.bytes / 1024).toFixed(0)} KB`);
      return result;
    }

    log.warn(`检测到 ${anomalies.length} 个异常：${anomalies.map(a => a.type).join(', ')}`);
    if (round >= MAX_HEAL_ROUNDS) {
      log.err(`已达最大自愈轮次 ${MAX_HEAL_ROUNDS}，停止`);
      break;
    }

    // 5. 自愈：LLM 动态修规则
    const heal = await healRules({
      url: currentUrl,
      phase: anomalies[0].type,
      htmlSnippet: r.html,
      currentRules,
      anomalies,
    });

    if (heal.action === 'abort') {
      log.err(`自愈判定无法修复：${heal.reason}`);
      break;
    }
    if (heal.action === 'switch_channel') {
      // F-12：切换持久化到 forcedChannel，下一轮决策后强制覆盖（原实现写本轮局部 decision 后 continue，
      // 下一轮 decideChannel 重建对象把赋值整体覆盖——切换静默失效，同一异常循环至轮次耗尽）。
      const want = typeof heal.channel === 'string' ? heal.channel.trim() : '';
      if (want && (want === 'gated' || resolveChannel(want))) {
        forcedChannel = want;
        log.warn(`切换通道 → ${want}（下一轮生效）`);
      } else {
        log.warn(`switch_channel 未给出有效通道（${heal.channel || '缺省'}），维持原通道按新规则重试`);
      }
      continue; // 直接下一轮重新决策
    }
    // retry：应用新规则
    if (heal.newDocsUrl) {
      log.info(`换文档入口 → ${heal.newDocsUrl}`);
      currentUrl = heal.newDocsUrl;
    }
    currentRules = { ...currentRules, ...(heal.rules || {}) };
    if (heal.needsBrowser !== undefined) needsBrowser = heal.needsBrowser;

    // 清理站点目录，确保用新规则重新抽取（幂等跳过会保留旧规则产物）
    // §4.8 语义冻结：rm 只删目标目录内的 siteDir（本就是 siteDirName(idx,siteName)，含账本——
    // "新规则需重新抓取"正是现状行为；目标目录隔离后不波及他目标）
    // P2 修复（2026-10-15 收口三轮）：rm 前复检协停。原实现在 heal 应用阶段无条件删 siteDir，
    // 而 manager 的协停语义是「结果已保留」——若上一轮已产出内容、随后任务被取消，这里会把
    // 已保留的产物连目录一起删掉，与协停承诺相悖。
    if (typeof cancelled === 'function' && cancelled()) {
      log.warn('自主模式已协停，保留既有产物，不再应用自愈重试');
      break;
    }
    const sd = resolve(out, siteDirName(idx, siteName || product));
    await rm(sd, { force: true, recursive: true }).catch(() => {});
    log.info(`应用自愈方案：${heal.reason}，进入下一轮`);
  }

  // 轮次耗尽仍有异常：落盘当前结果并如实标注。T16②：lastResult 为空（如首轮 switch_channel 空转
  // 提前离场）时以 newManifest 补 site/source/channel 基础字段——下游按 manifest.site/source 消费
  //（管理台/补抓计划）不再拿到 undefined。
  const finalManifest = {
    ...(lastResult || newManifest({ site: siteName || product, source: currentUrl, channel: 'gated' })),
    product, keyword, rounds: MAX_HEAL_ROUNDS + 1, healed: false,
  };
  await saveManifest(out, finalManifest);
  log.warn(`⚠️ 自主抓取结束（${MAX_HEAL_ROUNDS} 轮自愈后仍有异常），结果已如实落盘`);
  return finalManifest;
}
