// 通道① 官方 API（用户需求：若目标站存在官方 API，优先通过 API 获取文档，避免无效爬取）
// 支持三种 strategy（LLM 在 decideChannel 基于 api_probe 结果自动选）：
//   - single_call：API 直接返回文档正文（content/markdown/html 字段），单次调用归一化即可
//   - direct_url_list：单次 API 返回扁平文档列表（带 url 字段），下载 url 对应页面
//   - recursive_tree：递归 tree API（一级返回栏目节点，?childParam=<id> 递归到叶子收集 url），再下载 url 对应文档页
// 真实场景各站 API 形态不同，single_call 用启发式归一化；tree 类用 extractNodes 兼容多种包装。
// StageAdapter 阶段化（§4.5/§4.6，复合阶段）：plan（normalizeDocs/extractNodes/递归树枚举——API 调用全部经
// ctx.http，限流/超时/重试收口）→ storeToc → prepare（exists/账本/forceUrls）→ download（page 抓取/inline 直取）
// → convert（content 直取或 html 转换）→ store（写 .md，自计 files/bytes）→ record（URL 账本追加）→ finalize。
// 冻结口径：chapters=chapN（全量）、无阈值异常（现状无）、additive stats={apiCalls,unitsExpected,truncatedByMaxDepth,…}。
import { join } from 'node:path';
import { stat } from 'node:fs/promises';
import { log } from '../core/log.mjs';
import { newManifest, bump, addFailure } from '../core/manifest.mjs';
import { newDedupeMap } from '../crawler/assets.mjs';
import { convertPage } from '../crawler/converter.mjs';
import {
  writeTocDoc, writeChapter, exists, saveDownloadedUrl, chapterFileName,
  runStageAdapter, stOf, statsAccessor, ledgerOf, forcePass, siteNameFromSd, cliEmit,
} from './base.mjs';

// OpenAPI path 级合法 HTTP 方法白名单（T15①：paths 分支只认方法键——path 级非方法键
// （parameters/servers/summary/$ref 等）不再被当 HTTP 方法生成伪章节污染目录）。
const OPENAPI_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'trace']);

// 把任意 JSON 归一化为 [{title, url, content?, html?, section?}]
function normalizeDocs(data) {
  let arr = [];
  if (Array.isArray(data)) arr = data;
  else if (Array.isArray(data?.results)) arr = data.results;
  else if (Array.isArray(data?.docs)) arr = data.docs;
  else if (Array.isArray(data?.data)) arr = data.data;
  else if (Array.isArray(data?.items)) arr = data.items;
  else if (data && typeof data === 'object') {
    // OpenAPI paths → 每个 path+method 一项（仅白名单方法键；非对象 path 值跳过）
    if (data.paths && typeof data.paths === 'object') {
      for (const [path, methods] of Object.entries(data.paths)) {
        if (!methods || typeof methods !== 'object' || Array.isArray(methods)) continue;
        for (const [method, def] of Object.entries(methods)) {
          if (!OPENAPI_METHODS.has(String(method).toLowerCase())) continue; // path 级非方法键跳过
          arr.push({ title: `${method.toUpperCase()} ${path}`, url: '', content: '```yaml\n' + JSON.stringify(def, null, 2) + '\n```', section: 'API Endpoints' });
        }
      }
    }
  }
  return arr.map(d => ({
    title: d.title || d.name || d.id || '(未命名)',
    url: d.url || d.html_url || d.link || '',
    content: d.content || d.body || d.markdown || (d.text ? d.text : ''),
    html: d.html || d.content_html || '',
    section: d.section || d.category || d.group || d.module || '',
  }));
}

// 从递归 API 返回 JSON 中提取节点数组（兼容多种包装：data.trees / data.children / data.items / data[] / trees / children ...）
function extractNodes(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data?.trees)) return data.data.trees;
  if (Array.isArray(data?.data?.children)) return data.data.children;
  if (Array.isArray(data?.data?.items)) return data.data.items;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.trees)) return data.trees;
  if (Array.isArray(data?.children)) return data.children;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.results)) return data.results;
  return [];
}

