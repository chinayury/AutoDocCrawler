// 完整性校验（模块③ integrity）：五类校验（记录条数/关键字段空值/内容截断/分页完整性/时间范围完整性）
// 契约：docs/upgrade-spec.md §4.9 / §9.2（判定公式逐条对应，代码内以 [1a][1b][1c]… 标注）。
// 本模块只读 fs + 传参，不写库不跑通道；report 由调用方落 task_targets.integrity_json：
//   - manager 在目标终态（done）后调用并落库（② 职责）
//   - planResume 对 integrity 为 NULL 的存量 done 目标现场补跑并回写（reconcile.mjs，③ 职责）
// 仅五类全过的 done 目标才允许被 resume 跳过（§8.2 判定表）；未过的只对缺失部分生成补抓计划（§9.4）。
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

// 校验类型词表（§4.9 冻结导出；P15 并列新增 content_fidelity——运行时转换保真门禁的类型位，
// 由 pipeline 在 convert→store 之间挂接产出（checkTarget 五类校验不重跑该检查：产物目录无源 HTML 可比））
export const CHECK_TYPES = ['record_count', 'required_fields', 'content_truncation', 'pagination', 'time_range', 'content_fidelity'];

// ===== P15 HTML→Markdown 转换保真校验（borrow:ownwords verify.js：verify 与 convert 分离）=====
// 独立纯函数：与 converter.mjs 不共享任何实现（互相纠错——转换器改坏时本模块按独立口径报警）。
// 输入源 HTML 与产物 markdown 两个字符串，输出分级报告 { level: 'ok'|'warn'|'error', ok, reasons, checks }：
//   ① 纯文本字数损失率（>15% ERROR、>5% WARN，ownwords verify.js 分级口径）；
//   ② fenced 代码块数 vs 源 HTML <pre> 数守恒（源有 pre 而产物零 fenced → 计入报警）；
//   ③ GFM 表格数 vs <table> 数守恒（同上）。
// 消费方 pipeline.runStages：convert 后、store 前挂接；超阈值记事件/计数，不阻断整任务、不改写产物。
// 导出仅供单测（tests/unit-integrity-fidelity.mjs）与 pipeline 挂接。
export const FIDELITY_TEXT_LOSS_WARN = 0.05;
export const FIDELITY_TEXT_LOSS_ERROR = 0.15;

// 源 HTML 纯文本：剥 script/style/noscript/template 与注释后剥全部标签，HTML 实体还原，折叠空白
export function htmlPlainText(html) {
  return String(html ?? '')
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// markdown 纯文本：剥围栏代码块体（保内文按 ownwords 口径仅计可见文本域近似）、行内代码记号、
// 图片/链接语法、表格分隔行、标题/引用/列表标记与强调记号后折叠空白（长度近似口径，非渲染等价）
export function markdownPlainText(md) {
  return String(md ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*\|[\s:|-]+\|\s*$/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// fenced 代码块计数：按开栏/闭栏成对扫描（``` 与 ~~~ 各自配对；闭栏须同字符且长度 ≥ 开栏——CommonMark
// 围栏长度语义，长围栏包裹的内层 ``` 不得提前闭栏）
export function countFencedBlocks(md) {
  let count = 0, inFence = false, mark = '', markLen = 0;
  for (const line of String(md ?? '').split(/\r?\n/)) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (!m) continue;
    if (!inFence) { inFence = true; mark = m[1][0]; markLen = m[1].length; count++; }
    else if (m[1][0] === mark && m[1].length >= markLen) { inFence = false; mark = ''; markLen = 0; }
  }
  return count;
}

// GFM 表格计数：分隔行（仅 | : - 空白构成且含 -）且前一行含 | → 计一个表
export function countGfmTables(md) {
  const lines = String(md ?? '').split(/\r?\n/);
  let count = 0;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.includes('|') && l.includes('-') && /^\s*\|?[\s:|-]+\|?\s*$/.test(l) && lines[i - 1].includes('|')) count++;
  }
  return count;
}

// 转换保真分级校验主入口：入参缺源/缺产物（非页面类通道、空 403/404 体）返回 null（调用方零动作）
export function checkContentFidelity({ html, markdown } = {}) {
  if (typeof html !== 'string' || !html.trim() || typeof markdown !== 'string' || !markdown.trim()) return null;
  const checks = [];
  const reasons = [];
  let level = 'ok';
  // ① 纯文本字数损失率
  const srcLen = [...htmlPlainText(html)].length;
  const outLen = [...markdownPlainText(markdown)].length;
  if (srcLen > 0) {
    const loss = Math.max(0, (srcLen - outLen) / srcLen);
    if (loss > FIDELITY_TEXT_LOSS_ERROR) {
      level = 'error';
      reasons.push(`纯文本字数损失 ${(loss * 100).toFixed(1)}%（源 ${srcLen} → 产物 ${outLen}，>15% 阈值）`);
    } else if (loss > FIDELITY_TEXT_LOSS_WARN) {
      level = level === 'error' ? 'error' : 'warn';
      reasons.push(`纯文本字数损失 ${(loss * 100).toFixed(1)}%（源 ${srcLen} → 产物 ${outLen}，>5% 阈值）`);
    }
    checks.push({ item: 'text_loss', ok: level === 'ok', srcLen, outLen, loss: Number(loss.toFixed(4)) });
  }
  // ② fenced 代码块 vs <pre> 守恒
  const preCount = (String(html).match(/<pre[\s>]/gi) || []).length;
  const fenceCount = countFencedBlocks(markdown);
  if (preCount > 0 && fenceCount === 0) {
    if (level === 'ok') level = 'warn';
    reasons.push(`fenced 代码块不守恒：源 <pre> ${preCount} 个，产物 fenced 0 个`);
    checks.push({ item: 'code_blocks', ok: false, preCount, fenceCount });
  } else {
    checks.push({ item: 'code_blocks', ok: true, preCount, fenceCount });
  }
  // ③ GFM 表格 vs <table> 守恒
  const tableCount = (String(html).match(/<table[\s>]/gi) || []).length;
  const mdTableCount = countGfmTables(markdown);
  if (tableCount > 0 && mdTableCount === 0) {
    if (level === 'ok') level = 'warn';
    reasons.push(`GFM 表格不守恒：源 <table> ${tableCount} 个，产物 GFM 表格 0 个`);
    checks.push({ item: 'tables', ok: false, tableCount, mdTableCount });
  } else {
    checks.push({ item: 'tables', ok: true, tableCount, mdTableCount });
  }
  return { level, ok: level === 'ok', reasons, checks };
}

