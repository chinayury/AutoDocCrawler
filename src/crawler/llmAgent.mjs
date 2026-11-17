// LLM Agent（用户核心需求：接入大模型自动分析结构 / 联网搜知识库 / 自动生成规则 / 自动选通道）
// 用 OpenAI 兼容 SDK + tool-calling。装两个工具 web_search / head_probe，让 LLM 自主搜索与验证。
// 无 key 时（--no-llm 或未配置）退化为方法论决策树（决策树本身不依赖 LLM，是可观测变量推导的硬约束）。
import OpenAI from 'openai';
import { settings, hasLlm } from '../config/config.mjs';
import { log } from '../core/log.mjs';
import { duckDuckGo, cleanUrl } from './webSearch.mjs';
import { probeUrl } from './recon.mjs';
import { timedFetch, assertPublicUrl, readCapped } from './httpInfra.mjs';
import { channelPromptCatalog, heuristicChannel } from '../channels/registry.mjs';

export function getAgent() {
  if (!hasLlm()) return null;
  try {
    return new OpenAI({ baseURL: settings.llmBaseUrl, apiKey: settings.llmApiKey });
  } catch (e) {
    log.warn(`LLM 客户端初始化失败：${e.message}`);
    return null;
  }
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: '联网搜索可用的关联知识库、文档仓库或 API 文档。返回 [{title,url}]。用于发现目标站的离线件/源码仓库/API 端点。',
      parameters: { type: 'object', properties: { query: { type: 'string', description: '搜索关键词' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'head_probe',
      description: '对候选 URL 做 HTTP HEAD 探测，返回 {status, ok}。用于验证知识库/仓库/API 是否真实可达，避免无效爬取。',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'api_probe',
      description: 'GET 探测候选 API 端点：分析返回 JSON 是否含 trees/children/items 等嵌套数组结构，识别递归参数名候选（nodeToken/parentId/id 等）和叶子 url 字段。用于判断目标站是否为递归 tree API，并自动生成调用规则。',
      parameters: { type: 'object', properties: { url: { type: 'string', description: '完整 API URL（可含查询参数）' } }, required: ['url'] },
    },
  },
];

// ===== api_probe 响应体上限（修复 2026-10-31）=====
// 原先两处 r.json() 全量读取响应体：URL 来自 LLM tool_calls（输入含侦察报告），SSRF 闸只挡内网不挡体量，
// LLM 探到恶意/故障公网端点返回数 GB JSON 即打满进程内存（实测 150MB 响应 RSS +620MB）。经
// httpInfra.readCapped 流式截断：结构分析只需样本节点，8MB 覆盖真实 tree/list 响应绰绰有余。
const MAX_API_PROBE_BYTES = 8 * 1024 * 1024;

// 限量读响应体并解析 JSON：返回 { data } 或 { error }（截断/解析失败都不抛错，由调用方决定降级形态）。
// 解码口径与原 r.json() 一致（始终按 UTF-8）。导出仅为可验证性（测试直测上限行为），调用方仅本文件两处。
export async function readJsonCapped(res, { limit = MAX_API_PROBE_BYTES } = {}) {
  const { buffer, truncated } = await readCapped(res, limit);
  if (truncated) {
    log.dim(`api_probe 响应体超过 ${limit} 字节上限，已截断放弃解析`);
    return { error: `响应体超过 ${limit} 字节上限，已截断` };
  }
  try { return { data: JSON.parse(buffer.toString('utf8')) }; }
  catch (e) { return { error: `JSON 解析失败：${e.message}` }; }
}

// ===== T16④：LLM 调用共用超时包装 =====
// 原先只有 autoTuneParams 有 8s race 超时；decideChannel/runWithTools（healRules、discoverOfficialDocs
// 共用）的每次 create 均无超时上限——LLM 网关挂起（连接建立不响应）时自愈轮每步可阻塞数十分钟，
// 任务表现为卡死且无超时日志可查。抽成共用包装：超时按 settings.requestTimeout（与抓取链路同一配置）。
// 导出仅供单测（T16④ 验收）。
export function withLlmTimeout(promise, { timeoutMs = Number(settings.requestTimeout) > 0 ? Number(settings.requestTimeout) : 20000 } = {}) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), timeoutMs);
      if (typeof t.unref === 'function') t.unref();
    }),
  ]);
}