// ===== [plan] recursive_tree / direct_url_list 共用：递归收集节点 → 叶子 url → sections（纯内存，不落盘）=====
// 宽树/病态树的护栏（P2）：原实现只有 maxDepth 深度上限，没有广度与调用总量上限——一个每层 1000 个
// 兄弟节点的浅树即可在深度内发起数万次 API 调用（限流队列被拖死、任务长时间不结束、目标站被压垮）。
// 现在加两道硬上限：栏目数 MAX_SECTIONS、API 调用数 MAX_API_CALLS。超限不抛错，只置 truncated 并
// log.warn（沿用 maxDepth 截断既有信号，finalize 的 truncatedByMaxDepth/autoTune 加深链路照常感知），
// 已收集的部分结果正常返回。默认值远高于正常文档树，不影响常规站点行为。
const MAX_SECTIONS = 2000;
const MAX_API_CALLS = 5000;

// A-10：endpoint 合法性入口守卫——LLM 可能给出相对路径端点（如 '/api/list'），此前 78 行
// `new URL(endpoint)` 未捕获，抛裸 TypeError（"Invalid URL"）而非显式错误；planSingleCall 的相对
// 端点则直穿到 ctx.http.get 在 limiter/fetch 层炸出同样含混的 TypeError。sanitizeDecisionUrls 只拦
// 非 http(s) 绝对串（llmAgent.mjs 对非 ^https?:// 直接 continue），相对端点会原样透传到这里，故在
// 通道入口显式校验：非法抛显式错误，信息携带站点上下文（目标 URL），供事件/自愈链路可读。
function requireAbsoluteHttpUrl(endpoint, ctx) {
  const s = String(endpoint ?? '').trim();
  const site = ctx?.url || ctx?.decision?.url || ctx?.decision?.source || '(站点未知)';
  let u;
  try { u = new URL(s); } catch {
    throw new Error(`api.endpoint 非法（目标 ${site}）：${JSON.stringify(s.slice(0, 120))} 不是合法 URL（须为绝对 http/https 地址）`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`api.endpoint 非法（目标 ${site}）：仅支持 http/https 协议，得到 ${u.protocol.replace(/:$/, '')}（${JSON.stringify(s.slice(0, 120))}）`);
  }
  return u.href;
}