// 目录文档文件名（唯一写入方 = base.writeTocDoc，§4.5）
const TOC_DOC = '00_栏目目录.md';
// 通道写入的占位正文串（apiClient 通道占位形态），与空正文一并计入空正文率（§9.2-3a）
const PLACEHOLDERS = ['（未抓到正文）', '（API 未返回正文）'];

// ===== maxDepth 截断自愈常量（确定性自愈第一层，掐断「截断 → 补抓仍同深度 → 再截断」的 resume 无限循环）=====
// 深树站点（如锐捷 feishu 文档树）maxDepth=5 抓取截断 → integrity 失败 → resume 重新入队仍用原深度 → 再截断 → 死循环。
// 自愈：截断类失败 → 补抓计划注入加深后的 params.maxDepth（每轮 +2）；已达上限仍截断 → 该项检查警示通过。
export const MAXDEPTH_BASE = 5;  // 未显式配置时的基准值（与 CODE_DEFAULTS.maxDepth / apiClient 兜底一致）
export const MAXDEPTH_CAP = 10;  // 自动加深上限：已达上限仍截断 → 警示通过，不再自动重抓
const MAXDEPTH_STEP = 2;         // 每轮加深步长

// ===== store 动态加载：仅校验 1c（任务层 progress 与各目标 status 计数一致性）需要目标清单 =====
// ① 未就绪 / DB 不可用 → 抛错由调用处捕获，降级 not_available，绝不阻塞校验主流程（§15-R3）
let storeImpl = null;
async function loadStore() {
  if (storeImpl) return storeImpl;
  const mod = await import('../db/store.mjs');
  storeImpl = mod;
  return mod;
}

// ===== 内部工具（导出仅供同模块 reconcile.mjs 复用，非 §4.9 契约面）=====

// 行字段兼容读取：store 行可能驼峰也可能下划线（target.outputDir / target.output_dir）
export function pick(o, ...ks) {
  if (!o || typeof o !== 'object') return undefined;
  for (const k of ks) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
}

// 任意值 → 对象 | null：兼容 store 返回已解析对象 / JSON 字符串 / 空值（params_json/result_json/integrity_json）
export function asObj(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  if (typeof v === 'string') {
    try { const p = JSON.parse(v); return p && typeof p === 'object' ? p : null; } catch { return null; }
  }
  return null;
}

// 目标行清单 → 现场合成 progress 视图（F-18 口径唯一出处）：
// total 只按 DB 行计（合成 skipped 条目无行不入对照）、canceled 计入 skipped（与 manager #touchProgress 的
// progress_json 口径对齐）。manager #runIntegrity 与 reconcile.recheckTarget 均以本视图传入 checkTarget 的 [1c]，
// 消除「progress_json（含合成/取消口径） vs 现场行计数」两套口径互相对照导致的误判 forceAll。
export function synthesizeProgress(rows) {
  const c = { total: 0, done: 0, failed: 0, skipped: 0, running: 0 };
  for (const r of (Array.isArray(rows) ? rows : [])) {
    c.total++;
    if (r.status === 'done') c.done++;
    else if (r.status === 'failed') c.failed++;
    else if (r.status === 'skipped' || r.status === 'canceled') c.skipped++;
    else if (r.status === 'running') c.running++;
  }
  return c;
}

function num(v, d) {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : d;
}

// 解析 naming.fm 生成的 front-matter（fm 格式固定：---\nkey: "value"\n---\n\n）
// 返回 { fields, body, fmLen }；无 fm（如 repo 通道原样复制件）返回 null
function parseFm(content) {
  if (typeof content !== 'string' || !content.startsWith('---')) return null;
  const end = content.indexOf('\n---', 3);
  if (end < 0) return null;
  const fields = {};
  for (const line of content.slice(3, end).split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_]+):\s*"(.*)"\s*$/);
    if (m) fields[m[1]] = m[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return { fields, body: content.slice(end + 4).replace(/^\r?\n/, ''), fmLen: end + 4 };
}

// 递归收集参与校验的章节 .md（countMarkdown 与 content_truncation 共用遍历口径）
// 排除：'_' 前缀文件/目录（_manifest/_task/_src/_kb）、.downloaded-urls.*、assets/ 目录（§4.9）
// 契约决策（已收口）：完整性期望公式只统计章节 .md，目录文档 00_栏目目录.md（TOC_DOC）不计入——
// 计入会使 4 章 fixture 期望偏差 25% > 10% 阈值而误报。原 spec §4.9 过程档已随 v0.1.0 基线重置归档；
// 本排除在 walkDocs 显式实现，行为由 fixture e2e（产物含栏目目录且完整性通过）与
// unit-sitecrawl-a 的 countMarkdown 断言钉住。
async function walkDocs(dir, acc = []) {
  let ents;
  try { ents = await readdir(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) {
    if (e.name.startsWith('_') || e.name.startsWith('.downloaded-urls')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'assets') continue;
      await walkDocs(p, acc);
    } else if (e.name.toLowerCase().endsWith('.md') && e.name !== TOC_DOC) {
      acc.push({ path: p, name: e.name });
    }
  }
  return acc;
}

// ③ 自带遍历器（契约 §4.9）：递归计数章节 .md；不复用 manifest.countDir（全量口径含 assets，且被 bench 冻结）
export async function countMarkdown(targetDir) {
  return (await walkDocs(targetDir || '')).length;
}

// 账本唯一 URL 集合（新旧两种格式合并读，与 §4.7 升级后的 base.loadDownloadedUrls 语义一致）；
// 坏档正则兜底提取 https URL；返回 { urls:Set, found:boolean, newestMs:number }（newestMs 供 5b 年龄校验）
async function readLedgerUrls(targetDir) {
  const urls = new Set();
  let found = false, newestMs = 0;
  async function scan(dir) {
    let ents;
    try { ents = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'assets' && !e.name.startsWith('_')) await scan(p);
        continue;
      }
      if (e.name !== '.downloaded-urls.json' && e.name !== '.downloaded-urls.jsonl') continue;
      found = true;
      try { newestMs = Math.max(newestMs, (await stat(p)).mtimeMs); } catch { /* mtime 不可得忽略 */ }
      try {
        const raw = await readFile(p, 'utf8');
        if (e.name.endsWith('.jsonl')) {
          for (const line of raw.split(/\r?\n/)) { const s = line.trim(); if (s) urls.add(s); } // 坏行跳过不致命
        } else {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) for (const u of arr) if (u) urls.add(String(u));
        }
      } catch {
        // 旧 JSON 坏档（崩溃截断）：降级正则提取字符串字面量（对齐 §4.7 容忍语义），仍救不回则按缺失计数
        try {
          const raw2 = await readFile(p, 'utf8');
          for (const m of raw2.matchAll(/"(https?:\/\/[^"]+)"/g)) urls.add(m[1]);
        } catch { /* 文件彻底不可读，按账本缺失处理 */ }
      }
    }
  }
  await scan(targetDir || '');
  return { urls, found, newestMs };
}