// 每次 chat.completions.create 的统一入口：套用共用超时包装（超时 resolve null，由调用方按 LLM
// 失败路径降级——decideChannel 退化决策树、runWithTools 返回 error、autoTuneParams 返回 null）。
async function createChatWithTimeout(client, body, { timeoutMs } = {}) {
  return withLlmTimeout(client.chat.completions.create(body), { timeoutMs });
}

// 工具执行器（导出仅供单测，T16⑤ 验收：未知工具显式 error）——decideChannel/runWithTools 消费
export async function execTool(name, args) {
  try {
    if (name === 'web_search') {
      const q = String(args.query || '').trim();
      if (!q) return { error: '空查询' };
      return await duckDuckGo(q);
    }
    if (name === 'head_probe') {
      // LLM 偶尔给带反引号/引号的 URL，强制清洗
      const u = cleanUrl(args.url);
      if (!u || !/^https?:\/\//i.test(u)) return { error: `非法 URL: ${args.url}` };
      const r = await probeUrl(u);
      return { url: r.url, status: r.status, ok: r.ok, contentType: r.contentType };
    }
    if (name === 'api_probe') {
      // 方案2：LLM 自主探测候选 API（含非常规路径如 /searchpro-api/.../list），
      // 分析返回 JSON 是否含 trees/children 等嵌套数组，识别递归参数名。
      // F-39：统一经 timedFetch 收口（SSRF 闸 + 10s 显式超时 + UA），不再裸 fetch（原挂起可达 undici 默认 ~5min）
      const u = cleanUrl(args.url);
      if (!u || !/^https?:\/\//i.test(u)) return { error: `非法 URL: ${args.url}` };
      const r = await timedFetch(u, {
        method: 'GET', accept: 'application/json,*/*', timeout: 10000, redirect: 'follow',
      });
      if (!r.ok) return { url: u, status: r.status, ok: false, error: `HTTP ${r.status}` };
      const ct = r.headers.get('content-type') || '';
      if (!/json/i.test(ct)) return { url: u, status: r.status, ok: true, contentType: ct, isJson: false, note: '非 JSON 返回，可能不是 API 端点' };
      // 修复（2026-10-31）：r.json() → readJsonCapped（带上限），体量攻击不再打满内存
      const parsed = await readJsonCapped(r);
      if (parsed.error) return { url: u, status: r.status, ok: true, isJson: false, note: parsed.error };
      const data = parsed.data;
      // 递归扫描 JSON，找所有含数组节点的字段路径（最多深度 4，避免爆炸）
      const arrayFields = [];
      const seen = new Set();
      function findArrays(obj, path = '$', depth = 0) {
        if (depth > 4) return;
        if (Array.isArray(obj)) {
          if (!seen.has(path) && arrayFields.length < 8) {
            seen.add(path);
            const sample = obj[0];
            arrayFields.push({
              path, length: obj.length,
              firstNodeKeys: sample && typeof sample === 'object' ? Object.keys(sample).slice(0, 12) : null,
              sample,
            });
          }
          obj.slice(0, 2).forEach((item, i) => findArrays(item, `${path}[${i}]`, depth + 1));
        } else if (obj && typeof obj === 'object') {
          for (const [k, v] of Object.entries(obj)) findArrays(v, `${path}.${k}`, depth + 1);
        }
      }
      findArrays(data);
      // 识别递归参数候选：节点对象里疑似"id类/token类/parent类"的字段
      const PARAM_HINTS = ['nodetoken', 'parentid', 'parent_id', 'pid', 'nodeid', 'token', 'id'];
      const firstArrayWithNodes = arrayFields.find(a => Array.isArray(a.firstNodeKeys) && a.firstNodeKeys.length);
      const nodeFields = firstArrayWithNodes?.firstNodeKeys || [];
      const recursionParamCandidates = nodeFields.filter(f =>
        PARAM_HINTS.some(h => f.toLowerCase() === h || f.toLowerCase().includes('token') || f.toLowerCase().includes('parent') || f.toLowerCase() === 'id'));
      const urlFieldCandidates = nodeFields.filter(f => /url|link|href|doc|page/i.test(f));
      const textFieldCandidates = nodeFields.filter(f => /text|name|title|label/i.test(f));

      // 自动探测真正的递归参数：用样本节点的 id 调几个候选参数，看哪个返回非空 children
      // 关键：递归参数名（如 nodeToken）常不在节点字段里，需实际调用验证
      let detectedChildParam = null;
      let detectedChildCount = 0;
      const sampleNode = firstArrayWithNodes?.sample;
      const nodeId = sampleNode?.id || sampleNode?.nodeId || sampleNode?.nodeToken || sampleNode?.pid;
      if (nodeId) {
        const CANDIDATES = ['nodeToken', 'nodeId', 'parentId', 'pid', 'id'];
        for (const cp of CANDIDATES) {
          try {
            const cu = new URL(u);
            cu.searchParams.set(cp, nodeId);
            const cr = await timedFetch(cu.href, { method: 'GET', accept: 'application/json,*/*', timeout: 10000, redirect: 'follow' }); // F-39：同样收口
            if (!cr.ok) continue;
            // 修复（2026-10-31）：同样限量读（原 r.json() 全量）；解析失败/超限按「该候选参数无子节点」跳过
            const parsedChild = await readJsonCapped(cr);
            if (parsedChild.error) continue;
            const cd = parsedChild.data;
            let childCount = 0;
            if (Array.isArray(cd?.data?.trees)) childCount = cd.data.trees.length;
            else if (Array.isArray(cd?.data?.children)) childCount = cd.data.children.length;
            else if (Array.isArray(cd?.data?.items)) childCount = cd.data.items.length;
            else if (Array.isArray(cd?.trees)) childCount = cd.trees.length;
            else if (Array.isArray(cd?.children)) childCount = cd.children.length;
            else if (Array.isArray(cd)) childCount = cd.length;
            if (childCount > 0) {
              detectedChildParam = cp;
              detectedChildCount = childCount;
              break;
            }
          } catch {}
        }
      }
      const finalChildParam = detectedChildParam || (recursionParamCandidates[0] || null);
      return {
        url: u, status: r.status, ok: true, isJson: true,
        arrayFields,
        recursionParamCandidates,
        detectedChildParam,
        detectedChildCount,
        finalChildParam,
        urlFieldCandidates,
        textFieldCandidates,
        sampleNodeKeys: nodeFields,
        hint: arrayFields.length > 0
          ? (finalChildParam
              ? `疑似递归 tree API，建议 strategy=recursive_tree，childParam=${finalChildParam}${detectedChildParam ? `（已验证返回 ${detectedChildCount} 个子节点）` : '（未验证，请LLM确认）'}`
              : '含数组但无明显递归参数，建议 strategy=direct_url_list')
          : '无嵌套数组，可能不是 tree API',
      };
    }
  } catch (e) { return { error: e.message }; }
  // T16⑤：未知工具名不再返回 null（回给 LLM 的 tool 消息内容为字符串 "null"，无纠错信号，模型可能
  // 反复调用同一无效工具直到轮次耗尽）——返回显式 error 消息给模型当轮自行纠正。
  return { error: `未知工具 ${name}（合法工具：web_search|head_probe|api_probe）` };
}

const SYSTEM_PROMPT = `你是文档离线归档的策略专家。基于侦察报告决定用哪条通道归档该文档站点，优先级严格如下：
① 若存在官方 API 可直接取文档 → channel="api"
② 若提供知识库下载（zip/pdf/tarball/epub） → channel="kb"
③ 若存在官方文档源码仓库（github/gitee，可下 tarball） → channel="repo"
④ 否则若站点静态可达 → channel="crawl"
⑤ 需授权/不可达 → channel="gated"（如实标注，不谎报覆盖）
（channel 合法值词表由通道注册表唯一供给：${channelPromptCatalog()}；新增通道注册后本 prompt 自动更新）

流程：
1. 若侦察报告已含 api 候选（recon 探测到端点），跳过 web_search，直接用 api_probe 验证该端点返回 JSON 的嵌套结构 + 识别递归参数名。
2. 仅当侦察报告未发现 api 候选时，才用 web_search 联网搜索关联知识库/文档仓库/API 入口，再用 head_probe 验证可达性。
3. 基于 api_probe 结果自动选择最贴切的 api 子策略：
   - recursive_tree：API 返回含 trees/children 嵌套节点数组，每个节点有 id 但叶子才有 url；需用 ?<childParam>=<nodeId> 递归到叶子收集 url，再下载 url 对应文档页
   - direct_url_list：单次 API 调用即可返回带 url 字段的扁平文档列表，无需递归子调用
   - single_call：API 直接返回文档正文内容（content/markdown/html 字段），无需额外下载
api_probe 返回的 hint 字段会给出建议 strategy 和 childParam 候选，优先采纳。拿到 api_probe 结果后应尽快输出最终决策，不要反复调工具。

最终严格输出 JSON（不要多余文字）：
{
  "channel": "${channelPromptCatalog()}",
  "strategy": "recursive_tree|direct_url_list|single_call（仅 channel=api 时必填，其他通道省略）",
  "reason": "简短中文理由",
  "rules": { "tocContainer": "可选CSS选择器", "content": "正文容器CSS选择器", "strip": ["CSS选择器数组"], "classDepthMap": {"part":0,"chapter":1}, "tagOverrides": {"tag名": "remove|keep|block"} },
  "api": {
    "endpoint": "一级 API URL（必填）",
    "childParam": "递归参数名（如 nodeToken），recursive_tree 必填，其他可省略",
    "idField": "节点 id 字段名（默认 id）",
    "urlField": "叶子节点 url 字段名（默认 url）",
    "textField": "节点显示名字段（默认 text）",
    "childrenField": "节点内嵌子数组字段名（如 trees；若节点本身含 children 则填此字段，脚本直接用内嵌数组；否则留空，脚本用 ?childParam=<id> 递归调用）",
    "maxDepth": 5,
    "rootParams": { "可选：一级调用的固定查询参数，如 {tag:'ts'}" }
  } | null,
  "kb": { "url": "...", "ext": "zip|pdf|tar.gz" } | null,
  "repo": { "repoUrl": "...", "tarballUrl": "...", "branch": "..." } | null
}
rules 仅在 channel=="crawl" 时必填（content 与 strip；tocContainer 可空让脚本启发式）；其他通道 rules 可省略。`;

// 主入口：决策通道（联网搜索 + 规则生成）
export async function decideChannel({ url, reconReport }) {
  const client = getAgent();
  if (!client) {
    log.warn('未配置 LLM key，退化为方法论决策树（不依赖 LLM 的可观测变量推导）');
    return fallbackDecide(url, reconReport);
  }
  log.step('LLM 分析结构 + 联网搜索关联知识库');
  // A-26④：序列化前浅拷贝并截断 html 字段（reconReport.html 为整页 HTML，可达数 MB——序列化全文
  // 再 slice(0,6000) 是先付内存/序列化成本再丢弃；与 healRules（:419）先截断后序列化口径一致）
  const reportForLlm = reconReport && typeof reconReport === 'object'
    ? { ...reconReport, html: typeof reconReport.html === 'string' ? reconReport.html.slice(0, 3000) : reconReport.html }
    : reconReport;
  const user = `目标URL: ${url}\n\n侦察报告:\n${JSON.stringify(reportForLlm, null, 2).slice(0, 6000)}`;
  let msgs = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: user },
  ];
  for (let i = 0; i < 8; i++) {
    let resp;
    try {
      // T16④：每次 create 套用共用超时包装（超时 resolve null → 按调用失败降级决策树）
      resp = await createChatWithTimeout(client, {
        model: settings.llmModel,
        messages: msgs,
        tools: TOOLS,
        tool_choice: 'auto',
        temperature: 0.2,
      });
      if (!resp) throw new Error(`LLM 调用超时（>${Number(settings.requestTimeout) || 20000}ms）`);
    } catch (e) {
      log.warn(`LLM 调用失败：${e.message}，退化为决策树`);
      return fallbackDecide(url, reconReport);
    }
    // P2 修复（2026-10-15 收口三轮）：resp.choices[0] 原来在 try 之外解引用。LLM 提供商返回空
    // choices（内容过滤、region 限制、流式截断等）时 TypeError 穿 try 而出，orchestrator.run 无 catch，
    // 直达 #executeTarget 记为整目标失败——而这里的正确行为是降级到决策树（与 create() 抛错同路径）。
    const choice = resp?.choices?.[0];
    if (!choice || !choice.message) {
      log.warn(`LLM 返回空 choices（finish_reason=${resp?.choices?.[0]?.finish_reason ?? 'n/a'}），退化为决策树`);
      return fallbackDecide(url, reconReport);
    }
    const msg = choice.message;
    msgs.push(msg);
    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      const d = ensureApiStrategy(parseDecision(msg.content));
      await sanitizeDecisionUrls(d); // F-02：决策产出 URL 过 SSRF 闸
      if (d.channel === 'api') log.info(`API 子策略：strategy=${d.strategy}`);
      log.ok(`LLM 决策：channel=${d.channel}（${d.reason || ''}）`);
      return d;
    }
    for (const tc of msg.tool_calls) {
      let args = {};
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch {}
      log.dim(`  LLM 调工具 ${tc.function.name}(${JSON.stringify(args)})`);
      const result = await execTool(tc.function.name, args);
      msgs.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 3000) });
    }
  }
  log.warn('LLM 工具调用轮次耗尽，退化为决策树');
  return fallbackDecide(url, reconReport);
}