async function planTreeLike(ctx, api, maxDepth) {
  const { endpoint: rawEndpoint, childParam = 'nodeToken', idField = 'id', urlField = 'url', textField = 'text', childrenField = 'trees', rootParams = {} } = api;
  if (!rawEndpoint) throw new Error('api.endpoint 缺失，recursive_tree/direct_url_list 无法执行');
  const endpoint = requireAbsoluteHttpUrl(rawEndpoint, ctx); // A-10：非法端点显式报错（含站点上下文）
  log.step(`API 通道(${ctx.decision?.strategy})：${endpoint}（childParam=${childParam} maxDepth=${maxDepth}）`);

  // API 调用统一经 ctx.http（限流/超时/重试收口 §10.1；驱动对 status>=400 抛错，等价现 fetchNode 的 !r.ok throw）
  async function fetchNode(params) {
    const u = new URL(endpoint);
    for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
    const r = await ctx.http.get(u.href, { accept: 'application/json,*/*' });
    try { return JSON.parse(r.html); } catch { throw new Error(`API 返回非 JSON: ${u.href}`); }
  }

  const sections = [];
  const seenUrls = new Set(); // 进程内 URL 去重：同一文档不重复抓取
  let totalCalls = 0;
  let truncated = false;
  let capped = ''; // 触顶原因（空=未触顶）：宽度/调用总量护栏的说明，进 log.warn
  function registerUrl(url) {
    // 已在本轮处理过（同 URL 既作栏目首页又作叶子）→ 跳过
    if (!url || seenUrls.has(url)) return false;
    seenUrls.add(url);
    return true;
  }
  // 护栏检查点：栏目数或调用总量触顶时置 truncated 并沿递归链逐层退出（返回 true=提前退出）
  function overCap() {
    if (capped) return true;
    if (sections.length >= MAX_SECTIONS) capped = `栏目数达到上限 ${MAX_SECTIONS}`;
    else if (totalCalls >= MAX_API_CALLS) capped = `API 调用达到上限 ${MAX_API_CALLS}`;
    return Boolean(capped);
  }
  // 协停检查点（R8）：plan 长递归响应取消——cancelled 由 pipeline 的 planCtx 传入；runStagesLocal 回退驱动/
  // 直测场景的 planCtx 无此键，?. 视为未取消（向后兼容）。协停不中断在途请求，只在递归步进边界响应。
  let cancelNoted = false;
  function stopped() {
    if (ctx.cancelled?.() !== true) return false;
    if (!cancelNoted) { cancelNoted = true; log.warn('递归协停：收到取消信号，停止遍历'); }
    return true;
  }
  // 协停早退的部分结果：已收集 sections 正常返回、不抛错——pipeline.runStages 对 plan 抛错无 catch，
  // 抛取消错误会伪装成通道失败并触发 orchestrator 降级重爬（破坏现有错误路径）；cancelled 键仅作加性标记。
  // F-25：子树获取失败计入 anomalies（+ subtreeFailures 计数），不再静默当叶子——完整性/自愈链路可感知。
  const subtreeFailures = [];
  function partialResult() {
    return { sections, source: endpoint, apiCalls: totalCalls, truncated, cancelled: true, seenUrls, subtreeFailures };
  }
  async function walk(nodes, depth, parentSection) {
    if (stopped()) return true;           // 递归步进检查点：进入子层前
    if (overCap()) { truncated = true; log.warn(`递归护栏：${capped}，停止遍历（已收集 ${sections.length} 个栏目）`); return true; }
    if (depth > maxDepth) return false;
    for (const node of nodes) {
      if (stopped()) return true;         // 步进检查点：本节点 fetchNode 前（请求尚未发起）
      if (overCap()) { truncated = true; log.warn(`递归护栏：${capped}，停止遍历（已收集 ${sections.length} 个栏目）`); return true; }
      const name = node[textField] || node.name || node.title || node.id || '(未命名)';
      const url = node[urlField] || node.url || node.link || node.html_url || '';
      const inlineChildren = childrenField ? node[childrenField] : null;
      let children = Array.isArray(inlineChildren) ? inlineChildren : null;
      const hasMore = Boolean(children && children.length) || Boolean(!children && node[idField]);
      // 无内嵌 children 且深度未满 → 用 ?childParam=<id> 递归调用
      if (!children && node[idField] && depth < maxDepth) {
        try {
          totalCalls++;
          const childData = await fetchNode({ [childParam]: node[idField], ...rootParams });
          children = extractNodes(childData);
        } catch (e) {
          log.warn(`  子节点获取失败 ${name}(${node[idField]}): ${e.message}`);
          children = null;
          subtreeFailures.push({ type: 'subtree_fetch_failed', msg: `子树「${name}」(id=${node[idField]}) 获取失败：${e.message}`, hint: '限流/网络抖动/5xx 耗尽重试，该子树章节缺失，可用补抓重跑' }); // F-25
        }
        // 节点级进度：大树递归可达数万次调用，无进度会被误判为卡死
        if (totalCalls % 20 === 0) {
          log.info(`  递归进度：累计 API 调用 ${totalCalls} 次 / 已收集 ${sections.length} 栏目 / 深度 ${depth}/${maxDepth}`);
        }
      }
      if (stopped()) return true;         // fetchNode 后检查点（R8）：在途请求已自然结束——丢弃本次响应逐层退出，不再发起新调用
      if (Array.isArray(children) && children.length > 0 && depth < maxDepth) {
        const section = { name, url, chapters: [] };
        // 中间节点本身也是有效文档（如锐捷每个分类都有 url 指向飞书文档）
        if (url && registerUrl(url)) section.chapters.push({ name, url });
        sections.push(section);
        if (await walk(children, depth + 1, section)) return true; // 子层协停/触顶 → 沿递归链逐层退出，不再遍历后续兄弟
      } else if (url && registerUrl(url)) {
        let sec = parentSection;
        if (!sec) {
          sec = { name: '文档', url: '', chapters: [] };
          sections.push(sec);
        }
        sec.chapters.push({ name, url });
      }
      // maxDepth 截断信号（§9.2-4 分页完整性）：深度已达上限且节点本可继续展开
      if (hasMore && depth >= maxDepth) truncated = true;
    }
    return false; // 正常遍历完成（非协停）
  }

  if (stopped()) return partialResult();  // 根请求前检查点：cancel 先于 plan 到达时零调用返回
  // A-28①：根请求改为 fetch 前自增（与 walk 内 132-133 行口径统一：计数=发起数而非成功数，
  // 根请求失败/协停中断时已发起的调用如实计入 partialResult.apiCalls 与日志）
  totalCalls++;
  const rootData = await fetchNode(rootParams);
  if (stopped()) return partialResult();  // 根请求后检查点：在途请求已自然结束
  const rootNodes = extractNodes(rootData);
  log.ok(`一级 API 返回 ${rootNodes.length} 个根节点（累计调用 ${totalCalls} 次）`);
  if (await walk(rootNodes, 1, null)) {   // 协停/护栏触顶早退：walk 内已 log.warn，此处带已收集 sections 正常返回
    log.warn(`递归提前结束（${capped ? capped : '协停'}）：已收集 ${sections.length} 个栏目 / 累计 API 调用 ${totalCalls} 次`);
    return partialResult();
  }
  log.ok(`递归完成：${sections.length} 个栏目 / 累计 API 调用 ${totalCalls} 次${truncated ? '（已达 maxDepth 截断）' : ''}${subtreeFailures.length ? `（${subtreeFailures.length} 个子树获取失败）` : ''}`);
  return { sections, source: endpoint, apiCalls: totalCalls, truncated, seenUrls, subtreeFailures };
}