// 读各 siteDir 目录文档的章节声明（base.writeTocDoc 末行合计行「**合计**：N 栏目，M 章节。」）
// 返回章节数；无目录文档/解析失败返回 null
async function readTocDeclared(targetDir) {
  let ents;
  try { ents = await readdir(targetDir || '', { withFileTypes: true }); } catch { return null; }
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('_')) continue;
    try {
      const raw = await readFile(join(targetDir, e.name, TOC_DOC), 'utf8');
      const m = raw.match(/\*\*合计\*\*：\s*(\d+)\s*栏目[，,]\s*(\d+)\s*章节/);
      if (m) return parseInt(m[2], 10);
    } catch { /* 该子目录无目录文档，继续 */ }
  }
  return null;
}

// 每栏目抽样：各 siteDir 下每个栏目目录的字典序首个 .md（§9.2-2 抽样 front-matter source）
async function firstMdPerSection(targetDir) {
  const out = [];
  let sites;
  try { sites = await readdir(targetDir || '', { withFileTypes: true }); } catch { return out; }
  for (const site of sites) {
    if (!site.isDirectory() || site.name.startsWith('_')) continue;
    let secs;
    try { secs = await readdir(join(targetDir, site.name), { withFileTypes: true }); } catch { continue; }
    for (const sec of secs) {
      if (!sec.isDirectory() || sec.name.startsWith('_') || sec.name === 'assets') continue;
      const sdir = join(targetDir, site.name, sec.name);
      let files = [];
      try { files = (await readdir(sdir)).filter(n => n.toLowerCase().endsWith('.md')).sort(); } catch { continue; }
      if (files.length) out.push({ section: `${site.name}/${sec.name}`, file: join(sdir, files[0]) });
    }
  }
  return out;
}

// manifest.failedUrls 精确清单：元素为 {url,reason,at}（StageAdapter finalize 经 manifest.addFailure 固化）或 string
function failedUrlList(m) {
  const arr = m && Array.isArray(m.failedUrls) ? m.failedUrls : [];
  const out = [];
  for (const it of arr) {
    const u = typeof it === 'string' ? it : (it && typeof it === 'object' ? it.url : null);
    if (u) out.push(String(u));
  }
  return [...new Set(out)];
}

// ===== 契约导出 =====

/**
 * 对单目标做五类完整性校验（§9.2 公式，判定全部基于已有产物，不重新抓取）。
 * @param {{ target?: object, task?: object, manifest?: object, targetDir?: string, params?: object }} arg
 *   target=task_targets 行；task=tasks 行（1c 需要 progress、5a 需要 startedAt/finishedAt）；
 *   manifest=result_json 解析后；targetDir=目标产物目录（缺省回落 target.outputDir）；params=解析后的 Params
 * @returns {Promise<{passed:boolean, pass:boolean, checks:Array<{type,ok,detail}>, reasons:string[], missing:string[], warnings?:string[], plan?:RepairPlan, autoTuned?:{maxDepthFrom:number,maxDepthTo:number}}>}
 *   passed/pass 等值（pass 为别名，兼容调用方措辞；spec 权威字段为 passed）；
 *   missing=精确缺失 URL 清单（forceAll 时无精确清单 → 空数组）；checks 每类恰一条，detail 汇总各子项；
 *   warnings=警示通过类提示（additive，如 maxDepth 已达上限仍截断）；autoTuned=截断自动加深审计标记（additive）
 */