function parseDecision(content) {
  if (!content) return { channel: 'crawl', reason: '空响应' };
  const m = content.match(/\{[\s\S]*\}/);
  if (!m) return { channel: 'crawl', reason: '未解析到JSON' };
  try { return JSON.parse(m[0]); } catch { return { channel: 'crawl', reason: 'JSON解析失败' }; }
}

// 无 LLM 退化：方法论决策树（2.⑤ 的可观测变量推导，与 LLM 无关）——唯一实现迁入 channels/registry.heuristicChannel（F-17）
function fallbackDecide(url, r) {
  return heuristicChannel(r);
}

// F-02 采集侧：LLM 决策产出的 endpoint/kb.url/repoUrl/tarballUrl 过 SSRF 闸（与 fetch 触点同一校验面）。
// 命中即移除该字段并 log.warn；通道执行体随后以「字段缺失」显式报错（kb/repo.plan 有守卫，
// api 由 planTreeLike 的 endpoint 缺失检查抛错）→ orchestrator 走既有降级语义。
async function sanitizeDecisionUrls(d) {
  if (!d || typeof d !== 'object') return d;
  const checks = [
    ['api', 'endpoint', d.api?.endpoint],
    ['kb', 'url', d.kb?.url],
    ['repo', 'repoUrl', d.repo?.repoUrl],
    ['repo', 'tarballUrl', d.repo?.tarballUrl],
  ];
  for (const [section, key, value] of checks) {
    if (!value || typeof value !== 'string' || !/^https?:\/\//i.test(value)) continue;
    try {
      await assertPublicUrl(value);
    } catch (e) {
      log.warn(`决策 ${section}.${key} 被安全策略拒绝，已移除：${e.message}`);
      delete d[section][key];
    }
  }
  return d;
}

// 兜底：LLM 输出 channel=api 但漏了 strategy 时补默认
function ensureApiStrategy(d) {
  if (d.channel === 'api' && !d.strategy) {
    d.strategy = d.api?.childParam ? 'recursive_tree' : 'single_call';
  }
  return d;
}

// ===== 通用 tool-calling 执行器 =====
async function runWithTools({ system, user, tools = TOOLS, maxRounds = 6 }) {
  const client = getAgent();
  if (!client) return { client: null, final: null };
  const msgs = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  for (let i = 0; i < maxRounds; i++) {
    let resp;
    try {
      // T16④：每次 create 套用共用超时包装（超时按 settings.requestTimeout；healRules/discoverOfficialDocs
      // 经 runWithTools 共享本入口，LLM 网关挂起不再阻塞数十分钟）
      resp = await createChatWithTimeout(client, {
        model: settings.llmModel, messages: msgs, tools, tool_choice: 'auto', temperature: 0.2,
      });
      if (!resp) throw new Error(`LLM 调用超时（>${Number(settings.requestTimeout) || 20000}ms）`);
    } catch (e) {
      log.warn(`LLM 调用失败：${e.message}`);
      return { client, final: null, error: e.message };
    }
    // P2 修复（2026-10-15 收口三轮）：同 decideChannel——空 choices 不得在 try 外解引用
    const choice = resp?.choices?.[0];
    if (!choice || !choice.message) {
      log.warn(`LLM 返回空 choices（finish_reason=${resp?.choices?.[0]?.finish_reason ?? 'n/a'}）`);
      return { client, final: null, error: 'llm_empty_choices' };
    }
    const msg = choice.message;
    msgs.push(msg);
    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      return { client, final: msg.content };
    }
    for (const tc of msg.tool_calls) {
      let args = {};
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch {}
      log.dim(`  LLM 调工具 ${tc.function.name}(${JSON.stringify(args)})`);
      const result = await execTool(tc.function.name, args);
      msgs.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result).slice(0, 4000) });
    }
  }
  return { client, final: null, error: '工具调用轮次耗尽' };
}