// ===== [plan] single_call：API 直接返回文档正文，单次调用归一化 =====
async function planSingleCall(ctx, api) {
  const rawEndpoint = api.endpoint;
  if (!rawEndpoint) throw new Error('api.endpoint 缺失（LLM 决策缺字段，或 URL 被安全策略移除）'); // 与 planTreeLike 守卫对齐（F-02 配套）
  const endpoint = requireAbsoluteHttpUrl(rawEndpoint, ctx); // A-10：相对/非法端点显式报错（含站点上下文）
  log.step(`API 通道(single_call)：${endpoint}`);
  const r = await ctx.http.get(endpoint, { accept: 'application/json,*/*' });
  let data;
  try { data = JSON.parse(r.html); } catch { throw new Error(`API 请求失败：响应非 JSON（HTTP ${r.status}）`); }
  const docs = normalizeDocs(data);
  log.ok(`API 返回 ${docs.length} 个文档`);

  // 按 section 分栏目
  const groups = new Map();
  for (const d of docs) {
    const sec = d.section || '文档';
    if (!groups.has(sec)) groups.set(sec, []);
    groups.get(sec).push(d);
  }
  const sections = [...groups.entries()].map(([name, list]) => ({
    name, url: endpoint,
    chapters: list.map(d => ({ name: d.title, url: d.url, content: d.content, html: d.html })),
  }));
  return { sections, source: endpoint, apiCalls: 1, truncated: false, seenUrls: new Set() };
}