export async function checkTarget({ target, task, manifest, targetDir, params } = {}) {
  const checks = [];
  const warnings = []; // 警示通过类提示（不判失败，如「已达 maxDepth 上限仍截断」）；additive 字段 report.warnings
  const add = (type, ok, detail) => checks.push({ type, ok: !!ok, detail: String(detail || '') });
  const m = manifest && typeof manifest === 'object' ? manifest : null;
  const stats = m && m.stats && typeof m.stats === 'object' ? m.stats : null;
  const failedUrls = failedUrlList(m);
  // T09：failedUrls 截断补偿——m.truncatedFailures > 0 时清单不再是完整失败集，期望公式改用
  // 「清单内 + 截断计数」（与 m.failures 总数口径对齐），防大失败站点 [1a]/[1b] 误报偏差
  const totalFailures = Math.max(failedUrls.length + (Number(m?.truncatedFailures) || 0), Number(m?.failures) || 0);
  const dir = targetDir || pick(target, 'outputDir', 'output_dir') || '';
  const channel = String((m && m.channel) || pick(target, 'channel') || '');
  // 账本惰性读一次（1b 与 4 共用）
  let ledgerCache = null;
  const getLedger = async () => (ledgerCache ||= await readLedgerUrls(dir));

  // ===== 1. record_count 记录条数 vs 目录期望（§9.2-1）=====
  {
    const subs = [];
    // [1a] 期望落盘 .md 数 = chapTotal − skippedByUrl − failedUrls.length：
    //      skippedByUrl=账本幂等跳过无落盘文件（不计为缺失）；exists/复制跳过的文件本就在盘上由遍历计入故不减；
    //      kb/repo 无 URL 账本跳过，公式自然退化正确（§9.2-1a）
    if (stats && typeof stats.chapTotal === 'number') {
      const expected = Math.max(0, stats.chapTotal - (typeof stats.skippedByUrl === 'number' ? stats.skippedByUrl : 0) - totalFailures);
      const actual = await countMarkdown(dir);
      if (expected === 0) {
        subs.push({ ok: actual === 0, detail: actual === 0 ? '期望落盘 0，实落盘 0' : `期望落盘 0，实落盘 .md ${actual}` });
      } else {
        const dev = (actual - expected) / expected;
        subs.push({
          ok: Math.abs(dev) <= 0.1,
          detail: `章节声明 ${stats.chapTotal}，落盘 .md ${actual}（期望 ${expected}，${dev >= 0 ? '+' : ''}${(dev * 100).toFixed(1)}%）`,
        });
      }
    } else {
      subs.push({ ok: true, detail: '[1a] manifest.stats 缺失（旧任务），not_available' }); // 防存量任务误报
    }
    // [1d] borrow:E3/A-21 双面校验：计划期期望落盘数（siteCrawl finalize 的 stats.expectedFiles=units.length）
    // 低成本子检查——countMarkdown ≥ expectedFiles − failures。命中缺口追加 missing_output 异常标签
    //（喂现有 autoTune integrityReasons 与补抓计划；旧产物无该字段 → not_available 不误报）。
    // 与 [1a] 互补：[1a] 看落盘 .md 对「声明−跳过−失败」的偏差，[1d] 直接盯「下载成功却没写上盘」的缺口。
    if (stats && typeof stats.expectedFiles === 'number' && stats.expectedFiles > 0) {
      const failuresN = typeof m?.failures === 'number' ? m.failures : 0;
      const floorN = Math.max(0, stats.expectedFiles - failuresN);
      const actualN = await countMarkdown(dir);
      if (actualN >= floorN) {
        subs.push({ ok: true, detail: `[1d] expectedFiles 缺口检查通过（期望 ${stats.expectedFiles}，失败 ${failuresN}，落盘 ${actualN} ≥ 下限 ${floorN}）` });
      } else {
        subs.push({ ok: false, detail: `[1d] missing_output：期望落盘 ${stats.expectedFiles}（失败 ${failuresN}），下限 ${floorN}，实际落盘 .md ${actualN}` });
      }
    } else {
      subs.push({ ok: true, detail: '[1d] manifest.stats.expectedFiles 缺失（旧产物），not_available' });
    }
    // [1b] 账本去重 URL 数 ≥（页面单元数 − skippedByUrl − failedUrls）× 90%，仅页面类目标执行
    const ledger = await getLedger();
    if (channel === 'kb' || channel === 'repo') {
      subs.push({ ok: true, detail: '[1b] kb/repo 章节共用同一归档 URL，账本豁免 not_applicable' });
    } else if (channel !== 'crawl' && channel !== 'api') {
      subs.push({ ok: true, detail: '[1b] 非页面类通道 not_applicable' });
    } else if (channel === 'api' && !ledger.found) {
      subs.push({ ok: true, detail: '[1b] api 无 URL 账本（single_call 内联归一化 url=\'\' 不记账本），not_applicable' });
    } else {
      const pageUnits = typeof stats?.chapTotal === 'number' ? stats.chapTotal : (typeof m?.chapters === 'number' ? m.chapters : null);
      if (pageUnits == null) {
        subs.push({ ok: true, detail: '[1b] 页面单元数不可得，not_available' });
      } else {
        const skippedByUrl = typeof stats?.skippedByUrl === 'number' ? stats.skippedByUrl : 0;
        const floor = (pageUnits - skippedByUrl - totalFailures) * 0.9;
        subs.push({
          ok: ledger.urls.size >= floor,
          detail: `账本去重 URL ${ledger.urls.size} ${ledger.urls.size >= floor ? '≥' : '<'} 下限 ${floor}（页面单元 ${pageUnits}）`,
        });
      }
    }
    // [1c] 任务层：task.progress 与各目标 status 计数一致（目标清单优先取 task.targets 附带，
    //      否则经 store.listTargets 只读查询；均不可得 → not_available）
    const progress = asObj(pick(task, 'progress', 'progress_json'));
    if (!progress || !Object.keys(progress).length) {
      subs.push({ ok: true, detail: '[1c] progress_json 缺失，not_available' });
    } else {
      let rows = Array.isArray(task?.targets) ? task.targets : null;
      if (!rows && task && task.id != null) {
        try { rows = (await loadStore()).listTargets(task.id) || []; } catch { rows = null; }
      }
      if (!rows || !rows.length) {
        subs.push({ ok: true, detail: '[1c] 目标清单不可得，not_available' });
      } else {
        const c = { done: 0, failed: 0, skipped: 0 };
        for (const g of rows) {
          const st = (target && g.id != null && g.id === target.id && target.status) ? target.status : (g.status || '');
          if (st === 'done') c.done++;
          else if (st === 'failed') c.failed++;
          // F-18：canceled 计入 skipped（与 progress_json 口径一致——兄弟目标被取消不再诱发 [1c] 误判 forceAll）
          else if (st === 'skipped' || st === 'canceled') c.skipped++;
        }
        const diffs = [];
        if (progress.total != null && progress.total !== rows.length) diffs.push(`total=${progress.total}≠${rows.length}`);
        for (const k of ['done', 'failed', 'skipped']) {
          if (progress[k] != null && progress[k] !== c[k]) diffs.push(`${k}=${progress[k]}≠${c[k]}`);
        }
        subs.push(diffs.length
          ? { ok: false, detail: `progress_json 与各目标 status 计数不一致（${diffs.join('，')}）` }
          : { ok: true, detail: 'progress_json 与各目标 status 计数一致' });
      }
    }
    add('record_count', subs.every(s => s.ok), subs.map(s => s.detail).join('；'));
  }

  // ===== 2. required_fields 关键字段空值（§9.2-2）=====
  {
    const subs = [];
    if (!m) {
      subs.push({ ok: false, detail: 'result_json 不可解析或缺失' });
    } else {
      for (const k of ['site', 'source', 'channel', 'fetchedAt']) {
        if (!m[k] || !String(m[k]).trim()) subs.push({ ok: false, detail: `manifest.${k} 为空` });
      }
    }
    if (!dir) {
      subs.push({ ok: false, detail: '目标 output_dir 缺失' });
    } else {
      try { if (!(await stat(dir)).isDirectory()) throw new Error('not a directory'); } catch { subs.push({ ok: false, detail: `目标产物目录不存在: ${dir}` }); }
    }
    // 抽样每栏目首个 .md 的 front-matter source 非空；repo 通道字节级复制无 fm → 豁免
    // 契约决策（已收口）：repo 通道豁免抽样——repoMirror 字节级复制无 front-matter，不豁免必恒失败；
    // 原 spec §9.2-2 过程档已随 v0.1.0 基线重置归档，豁免在本分支显式实现。
    if (channel === 'repo') {
      subs.push({ ok: true, detail: 'repo 通道字节级复制无 front-matter，抽样豁免 not_applicable' });
    } else if (m && dir) {
      const sampled = await firstMdPerSection(dir);
      const bad = [];
      for (const s of sampled) {
        try {
          const f = parseFm(await readFile(s.file, 'utf8'));
          if (!f || !String(f.fields.source || '').trim()) bad.push(s.section);
        } catch { bad.push(s.section); }
      }
      if (sampled.length === 0) subs.push({ ok: true, detail: '无可抽样章节（无栏目 .md），not_applicable' });
      else if (bad.length) subs.push({ ok: false, detail: `栏目首章 front-matter source 为空：${bad.join('、')}` });
      else subs.push({ ok: true, detail: `抽样 ${sampled.length} 个栏目首章 front-matter source 非空` });
    }
    add('required_fields', subs.every(s => s.ok), subs.map(s => s.detail).join('；'));
  }

  // ===== 3. content_truncation 内容截断（§9.2-3）=====
  {
    const subs = [];
    const docs = await walkDocs(dir);
    if (!docs.length) {
      subs.push({ ok: true, detail: '无章节 .md，not_applicable' });
    } else {
      let bad = 0;
      for (const d of docs) {
        try {
          const raw = await readFile(d.path, 'utf8');
          const f = parseFm(raw);
          const body = f ? f.body : raw; // repo 复制件无 fm：正文即全文
          const empty = !body.trim() || PLACEHOLDERS.some(ph => body.includes(ph));
          // [3b] 疑似截断：字节数 < 50 或 < front-matter 长度。
          // P2（口径混用）：原实现拿 stat().size（字节）与 f.fmLen（UTF-16 字符下标）比较——中文正文
          // 1 字符 3 字节，fmLen 远小于真实 front-matter 字节数，判定退化成「几乎永不触发」。
          // 统一为 Buffer.byteLength：全文字节数与 front-matter 字节数同量纲比较，语义即「正文为空到连
          // front-matter 都放不下」。读文件失败时回落用已读字符串现场算字节数。
          let size;
          try { size = (await stat(d.path)).size; } catch { size = Buffer.byteLength(raw, 'utf8'); }
          const fmBytes = f ? Buffer.byteLength(raw.slice(0, f.fmLen), 'utf8') : 0;
          const truncated = size < 50 || (f && size < fmBytes);
          if (empty || truncated) bad++;
        } catch { bad++; } // 读取失败按疑似截断计入
      }
      const ratio = bad / docs.length;
      subs.push(ratio > 0.3
        ? { ok: false, detail: `${bad}/${docs.length} 章节正文为空或疑似截断` } // [3a] 空/占位正文率 >30%（与 siteCrawl 空正文率阈值同源）
        : { ok: true, detail: `空/占位/疑似截断 ${bad}/${docs.length}（≤30%）` });
    }
    // [3c] 崩溃半写：存在但 JSON.parse 失败的 _manifest.json / _task.json
    for (const f of ['_manifest.json', '_task.json']) {
      let raw;
      try { raw = await readFile(join(dir, f), 'utf8'); } catch { continue; } // 不存在 → 不判
      try { JSON.parse(raw); } catch { subs.push({ ok: false, detail: `崩溃半写：${f} JSON 解析失败` }); }
    }
    add('content_truncation', subs.every(s => s.ok), subs.map(s => s.detail).join('；'));
  }

  // ===== 4. pagination 分页完整性（§9.2-4）=====
  {
    const subs = [];
    if (channel === 'api') {
      if (!stats) {
        subs.push({ ok: true, detail: 'manifest.stats 缺失（旧任务），not_available' });
      } else {
        if (stats.truncatedByMaxDepth === true) {
          // 截断自愈判定：按本次抓取实际生效的 params.maxDepth 分派——未达上限 → 失败（buildRepairPlan 注入
          // 加深后的 maxDepth）；已达上限 10 → 警示通过（不再自动重抓，彻底掐断 resume 修复循环）
          if (num(params?.maxDepth, MAXDEPTH_BASE) >= MAXDEPTH_CAP) {
            warnings.push('pagination: 已达 maxDepth 上限（10）仍有截断，已接受');
            subs.push({ ok: true, detail: '已达 maxDepth 上限（10）仍有截断，已接受（警示通过，不再自动加深）' });
          } else {
            subs.push({ ok: false, detail: 'API maxDepth 截断：truncatedByMaxDepth=true' });
          }
        }
        const actualUnits = typeof stats.chapTotal === 'number' ? stats.chapTotal : (typeof m?.chapters === 'number' ? m.chapters : null);
        if (typeof stats.unitsExpected === 'number' && actualUnits != null && stats.unitsExpected !== actualUnits) {
          subs.push({ ok: false, detail: `unitsExpected=${stats.unitsExpected} 与实际单元数 ${actualUnits} 不一致` });
        }
        if (!subs.length) subs.push({ ok: true, detail: `分页完整（unitsExpected=${stats.unitsExpected ?? '-'}，实际单元 ${actualUnits ?? '-'}）` });
      }
    } else if (channel === 'crawl') {
      const declared = await readTocDeclared(dir);
      if (declared == null) {
        subs.push({ ok: true, detail: 'TOC 目录文档缺失，not_available' });
      } else {
        const ledger = await getLedger();
        if (ledger.urls.size !== declared) subs.push({ ok: false, detail: `TOC 声明 ${declared} 章节，账本 URL ${ledger.urls.size} 条` });
        else subs.push({ ok: true, detail: `TOC 声明 ${declared} 章节 = 账本 URL ${ledger.urls.size} 条` });
      }
    } else {
      subs.push({ ok: true, detail: '非 api/crawl 通道，not_applicable' });
    }
    add('pagination', subs.every(s => s.ok), subs.map(s => s.detail).join('；'));
  }

  // ===== 5. time_range 时间范围完整性（§9.2-5）=====
  {
    const subs = [];
    const fetchedAtMs = m && m.fetchedAt ? Date.parse(m.fetchedAt) : NaN;
    const startedAt = pick(task, 'startedAt', 'started_at');
    const finishedAt = pick(task, 'finishedAt', 'finished_at');
    const maxAgeDays = num(params?.integrityMaxAgeDays, 30);
    const maxAgeMs = maxAgeDays * 86400000;
    // [5b] 账本/manifest 年龄 > integrityMaxAgeDays（默认 30）→ fail（过期内容应重抓）
    const ledger = await getLedger();
    const ages = [];
    if (Number.isFinite(fetchedAtMs)) ages.push({ label: 'manifest.fetchedAt', ms: Date.now() - fetchedAtMs });
    if (ledger.newestMs) ages.push({ label: '账本更新时间', ms: Date.now() - ledger.newestMs });
    if (ages.length) {
      const over = ages.filter(a => a.ms > maxAgeMs);
      subs.push(over.length
        ? { ok: false, detail: `${over.map(a => `${a.label} 距今 ${(a.ms / 86400000).toFixed(1)} 天`).join('，')} 超过阈值 ${maxAgeDays} 天，应重抓` }
        : { ok: true, detail: `内容年龄 ${(Math.max(...ages.map(a => a.ms)) / 86400000).toFixed(1)} 天 ≤ 阈值 ${maxAgeDays} 天` });
    } else {
      subs.push({ ok: true, detail: '[5b] fetchedAt/账本均不可得，not_available' });
    }
    // [5a] manifest.fetchedAt ∈ [task.startedAt, task.finishedAt+60s]
    // P2（resume 误判，同 [5c]）：interrupted 任务的 startedAt/finishedAt 已被对账改写，上一轮产物的
    // fetchedAt 落在改写后的窗口外是常态——此类目标不是内容问题而是「任务曾被打断」，按 not_available 放过，
    // 不永久判失败（否则 resume 会对已成功的目标反复重抓）。
    if (task && Number.isFinite(fetchedAtMs) && startedAt != null && String(pick(task, 'status') || '') !== 'interrupted') {
      const ok = fetchedAtMs >= startedAt && (finishedAt == null || fetchedAtMs <= finishedAt + 60000);
      subs.push(ok
        ? { ok: true, detail: 'fetchedAt 在任务时间窗内' }
        : { ok: false, detail: `manifest.fetchedAt (${m.fetchedAt}) 不在任务时间窗 [${new Date(startedAt).toISOString()}, ${finishedAt != null ? new Date(finishedAt + 60000).toISOString() : '-'}] 内` });
    } else if (String(pick(task, 'status') || '') === 'interrupted') {
      subs.push({ ok: true, detail: '[5a] 任务 interrupted（曾被中断），任务时间窗不适用，not_available' });
    } else {
      subs.push({ ok: true, detail: '[5a] 任务时间戳缺失，not_available' });
    }
    // [5c] finished_at 缺失的 done 目标 → fail。
    // P2（resume 误判）：任务被 crash/interrupt 后由启动对账置 interrupted，其 done 目标的 finishedAt 属上一轮
    // 时间戳，而任务行被改写后 fetchedAt 常落在任何窗口之外——[5c] 连同 [5a] 会把这类「已成功只是被打断」
    // 的目标永久判失败，resume 时反复重抓。故：任务 status 为 interrupted 时本项按 not_available 放过
    // （不判失败，也不放宽其余子项）；其余状态维持原判定。
    const taskStatus = String(pick(task, 'status') || '');
    if (task && (target?.status || '') === 'done' && finishedAt == null) {
      if (taskStatus === 'interrupted') {
        subs.push({ ok: true, detail: '[5c] 任务 interrupted（曾被中断），finished_at 时间窗不适用，not_available' });
      } else {
        subs.push({ ok: false, detail: 'done 目标缺少 finished_at' });
      }
    }
    add('time_range', subs.every(s => s.ok), subs.map(s => s.detail).join('；'));
  }

  const reasons = checks.filter(c => !c.ok).map(c => `${c.type}: ${c.detail}`);
  const passed = reasons.length === 0;
  const report = { passed, pass: passed, checks, reasons, missing: [] };
  if (warnings.length) report.warnings = warnings; // additive 审计：警示通过类提示（passed=true 时 reasons 恒空，文案保留在此与 checks[].detail）
  if (!passed) {
    report.plan = buildRepairPlan({ passed, checks, reasons }, target, m, { maxDepth: num(params?.maxDepth, MAXDEPTH_BASE) });
    if (report.plan?.autoTuned) report.autoTuned = report.plan.autoTuned; // additive 审计：{maxDepthFrom, maxDepthTo}
    if (Array.isArray(report.plan?.urls) && report.plan.urls.length) report.missing = report.plan.urls.slice(); // forceAll 无精确清单 → missing 保持空
  }
  return report;
}