// ===== 能力1：官网文档发现（用户需求：输入关键词 → 自主搜索官网文档）=====
const DISCOVER_SYS = `你是官网文档发现助手。用户给出产品关键词（如"GLM 文档"、"PostgreSQL 文档"），你必须找到该产品**官方网站的文档入口**，禁止返回第三方/博客/镜像站。
流程：
1. 先识别产品名（去掉"文档/指南"等后缀）与最可能的官网域名。
2. 调用 web_search 搜索，查询词建议形如 "<产品名> 官方文档 site:<官网域名>" 或 "<产品名> documentation"。
3. 对候选 URL 调用 head_probe 验证 HTTP 可达（status 2xx/3xx 为 ok）。
4. 排除 github 第三方镜像、博客、问答站，只保留官方域名下的文档入口。
最终严格输出 JSON：
{ "product": "产品名", "officialDomain": "官网域名", "docsUrl": "官方文档入口URL(必须经head_probe验证ok)", "reason": "简短中文" }
若多次搜索均找不到官方文档入口，docsUrl 设为 null 并在 reason 说明。`;

export async function discoverOfficialDocs(keyword) {
  const client = getAgent();
  if (!client) {
    log.warn('未配置 LLM key，无法自主发现官网文档（请配置 LLM 或直接传 URL）');
    return { product: keyword, officialDomain: '', docsUrl: null, reason: '无 LLM key 无法发现' };
  }
  log.step(`自主发现官网文档："${keyword}"`);
  const { final } = await runWithTools({ system: DISCOVER_SYS, user: `产品关键词：${keyword}` });
  if (!final) return { product: keyword, officialDomain: '', docsUrl: null, reason: 'LLM 未返回结果' };
  const m = final.match(/\{[\s\S]*\}/);
  if (!m) return { product: keyword, officialDomain: '', docsUrl: null, reason: '未解析到JSON' };
  try {
    const d = JSON.parse(m[0]);
    if (d.docsUrl) log.ok(`发现官方文档入口：${d.docsUrl}（产品=${d.product}，域名=${d.officialDomain}）`);
    else log.warn(`未找到官方文档入口：${d.reason}`);
    return d;
  } catch { return { product: keyword, officialDomain: '', docsUrl: null, reason: 'JSON解析失败' }; }
}