// ===== [plan] 三种 strategy 分派不变（§4.6 冻结）=====
export async function plan(ctx) {
  const st = stOf(ctx);
  const decision = ctx.decision || {};
  const api = decision.api || {};
  const strategy = decision.strategy || (api.childParam ? 'recursive_tree' : 'single_call');
  log.info(`API 通道策略：${strategy}`);
  let out;
  if (strategy === 'recursive_tree' || strategy === 'direct_url_list') {
    // maxDepth 优先级（F-26）：显式来源标记 maxDepthExplicit=true 优先（显式 5 与代码默认 5 可区分）；
    // 未携带标记的存量路径回退数值哨兵（params.maxDepth ≠ 默认 5 视为显式）> LLM 决策基线（api.maxDepth）> 默认 5
    // ——autoTune 截断加深（params.maxDepth→7/9/…）必须生效，否则修复重抓在同一深度反复截断
    const pMd = Number(ctx.params?.maxDepth) || 0;
    const explicit = ctx.params?.maxDepthExplicit === true || (pMd > 0 && pMd !== 5);
    const maxDepth = explicit ? pMd : (Number(api.maxDepth ?? ctx.params?.maxDepth ?? 5) || 5);
    // direct_url_list 原实现硬编码 1（扁平列表只下一层），LLM 决策的 api.maxDepth 无从表达。
    // 现在只有「显式声明了 api.maxDepth」时才用它；未声明则保持旧的扁平 1 层（向后兼容不变）。
    // 注意不能回退到通用 maxDepth 变量：其默认值是 5，会让所有存量 direct_url_list 目标从 1 层变 5 层。
    const declaredApiDepth = Number(api.maxDepth) > 0 ? Number(api.maxDepth) : 0;
    const effDepth = strategy === 'direct_url_list'
      ? (declaredApiDepth || (explicit ? pMd : 1))
      : maxDepth;
    out = await planTreeLike(ctx, api, effDepth);
  } else {
    out = await planSingleCall(ctx, api);
  }
  st.apiCalls = out.apiCalls;
  st.truncatedByMaxDepth = out.truncated === true;
  st.strategy = strategy;
  st.source = out.source;
  st.subtreeFailures = Array.isArray(out.subtreeFailures) ? out.subtreeFailures : []; // F-25

  // units：有预载正文（content/html）→ inline；仅 url → page（下载阶段抓取）
  const units = [];
  let seq = 0;
  out.sections.forEach((s, si) => {
    s.chapters.forEach((c, ci) => {
      const hasBody = Boolean(c.content || c.html);
      units.push({
        key: `${si + 1}:${ci + 1}:${c.url || c.name}`,
        seq: seq++,
        sectionIdx: si + 1, chapterIdx: ci + 1,
        sectionName: s.name, name: c.name, url: c.url || '',
        kind: hasBody ? 'inline' : 'page',
        raw: hasBody ? { content: c.content || '', html: c.html || '' } : undefined,
      });
    });
  });
  st.chapTotal = units.length;
  st.chapN = units.length;      // chapN 口径=全量章节（与现状逐章自增等价，manifest.chapters=chapN 冻结）
  st.sectionCount = out.sections.length;
  return { source: out.source, strategy, sections: out.sections, units, seenUrls: out.seenUrls, anomalies: st.subtreeFailures };
}

// ===== [storeToc] 00_栏目目录.md 唯一写入方 =====
export async function storeToc(plan, ctx) {
  return writeTocDoc(ctx.sd, {
    siteName: ctx.siteName || siteNameFromSd(ctx.sd),
    source: plan.source,
    channel: 'api',
    sections: plan.sections,
    fetchedAt: ctx.fetchedAt,
  });
}

// ===== [prepare] exists → URL 账本 → forceUrls/forceAll 放行；跳过计数由驱动负责 =====
export async function prepare(unit, ctx) {
  const sdir = ctx.sdirOf(unit.sectionIdx, unit.sectionName);
  const cf = chapterFileName(unit.sectionIdx, unit.chapterIdx, unit.name);
  if (!forcePass(unit, ctx)) {
    if (await exists(join(sdir, cf))) {
      log.dim(`  跳过(幂等) ${cf}`);
      return { action: 'skip', reason: 'exists' };
    }
    if (unit.url && !ctx.ledgerWipe) {
      const ledger = await ledgerOf(ctx);
      if (ledger.has(unit.url)) {
        log.dim(`  跳过(已下载URL) ${unit.name}`);
        return { action: 'skip', reason: 'downloaded_url' };
      }
    }
  }
  return { action: 'run' };
}

// ===== [download] page → ctx.http（treeLike 用 smart 智能抓取，single_call 用静态——现状分派保留）=====
export async function download(unit, ctx) {
  if (unit.kind === 'inline') return { kind: 'text', content: unit.raw?.content || '', html: unit.raw?.html || '' };
  if (!unit.url) return { kind: 'html', html: '' }; // 无 content/html/url 的归一化项：空正文成章（现状写占位符语义）
  const st = stOf(ctx);
  const smart = st.strategy !== 'single_call';
  const page = await ctx.http.get(unit.url, { smart });
  return { kind: 'html', html: page.html, status: page.status, cookieHeader: page.cookieHeader || '', finalUrl: page.finalUrl };
}