/**
 * 从失败 check 细节提取需补抓 URL 列表（§9.4）：
 * 数据源 = manifest.failedUrls（⑥ StageAdapter finalize 经 addFailure 固化的唯一明细源）；
 * 无明细数据源（旧 manifest / 崩溃半写等整目标性失败）→ forceAll=true 整目标强制重抓。
 * @param {object} report checkTarget 报告（或 {passed:false, reasons} 形状）
 * @param {object} target task_targets 行
 * @param {object} [manifest] 已解析 manifest（缺省从 target.result/result_json 解析）
 * @param {{ maxDepth?: number }} [ctx] 本次抓取生效参数快照（缺省回落 target.params_json.maxDepth）
 * @returns {RepairPlan|null} { createdAt, reason, urls, forceAll?, params?, autoTuned?, note }
 *   maxDepth 截断类失败时注入 params.maxDepth（加深后）与 autoTuned={maxDepthFrom,maxDepthTo}（审计标记，
 *   随 integrity_json 落库）；forceReason（requeue 注入）即 reason，含「截断自动加深 maxDepth→N」
 */
export function buildRepairPlan(report, target, manifest = undefined, ctx = undefined) {
  if (!report || report.passed !== false) return null;
  if (report.plan) return report.plan;
  const m = manifest !== undefined ? manifest : asObj(pick(target, 'result', 'result_json'));
  const urls = failedUrlList(m);
  const reason = Array.isArray(report.reasons) && report.reasons.length ? report.reasons.join('；') : 'integrity_failed';
  let plan;
  // T09：failedUrls 已截断（truncatedFailures>0）→ 精确补抓清单不完整，按「不静默漏 URL」语义
  // 退化为整目标 forceAll（超限后 addFailure 只累计计数不 push 明细，精确清单必然漏 URL）
  const truncated = Number(m && m.truncatedFailures) || 0;
  if (urls.length && truncated > 0) plan = {
    createdAt: new Date().toISOString(),
    reason: `${reason}；manifest.failedUrls 已截断（另有 ${truncated} 条未记录）`,
    urls: [], forceAll: true,
    note: 'failedUrls 超保留上限被截断，精确补抓清单不完整，整目标强制重抓（不静默漏 URL）',
  };
  else if (urls.length) plan = { createdAt: new Date().toISOString(), reason, urls, note: '按 manifest.failedUrls 精确补抓' };
  else plan = { createdAt: new Date().toISOString(), reason, urls: [], forceAll: true, note: '无失败明细（旧 manifest 或整目标性失败），整目标强制重抓' };
  // 截断自动加深（确定性自愈第一层）：maxDepth 截断类失败 → plan.params 注入加深后的 maxDepth，
  // 由 reconcile.requeue 与 forceAll/forceUrls 同路径写入 params_json（引擎保留键，不进用户白名单 §11.1）；
  // 已达上限（nextMaxDepth→null）不注入——检查侧按警示通过处理，不再重抓。
  if (isMaxDepthTruncation(report.reasons)) {
    const tp = asObj(pick(target, 'params', 'params_json')) || {};
    const next = nextMaxDepth(ctx?.maxDepth ?? tp.maxDepth);
    if (next) {
      plan.params = { maxDepth: next.to };
      plan.autoTuned = { maxDepthFrom: next.from, maxDepthTo: next.to };
      plan.reason = `${plan.reason}；截断自动加深 maxDepth→${next.to}`;
      plan.note = `${plan.note}；截断自动加深 maxDepth→${next.to}`;
    }
  }
  return plan;
}