// ===== 能力2：规则自愈（用户需求：卡住时调用大模型动态修改规则）=====
const HEAL_SYS = `你是爬虫自愈专家。抓取过程中检测到异常，请根据上下文给出修复方案。
异常类型含义：
- empty_toc / no_chapters：目录抽取为空，通常是 tocContainer 选择器错误，或该站用 JS 渲染目录需浏览器（needsBrowser:true）
- empty_content：大量章节正文为空，通常是 content 正文容器选择器错误，或 strip 过度清理
- http_403：站点反爬识别脚本 UA，建议 needsBrowser:true 或换 UA
- http_404：目录链接大量失效，可能文档入口版本不对，建议换 docsUrl
- high_failure：页面结构变化，需调整 rules

最终严格输出 JSON：
{ "action": "retry" | "switch_channel" | "abort",
  "channel": "action=switch_channel 时必填：目标通道名（api|kb|repo|crawl）",
  "rules": { "tocContainer":"...", "content":"...", "strip":["..."], "classDepthMap":{} },
  "needsBrowser": true|false,
  "newDocsUrl": "可选，若http_404需换入口",
  "reason": "简短中文说明" }
action=retry 表示用修正后的 rules 重跑；switch_channel 表示应改走其他通道（channel 必填，下一轮生效）；abort 表示无法修复。
rules 中只填写你确定的选择器，不确定的字段可省略（留空让脚本启发式探测）。`;

