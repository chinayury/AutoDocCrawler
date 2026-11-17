// 编排器（方法论 2. 决策树）：recon → LLM 分析决策 → 选通道 → 执行 → 台账
// 单一入口 run({url, fixture, ...})，调度四通道与 fixture 自检。
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { settings } from '../config/config.mjs';
import { log } from '../core/log.mjs';
import { recon } from './recon.mjs';
import { decideChannel } from './llmAgent.mjs';
import { newManifest, saveManifest, bump } from '../core/manifest.mjs';
import { makeEmitHook } from '../channels/base.mjs';
import { resolveChannel } from '../channels/registry.mjs'; // F-17：通道映射唯一来源（原本地 pickChannel 映射删除）
import { siteNameFrom } from '../core/naming.mjs'; // Q1 收敛：站名推导单一出处（原本文件内本地副本已删除，与 manager 共用同一判据）

// 主流程：真实 URL
// additive（§4.8）：params（分层参数，透传 channel.run → 阶段化驱动）；emit/onProgress（可选进度回调钩子，
// 引擎驱动用——缺省不传时行为与 CLI 现状完全一致：仅控制台 log）
export async function run({ url, outputDir = settings.outputDir, noImages = false, idx = 1, siteName, params, emit, onProgress, cancelled }) {
  const out = resolve(outputDir);
  await mkdir(out, { recursive: true });
  const name = siteName || siteNameFrom(url);
  log.head(`自动化文档爬取 ｜ 目标 ${url} ｜ 站名 ${name}`);
  const hook = makeEmitHook({ emit, onProgress });

  // 1. 侦察（最低成本先证伪；robots 接线：params 透传 → recon 内按 robotsMode 激活评估作用域）
  const r = await recon(url, { params });
  if (r.probe && !r.probe.ok && !r.needsBrowser) {
    log.err(`目标不可达（HTTP ${r.probe.status}），按通道⑤如实标注`);
    const m = newManifest({ site: name, source: url, channel: 'gated' });
    bump(m, { sections: 0, chapters: 0, files: 0, bytes: 0, failures: 0, note: '不可达/需授权' });
    await saveManifest(out, m);
    return m;
  }

  // 2. LLM 分析结构 + 联网搜知识库 + 自动生成规则 + 决策通道
  const decision = await decideChannel({ url, reconReport: r });
  log.info(`决策结果：channel=${decision.channel}（${decision.reason || ''}）`);
  if (decision.channel === 'gated') {
    log.warn('通道⑤：受控/需授权，如实标注不爬');
    const m = newManifest({ site: name, source: url, channel: 'gated' });
    await saveManifest(out, m);
    return m;
  }

  // 3. 执行通道（通道即 Adapter，方法论 6.③ 契约；F-17：经注册表解析，新增通道零改动接入）
  const channel = resolveChannel(decision.channel);
  if (!channel) throw new Error(`未知通道 ${decision.channel}（合法值见 channels/registry.CHANNELS + gated）`);
  const opts = {
    decision: { ...decision, url, source: url },
    outputDir: out, siteName: name, idx,
    finalUrl: r.finalUrl || url, indexHtml: r.html,
    needsBrowser: r.needsBrowser, noImages,
    params, emit: hook,
    cancelled, // 协停回调（R8）：引擎路径由 manager 注入，CLI 缺省 undefined
  };
  let m;
  try {
    m = await channel.run(opts);
  } catch (e) {
    log.err(`通道 ${decision.channel} 执行失败：${e.message}`);
    // 降级：失败则尝试站点抓取兜底（仅当尚未尝试 crawl；通道模块经注册表解析，F-17）
    if (decision.channel !== 'crawl') {
      log.warn('降级为站点抓取通道…');
      const crawlDecision = { channel: 'crawl', url, source: url, rules: decision.rules || {}, reason: '主通道失败降级' };
      m = await resolveChannel('crawl').run({ ...opts, decision: crawlDecision });
    } else { throw e; }
  }

  // 4. 台账
  await saveManifest(out, m);
  log.head(`完成 ｜ ${m.sections} 栏目 / ${m.chapters} 章节 / ${m.files} 文件 / ${(m.bytes / 1024).toFixed(0)} KB / ${m.failures} 失败`);
  return m;
}

// 自检：探测一个公开 URL + 验证依赖
export async function selftest() {
  log.head('自检 Self-Test');
  let ok = true;
  try {
    const cheerio = await import('cheerio');
    const $ = cheerio.load('<h1>ok</h1>');
    log.ok(`cheerio: ${$('h1').text()}`);
  } catch (e) { log.err(`cheerio 不可用: ${e.message}`); ok = false; }
  try {
    const TurndownService = (await import('turndown')).default;
    const t = new TurndownService();
    log.ok(`turndown: ${t.turndown('<p>hi</p>').trim()}`);
  } catch (e) { log.err(`turndown 不可用: ${e.message}`); ok = false; }
  try {
    const tar = await import('tar');
    log.ok(`tar: ${tar.x ? 'ok' : 'loaded'}`);
  } catch (e) { log.err(`tar 不可用: ${e.message}`); ok = false; }
  try {
    const OpenAI = (await import('openai')).default;
    log.ok(`openai: ${new OpenAI({ apiKey: 'x' }) ? 'ok' : ''}`);
  } catch (e) { log.err(`openai 不可用: ${e.message}`); ok = false; }
  try {
    await import('playwright-core');
    log.ok('playwright-core: 可用（JS 重渲染站点可抓）');
  } catch { log.warn('playwright-core: 未安装（仅静态站可抓，离线 fixture 不受影响）'); }
  const { hasLlm } = await import('../config/config.mjs');
  log.info(`LLM 配置：${hasLlm() ? `已配置（${settings.llmModel} @ ${settings.llmBaseUrl}）` : '未配置（真实站需 key 才能走智能链路；fixture 离线模式无需）'}`);
  return ok;
}