// 失败原因是否为 maxDepth 截断类（manifest.stats.truncatedByMaxDepth 字样或 reason 含「maxDepth 截断」）
export function isMaxDepthTruncation(reasons) {
  return (Array.isArray(reasons) ? reasons : []).some((r) => /maxDepth 截断|truncatedByMaxDepth/i.test(String(r)));
}

//截断自动加深计算：from=本次抓取生效的 maxDepth → to=min(from+2,10)；
//已达上限（to<=from）返回 null（调用方不再注入加深参数，检查侧按警示通过处理）
export function nextMaxDepth(from) {
 const f = Number(from) || MAXDEPTH_BASE;
 const to = Math.min(f + MAXDEPTH_STEP, MAXDEPTH_CAP);
 return to > f ? { from: f, to } : null;
}

// =====================================================================================
//归档一致性校验 archiveCheck（borrow:BP-14，rclone check的 missing/differ/error三分类）
//职责边界：本模块只做「期望清单 vs远端探测结果」的判定与汇总（纯函数 +注入探针），
//不做对象键推导、不持有凭据——键从发布报告/manifest来，探测由 probe注入。
// minioArchiveProbe()是唯一内置探针：凭据只从 configStore现读，永不进报告/日志。
//
//与 checkTarget（本地五类校验）的关系：checkTarget只看「本地产物在不在」，
//本函数看「远端归档还在不在、还是不是同一份」——网络抖动、桶侧清理、手工误删只有它能发现。
//
//探针契约 probe(key) → Promise<{ size?:number|null, sha1?:string|null } | null>
// -返回 null / { exists:false } → missing-on-dst（键不存在）
// -抛错/超时 → error（单条失败不炸整轮）
// - size/sha1与期望不一致 → differ
// -其余 → matched
// =====================================================================================
export const ARCHIVE_CHECK_CATEGORIES = Object.freeze(['matched', 'missing-on-dst', 'differ', 'error', 'skipped']);
//分类符号（rclone同构语义，供 CLI/面板渲染）
const ARCHIVE_MARKS = Object.freeze({ matched: '=', 'missing-on-dst': '-', differ: '*', error: '!', skipped: '.' });
const ARCHIVE_CHECK_MAX_ENTRIES =5000; //单轮上限：防一次校验把桶打穿（调用方按需分批）