export async function healRules({ url, phase, htmlSnippet, currentRules, error, anomalies }) {
  const client = getAgent();
  if (!client) {
    // 无 LLM 时的启发式自愈：403→开浏览器；空目录→换 tocContainer 候选
    log.warn('无 LLM key，使用启发式自愈');
    return heuristicHeal({ phase, anomalies, currentRules });
  }
  log.step(`LLM 自愈（异常阶段=${phase}）`);
  const ctx = JSON.stringify({
    url, phase, error, anomalies,
    currentRules: currentRules || {},
    htmlSnippet: (htmlSnippet || '').slice(0, 3000),
  }, null, 2);
  const { final } = await runWithTools({ system: HEAL_SYS, user: ctx });
  if (!final) return heuristicHeal({ phase, anomalies, currentRules });
  const m = final.match(/\{[\s\S]*\}/);
  if (!m) return heuristicHeal({ phase, anomalies, currentRules });
  try {
    const d = JSON.parse(m[0]);
    log.info(`自愈方案：action=${d.action}（${d.reason || ''}）`);
    return d;
  } catch { return heuristicHeal({ phase, anomalies, currentRules }); }
}

// 无 LLM 时的启发式自愈（保底，避免完全卡死）
function heuristicHeal({ phase, anomalies = [], currentRules = {} }) {
  const rules = { ...currentRules };
  const types = anomalies.map(a => a.type);
  if (types.includes('http_403')) return { action: 'retry', rules, needsBrowser: true, reason: '启发式：403→开浏览器' };
  if (types.includes('empty_toc') || types.includes('no_chapters')) {
    // 轮换 tocContainer 候选
    const candidates = ['nav.toc', '.toc', '#toc', '.sidebar', '#docs-toc', '.docs-toc', 'nav', 'body'];
    const cur = currentRules.tocContainer;
    const next = candidates[(candidates.indexOf(cur) + 1) % candidates.length];
    return { action: 'retry', rules: { ...rules, tocContainer: next }, needsBrowser: false, reason: `启发式：目录空→换 tocContainer=${next}` };
  }
  if (types.includes('empty_content')) {
    return { action: 'retry', rules: { ...rules, content: 'article', strip: [] }, needsBrowser: false, reason: '启发式：正文空→content=article, strip=[]' };
  }
  return { action: 'abort', rules, reason: '启发式：无法自愈' };
}