// ===== [convert] content 直取（不转换）或 html → turndown（现状口径：dedupeMap 每章独立；F-34：noImages 生效）=====
export async function convert(unit, raw, ctx) {
  const st = stOf(ctx);
  const sdir = ctx.sdirOf(unit.sectionIdx, unit.sectionName);
  const single = st.strategy === 'single_call';
  if (raw.content) return { title: unit.name, markdown: raw.content, images: [] };
  const conv = await convertPage({
    html: raw.html || '',
    url: unit.url || st.source,
    rules: {},
    assetsAbsDir: ctx.assetsDirOf(sdir),
    assetsRel: 'assets',
    dedupeMap: newDedupeMap(),
    noImages: ctx.noImages || ctx.params?.noImages, // F-34：与 siteCrawl 对齐，「仅文本」对 API 通道同样生效
    cookieHeader: raw.cookieHeader || '',
    referer: single ? '' : unit.url, // 现状：treeLike 传 referer、single_call 不传
    fetchImpl: ctx.http?.image,      // §4.8 扩展位：converter 已接通，图片下载自动过限流/超时收口（F-07）
  });
  return { title: unit.name, markdown: conv.markdown || '', images: conv.images || [] };
}

// ===== [store] 写章节 .md（覆盖写）；files/bytes 自计；空正文落占位符（现状文案冻结）=====
export async function store(unit, doc, ctx) {
  const st = stOf(ctx);
  const single = st.strategy === 'single_call';
  const markdown = doc.markdown || (single ? '（API 未返回正文）\n' : '（未抓到正文）\n');
  const sdir = ctx.sdirOf(unit.sectionIdx, unit.sectionName);
  const cf = chapterFileName(unit.sectionIdx, unit.chapterIdx, unit.name);
  await writeChapter(sdir, cf, {
    title: unit.name,
    markdown,
    url: unit.url || st.source, // 现状：single_call 无 url 章节溯源到 endpoint
    channel: 'api',
    fetchedAt: ctx.fetchedAt,
  });
  const p = join(sdir, cf);
  const bytes = (await stat(p)).size;
  st.files++;
  st.bytes += bytes;
  log.progress((unit.seq ?? 0) + 1, st.chapTotal, unit.name);
  return { path: p, bytes };
}

// ===== [record] URL 账本追加（c.url 非空时；inline 无 url 项自然跳过）=====
export async function record(unit, outcome, ctx) {
  if (!unit.url) return;
  const ledger = await ledgerOf(ctx);
  await saveDownloadedUrl(ctx.sd, unit.url, ledger);
}

// ===== [stats] 活对象访问器 =====
export function stats() {
  return statsAccessor();
}

// ===== [finalize] 台账（无阈值异常——现状 api 通道无异常汇总，口径冻结）=====
export function finalize(ctx) {
  const st = stOf(ctx);
  const m = newManifest({
    site: ctx.siteName || siteNameFromSd(ctx.sd),
    source: st.source,
    channel: 'api',
  });
  for (const fu of st.failedUnits) addFailure(m, fu.url, fu.reason);
  const result = bump(m, {
    sections: st.sectionCount ?? 0,
    chapters: st.chapN || st.chapTotal, // 口径冻结：chapters=chapN（全量，apiClient.mjs:192/:261）
    files: st.files,
    bytes: st.bytes,
    failures: st.failures,
  });
  // additive stats（§4.5/§9.2-4 分页完整性校验依赖）
  result.stats = {
    skippedByUrl: st.skippedByUrl, skippedExists: st.skippedExists,
    chapN: st.chapN || st.chapTotal, chapTotal: st.chapTotal,
    apiCalls: st.apiCalls ?? 0, unitsExpected: st.chapTotal,
    truncatedByMaxDepth: st.truncatedByMaxDepth === true,
    subtreeFailures: (st.subtreeFailures || []).length, // F-25：子树获取失败计数（additive）
  };
  // F-25：子树获取失败进 anomalies（响应契约「仅增不删」，仅在存在时新增键）
  if ((st.subtreeFailures || []).length) result.anomalies = [...st.subtreeFailures];
  return result;
}

// ===== 通道导出（§4.6）：stageAdapter 单例 + run 委托引擎驱动 =====
export const stageAdapter = { channel: 'api', plan, storeToc, prepare, download, convert, store, record, stats, finalize };

export async function run(opts = {}) {
  return runStageAdapter(stageAdapter, opts.emit ? opts : { ...opts, emit: cliEmit });
}