function normArchiveEntry(e) {
  if (typeof e === 'string') { const k = e.trim(); return k ? { key: k } : null; }
  if (!e || typeof e !== 'object') return null;
  const key = String(e.key ?? e.objectKey ?? e.object_key ?? e.name ?? '').trim();
  if (!key) return null;
  const size = Number(e.size);
  const sha1 = e.sha1 != null ? String(e.sha1) : null;
  return { key, size: Number.isFinite(size) && size >=0 ? size : null, sha1 };
}

//从发布报告/任意含 urls[]的对象抽取期望清单（additive适配器：publish.imageReport.urls形状）
export function archiveEntriesFromReport(report) {
  const urls = Array.isArray(report?.urls) ? report.urls : (Array.isArray(report?.imageReport?.urls) ? report.imageReport.urls : []);
  const out = [];
  const seen = new Set();
  for (const u of urls) {
  const key = String(u?.key ?? '').trim();
  if (!key || seen.has(key)) continue;
  seen.add(key);
  out.push({ key, size: Number(u.size) >=0 ? Number(u.size) : null, sha1: u.sha1 ?? null });
  }
  return out;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next =0;
  const n = Math.max(1, Math.min(Number(limit) ||4, items.length ||1));
  await Promise.all(Array.from({ length: n }, async () => {
  for (;;) {
  const i = next++;
  if (i >= items.length) return;
  out[i] = await fn(items[i], i);
  }
  }));
  return out;
}

function withTimeout(promise, ms, label) {
  if (!(ms >0)) return promise;
  return new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(`${label}超时（>${ms}ms）`)), ms);
  if (typeof t.unref === 'function') t.unref();
  promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

/**
 *归档一致性校验：期望清单 ×远端探针 →四分类报告（offline可降级）。
 * @param {{ entries?: Array<string|{key:string,size?:number,sha1?:string}>, probe?: Function, mode?: string,
 * concurrency?: number, timeoutMs?: number, reason?: string }} arg
 * probe缺席/非函数 →全部 skipped（configured=false，ok=true，不算失败）
 * @returns {Promise<{ ok:boolean, configured:boolean, mode:string, total:number, checked:number,
 * counts:{matched:number,'missing-on-dst':number,differ:number,error:number,skipped:number},
 * items:Array<{key:string,status:string,expectedSize?:number|null,actualSize?:number|null,error?:string}>,
 * summary:string, lines:string[], skippedReason?:string, truncated?:boolean }>}
 * ok =无 missing-on-dst/differ/error（skipped不影响结论：未配置远端不等于归档损坏）
 */