// ===== 能力3：参数自优调（R7 契约缺口补齐）：任务收敛后按统计摘要给出安全边界内的参数微调建议 =====
// 消费方：manager #autoTune（目标收敛且存在失败/异常/截断信号时调用；建议写入目标 params 作为下次
// resume/refetch 的调整基础）。候选键与安全边界冻结（越界值钳制、未知键丢弃）；无 key/解析失败返回 null，绝不抛错。
const AUTOTUNE_SYS = `你是爬虫参数调优专家。根据任务统计摘要（失败数/403/404/空正文/截断/完整性未过原因/当前参数），只输出一个 JSON 对象（不要多余文字，不要调用任何工具）：
{ "params": { "concurrency": 整数, "retries": 整数, "ratePerMinute": 整数, "maxDepth": 整数, "batchSize": 整数 }, "reason": "简短中文理由" }
安全边界（越界值会被钳制）：concurrency 1-8、retries 0-5、ratePerMinute 60-1200、maxDepth 3-10、batchSize 50-500。
只输出对当前问题有帮助的键（不必全给，可为空对象）；无建议时 params 输出 {} 并在 reason 说明。`;

// 候选键白名单与安全边界（manager 消费前已由本函数钳制，二次防御）
const AUTOTUNE_BOUNDS = {
  concurrency: [1, 8],
  retries: [0, 5],
  ratePerMinute: [60, 1200],
  maxDepth: [3, 10],
  batchSize: [50, 500],
};

/**
 * 参数自优调（R7）：单次 LLM 调用，输出安全边界内的参数建议。
 * @param {object} stats 任务统计摘要（manager 构造）：{ url, channel, strategy, sections, chapters, files,
 *   failures, http403, http404, emptyContents, truncated, integrityReasons, currentParams [, error] }
 * @returns {Promise<{ params: Record<'concurrency'|'retries'|'ratePerMinute'|'maxDepth'|'batchSize', number>, reason: string } | null>}
 *   null = 无 LLM key / stats 非法 / LLM 调用失败或超时 / 响应不含可解析 JSON / 无有效键且无理由。
 *   响应逐键钳制到安全边界（整数化），未知键与非数值丢弃；任何分支不抛错。
 */
export async function autoTuneParams(stats) {
  try {
    if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return null;
    const client = getAgent(); // 复用本文件 hasLlm/配置判断：无 key（或客户端初始化失败）→ null
    if (!client) return null;
    const user = `任务统计摘要：\n${JSON.stringify(stats, null, 2).slice(0, 4000)}`;
    // T16④：改用共用超时包装（保持原 8s 上限语义不变——manager 外层另有 10s 竞速）
    const resp = await withLlmTimeout(client.chat.completions.create({
      model: settings.llmModel,
      messages: [
        { role: 'system', content: AUTOTUNE_SYS },
        { role: 'user', content: user },
      ],
      temperature: 0.2,
    }), { timeoutMs: 8000 });
    const content = resp?.choices?.[0]?.message?.content;
    const m = typeof content === 'string' ? content.match(/\{[\s\S]*\}/) : null;
    if (!m) return null; // 未解析到 JSON
    let d;
    try { d = JSON.parse(m[0]); } catch { return null; } // JSON 解析失败
    const src = d && typeof d === 'object' && d.params && typeof d.params === 'object' && !Array.isArray(d.params) ? d.params : d;
    const params = {};
    for (const [k, [lo, hi]] of Object.entries(AUTOTUNE_BOUNDS)) {
      const v = Number(src?.[k]);
      if (!Number.isFinite(v)) continue; // 非数值：丢弃该键
      params[k] = Math.min(hi, Math.max(lo, Math.round(v))); // 逐键钳制到安全边界（整数化）
    }
    const reason = d && typeof d.reason === 'string' ? d.reason : '';
    if (!Object.keys(params).length) return reason ? { params: {}, reason } : null; // 无有效键：有理由则如实带空建议
    return { params, reason };
  } catch {
    return null; // 绝不抛错（静默降级）
  }
}