export async function archiveCheck({ entries, probe, mode = 'exists', concurrency =4, timeoutMs =15000, reason = '' } = {}) {
  const raw = Array.isArray(entries) ? entries : [];
  const truncated = raw.length > ARCHIVE_CHECK_MAX_ENTRIES;
  const list = raw.slice(0, ARCHIVE_CHECK_MAX_ENTRIES).map(normArchiveEntry).filter(Boolean);
  const counts = { matched:0, 'missing-on-dst':0, differ:0, error:0, skipped:0 };
  const items = [];
  const configured = typeof probe === 'function';
  const skippedReason = configured ? '' : (reason || '未配置远端归档（MinIO凭据缺失或未启用），本轮跳过');

  if (!configured) {
  for (const e of list) { counts.skipped++; items.push({ key: e.key, status: 'skipped' }); }
  } else {
  const results = await mapLimit(list, concurrency, async (e) => {
  try {
  const r = await withTimeout(Promise.resolve(probe(e.key)), timeoutMs, '远端探测');
  if (r === null || r === undefined || r === false || r?.exists === false) return { key: e.key, status: 'missing-on-dst' };
  const actualSize = Number.isFinite(Number(r?.size)) ? Number(r.size) : null;
  const actualSha1 = r?.sha1 != null ? String(r.sha1) : null;
  if (e.size != null && actualSize != null && e.size !== actualSize) {
  return { key: e.key, status: 'differ', expectedSize: e.size, actualSize, error: `大小不一致（期望 ${e.size}，实际 ${actualSize}）` };
  }
  if (e.sha1 && actualSha1 && e.sha1.toLowerCase() !== actualSha1.toLowerCase()) {
  return { key: e.key, status: 'differ', expectedSize: e.size, actualSize, error: '内容哈希不一致' };
  }
  return { key: e.key, status: 'matched', ...(e.size != null ? { expectedSize: e.size } : {}), ...(actualSize != null ? { actualSize } : {}) };
  } catch (err) {
  //单条探测失败按 error分类（不中断整轮）；错误文案裁断且不含 URL/签名参数
  const msg = String(err?.message || err || '探测失败').replace(/https?:\/\/\S+/g, '<url>').slice(0,160);
  return { key: e.key, status: 'error', error: msg };
  }
  });
  for (const r of results) { counts[r.status]++; items.push(r); }
  }

  const bad = counts['missing-on-dst'] + counts.differ + counts.error;
  const lines = items.slice(0,200).map(it => `${ARCHIVE_MARKS[it.status] || '?'} ${it.key}${it.error ? ` (${it.error})` : ''}`);
  const summary = configured
  ? `归档校验（${mode}）：共 ${items.length}项，匹配 ${counts.matched}，缺失 ${counts['missing-on-dst']}，不一致 ${counts.differ}，错误 ${counts.error}`
  : `归档校验跳过：${skippedReason}`;
  return {
  ok: bad ===0, configured, mode, total: raw.length, checked: items.length,
  counts, items, summary, lines,
  ...(skippedReason ? { skippedReason } : {}),
  ...(truncated ? { truncated: true, note: `单轮最多校验 ${ARCHIVE_CHECK_MAX_ENTRIES}项` } : {}),
  };
}

// =====内置 MinIO探针（唯一持有远端凭据的代码路径；凭据绝不进返回值）=====
//两种模式：exists（内容寻址键存在即等价——默认，1次 ListObjectsV2）
// size （Range GET bytes=0-0读 Content-Range总长度；**不用 HEAD**：
// minioStore注释实测目标端点前置 nginx把 HEAD改写为 GET，SigV4按 HEAD签名必403）
export async function minioArchiveProbe({ mode = 'exists', timeoutMs =8000 } = {}) {
  let cfg = null;
  try {
  const { getConfigRaw } = await import('../config/configStore.mjs');
  cfg = getConfigRaw() || {};
  } catch { return { probe: null, reason: '配置不可读，MinIO探针不可用' }; }
  const endpoint = String(cfg.minioEndpoint || '').trim();
  const bucket = String(cfg.minioBucket || '').trim();
  const accessKey = String(cfg.minioAccessKey || '').trim();
  const secretKey = String(cfg.minioSecretKey || '').trim();
  if (!endpoint || !bucket || !accessKey || !secretKey) {
  return { probe: null, reason: 'MinIO未配置（需 endpoint/bucket/accessKey/secretKey），本轮跳过' };
  }
  try {
  const { createMinioClient, signRequest } = await import('../publisher/minioStore.mjs');
  if (mode !== 'size') {
  const client = createMinioClient({ endpoint, bucket, accessKey, secretKey, prefix: cfg.minioPrefix, timeoutMs });
  return { probe: async (key) => ((await client.exists(key)) ? { size: null } : null), mode: 'exists' };
  }
  // size模式：Range GET读 Content-Range总长（0字节对象返回 Content-Length:0，无 Content-Range）
  const u = new URL(endpoint);
  const isHttps = u.protocol === 'https:';
  const { request } = isHttps ? await import('node:https') : await import('node:http');
  const agent = isHttps ? new (await import('node:https')).Agent({ maxVersion: 'TLSv1.2', keepAlive: true }) : undefined;
  const probe = (key) => new Promise((resolve, reject) => {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  let signed;
  try { signed = signRequest({ method: 'GET', endpoint: u.origin, bucket, key, query: '', body: Buffer.alloc(0), extraHeaders: { range: 'bytes=0-0' }, accessKey, secretKey, amzDate }); }
  catch (e) { reject(e); return; }
  const req = request(
  { hostname: u.hostname, port: u.port || (isHttps ?443 :80), method: 'GET', path: signed.path, headers: signed.headers, agent, timeout: timeoutMs },
  (res) => {
  res.resume(); //只读头，响应体直接丢弃（1字节）
  res.on('error', reject);
  res.on('end', () => {
  const st = res.statusCode;
  if (st ===404) return resolve(null);
  if (st !==200 && st !==206) return reject(new Error(`远端返回 ${st}`));
  const cr = String(res.headers['content-range'] || '');
  const total = /\/(\d+)\s*$/.exec(cr);
  if (total) return resolve({ size: Number(total[1]) });
  const cl = Number(res.headers['content-length']);
  return resolve({ size: Number.isFinite(cl) ? cl : null });
  });
  });
  req.on('timeout', () => req.destroy(new Error('远端探测超时')));
  req.on('error', reject);
  req.end();
  });
  return { probe, mode: 'size' };
  } catch (e) {
  return { probe: null, reason: `MinIO探针初始化失败：${String(e?.message || e).slice(0,120)}` };
  }
}
