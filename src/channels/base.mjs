// 通道基座（方法论 6.③ Adapter 契约 + 1.⑥ 工程化命名/台账）
// 每个通道导出 run(opts) -> manifest + stageAdapter（§4.5/§4.6 阶段化契约：plan/storeToc/prepare/download/
// convert/store/record/stats/finalize，引擎按阶段驱动）。新站只加配置/规则，不改内核。
// 命名规范：output/NN_库名/00_栏目目录.md + output/NN_库名/0NN_栏目/0NN.NNN_章节.md + assets/
// F-45：引擎驱动的本地回退复刻（runStagesLocal 及配套 withTimeout/fbAttempt/buildFallbackFetchCtx/
// STAGE_CODE_DEFAULTS）已删除——runWithPipeline 直调 engine/pipeline.runStages（§1.2-E1 唯一豁免边），
// import 失败直接 throw（语义漂移的回退驱动是实战死代码，双份「最关键契约」必须只有一份）。
import { mkdir, writeFile, appendFile, access, readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve, basename, relative } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sanitize, pad, chapterNum, fm, siteDirName, sectionDirName, fitPathBudget } from '../core/naming.mjs';
import { log } from '../core/log.mjs';
import { beginBrowserScope } from '../crawler/httpInfra.mjs';
import { beginProbeCacheTtlScope } from '../crawler/recon.mjs';
import { withRobotsScope } from '../crawler/robotsGate.mjs';

// 章节文件：0NN.NNN_章节名.md
export function chapterFileName(sectionIdx, chapIdx, name) {
  return `${chapterNum(sectionIdx, chapIdx)}_${sanitize(name, 80)}.md`;
}

// 写 00_栏目目录.md（方法论：先输出按序号整理的完整目录文档，含栏目名/地址 + 章节名/地址 + 本地路径）
// §4.5：本函数是 00_栏目目录.md 的唯一写入方（通道 storeToc 阶段调用），编号顺序冻结
export async function writeTocDoc(siteDir, { siteName, source, channel, sections, fetchedAt }) {
  const lines = [];
  lines.push(fm({ site: siteName, source, channel, fetchedAt }));
  lines.push(`# ${siteName} — 栏目目录`);
  lines.push('');
  lines.push(`> 通道：\`${channel}\` ｜ 来源：${source} ｜ 抓取时间：${fetchedAt}`);
  lines.push('');
  let secN = 0, chapTotal = 0;
  for (const s of sections) {
    secN++;
    const sdir = sectionDirName(secN, s.name);
    lines.push(`## ${pad(secN)} ${s.name}`);
    lines.push('');
    if (s.url) lines.push(`- 栏目地址：${s.url}`);
    lines.push(`- 本地目录：\`./${sdir}/\``);
    lines.push('');
    lines.push('### 章节');
    lines.push('');
    // 防御式遍历：章节数组缺失（规则/LLM 决策异常产出的半截 section）时按空栏目处理，
    // 不因 forEach of undefined 抛 TypeError 把整个 storeToc 阶段掀翻（P2）
    const chapters = Array.isArray(s.chapters) ? s.chapters : [];
    chapters.forEach((c, ci) => {
      chapTotal++;
      const cf = chapterFileName(secN, ci + 1, c.name);
      lines.push(`${ci + 1}. **${c.name}** — ${c.url} → \`./${sdir}/${cf}\``);
    });
    lines.push('');
  }
  lines.push(`---`);
  lines.push(`**合计**：${secN} 栏目，${chapTotal} 章节。`);
  await mkdir(siteDir, { recursive: true });
  await writeFile(join(siteDir, '00_栏目目录.md'), lines.join('\n'), 'utf8');
  log.ok(`栏目目录已写入 ${join(siteDir, '00_栏目目录.md')}（${secN} 栏目 / ${chapTotal} 章节）`);
  return { sections: secN, chapters: chapTotal };
}

// 幂等检查：已存在则跳过（方法论 1.⑥ 断点思路）
export async function exists(p) {
  try { await access(p); return true; } catch { return false; }
}

// 写一个章节 .md（含 front-matter 溯源）
// A-18/A-20/A-22 additive 扩展：可选 author/date/categories/tags（页面元数据，B2 发布透传链自动带出）、
// raw（原始 HTML 存证相对指向）、contentVersion（转换指纹）——未传时 front-matter 形状与旧版逐字节一致。
export async function writeChapter(sectionDir, fileName, { title, markdown, url, channel, fetchedAt, author, date, categories, tags, raw, contentVersion } = {}) {
  await mkdir(sectionDir, { recursive: true });
  const extra = {};
  if (author !== undefined && author !== null && String(author).trim() !== '') extra.author = String(author);
  if (date !== undefined && date !== null && String(date).trim() !== '') extra.date = String(date);
  if (categories !== undefined && categories !== null && (Array.isArray(categories) ? categories.length : String(categories).trim() !== '')) {
    extra.categories = Array.isArray(categories) ? categories.join(',') : String(categories);
  }
  if (tags !== undefined && tags !== null && (Array.isArray(tags) ? tags.length : String(tags).trim() !== '')) {
    extra.tags = Array.isArray(tags) ? tags.join(',') : String(tags);
  }
  if (raw) extra.raw = String(raw);
  if (contentVersion) extra.contentVersion = String(contentVersion);
  const content = fm({ title, source: url, channel, fetchedAt, ...extra }) + markdown;
  const p = join(sectionDir, fileName);
  await writeFile(p, content, 'utf8');
  return p;
}

// kb/repo 共享实现（§4.6/§4.7：原两处重复实现收编于此）
export async function walkMd(dir, acc = []) {
  let ents;
  try { ents = await readdir(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isDirectory()) await walkMd(p, acc);
    else if (e.name.endsWith('.md')) acc.push(p);
  }
  return acc;
}

// A-03：归档解包根的可见顶层条目（跳过隐藏条目；文件与目录都收集，不做「唯一顶层目录」假设）。
export async function topEntries(dir) {
  let ents;
  try { ents = await readdir(dir, { withFileTypes: true }); } catch { return []; }
  return ents
    .filter(e => !e.name.startsWith('.'))
    .map(e => ({ name: e.name, path: join(dir, e.name), isDir: e.isDirectory() }));
}

// A-03：归档解包根 .md 收集（多根版 walkMd）——单包裹目录/多顶层目录/扁平包统一处理：
//   目录 → 递归 walkMd；顶层 .md 文件直接收录（原实现 walkMd(file) 在 readdir 处 ENOTDIR 被
//   base.mjs:77 空 catch 吞成 0 产出）。返回去重保序的绝对路径数组。
export async function walkMdRoots(roots, acc = []) {
  const seen = new Set(acc);
  for (const p of (Array.isArray(roots) ? roots : [])) {
    let st;
    try { st = await stat(p); } catch { continue; } // 条目消失（并发清理）：跳过
    if (st.isDirectory()) {
      const sub = await walkMd(p);
      for (const f of sub) if (!seen.has(f)) { seen.add(f); acc.push(f); }
    } else if (p.endsWith('.md') && !seen.has(p)) {
      seen.add(p); acc.push(p);
    }
  }
  return acc;
}

// A-03：由顶层条目推导「解包根集合 + 相对路径基准」——
//   单个可见顶层目录（github codeload 的 <repo>-<branch>/ 包裹形态）：root=该目录，rel 基准=该目录
//   （栏目名与旧实现逐字一致：docs/x.md → 栏目 docs）；
//   其余形态（多顶层目录/扁平包/空）：root 集合=全部可见顶层条目，rel 基准=extractDir
//   （多顶层目录的其余 .md 全部纳入；扁平包顶层 .md 不再因 ENOTDIR 静默归零）。
export function archiveRoots(tops) {
  if (Array.isArray(tops) && tops.length === 1 && tops[0].isDir) {
    return { roots: [tops[0].path], relBase: tops[0].path };
  }
  return { roots: (Array.isArray(tops) ? tops : []).map(t => t.path), relBase: null };
}

// ===== 下载状态持久化（按 URL 稳定键去重，避免改名/重排序导致重复下载）=====
// §4.7 账本改造：旧 .downloaded-urls.json 只读兼容；新写入只落 .downloaded-urls.jsonl（append-only O(1)，
// 模块内 Promise 互斥串行化同进程并发追加；跨进程写同一目录仍禁止——任务目录隔离保证，§2.3）
const DOWNLOADED_FILE = '.downloaded-urls.json';
const DOWNLOADED_JSONL = '.downloaded-urls.jsonl';
const ledgerLocks = new Map(); // siteDir -> Promise（同目录追加串行化）

// 加载已下载 URL 集合（跨运行去重；两种格式合并求并集）
// 旧格式损坏时降级正则提取字符串字面量（截断文件可救回绝大多数 URL——远优于静默空账本导致的跨运行去重清零）；
// 完全无法提取 → 返回空集并 log.warn 一条（现状静默，改为可见）；新格式按行读、坏行跳过不致命
export async function loadDownloadedUrls(siteDir) {
  const out = new Set();
  try {
    const raw = await readFile(join(siteDir, DOWNLOADED_FILE), 'utf8');
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) arr.forEach(u => { if (u) out.add(String(u)); });
    } catch {
      let saved = 0;
      for (const m of raw.matchAll(/"(https?:\/\/[^"]+)"/g)) { out.add(m[1]); saved++; }
      if (saved === 0) log.warn(`下载账本损坏且无法救回，按空账本处理：${join(siteDir, DOWNLOADED_FILE)}`);
    }
  } catch { /* 旧文件不存在属正常 */ }
  try {
    const raw = await readFile(join(siteDir, DOWNLOADED_JSONL), 'utf8');
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (s) out.add(s);
    }
  } catch { /* 新文件不存在属正常 */ }
  return out;
}

// 追加一个已下载 URL 并持久化（O(1) 单行追加 + 内存集合同步；不再整文件重写旧 .json）
export async function saveDownloadedUrl(siteDir, url, inMemorySet) {
  if (!url) return;
  const prev = ledgerLocks.get(siteDir) || Promise.resolve();
  const job = prev.catch(() => {}).then(async () => {
    await mkdir(siteDir, { recursive: true }).catch(() => {});
    await appendFile(join(siteDir, DOWNLOADED_JSONL), `${url}\n`, 'utf8');
  });
  ledgerLocks.set(siteDir, job);
  try { await job; } finally { if (ledgerLocks.get(siteDir) === job) ledgerLocks.delete(siteDir); }
  if (inMemorySet) inMemorySet.add(url);
}

// ===== A-17 源端条件校验：.downloaded-meta.jsonl 指纹侧车账本（默认关；零行为变化）=====
// 行={url,fetchedAt,sha256,bytes,etag,lastModified}，append-only；与 .downloaded-urls.jsonl 并列旁挂，
// 仅任务参数 revalidate=true 时写入/读取（默认路径不创建该文件）。裸 URL 账本（loadDownloadedUrls）
// 与 integrity.readLedgerUrls 零改动——侧车只服务「未变内容跳过」的 If-None-Match/If-Modified-Since 组装。
const DOWNLOADED_META_JSONL = '.downloaded-meta.jsonl';

// 读取侧车（url -> 行对象；坏行跳过不致命；文件缺席返回空 Map）
export async function loadDownloadedMeta(siteDir) {
  const out = new Map();
  let raw = '';
  try { raw = await readFile(join(siteDir, DOWNLOADED_META_JSONL), 'utf8'); } catch { return out; }
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const row = JSON.parse(s);
      if (row && typeof row === 'object' && row.url) out.set(String(row.url), row);
    } catch { /* 坏行跳过（append-only 单行粒度，不影响其余行） */ }
  }
  return out;
}

// 追加一行侧车（仅章节成功落盘后调用——写失败不留 304 凭证；互斥串行化同目录并发追加）
export async function saveDownloadedMeta(siteDir, row) {
  if (!row || !row.url) return;
  const prev = ledgerLocks.get(siteDir) || Promise.resolve();
  const job = prev.catch(() => {}).then(async () => {
    await mkdir(siteDir, { recursive: true }).catch(() => {});
    await appendFile(join(siteDir, DOWNLOADED_META_JSONL), `${JSON.stringify({
      url: String(row.url), fetchedAt: row.fetchedAt ?? null, sha256: row.sha256 ?? null,
      bytes: Number(row.bytes) || 0, etag: row.etag ?? null, lastModified: row.lastModified ?? null,
    })}\n`, 'utf8');
  });
  ledgerLocks.set(siteDir, job);
  try { await job; } finally { if (ledgerLocks.get(siteDir) === job) ledgerLocks.delete(siteDir); }
}

// 目标级账本懒加载（prepare/record 共用；同一 ctx 只读一次盘，缓存于 ctx 上）
export async function ledgerOf(ctx) {
  if (!ctx.__ledger) ctx.__ledger = await loadDownloadedUrls(ctx.sd);
  return ctx.__ledger;
}

// 补抓放行判定（§9.4）：forceAll 或 unit.url 命中 forceUrls → prepare 必须返回 run（无视 exists 与账本）
export function forcePass(unit, ctx) {
  if (ctx?.forceAll === true || ctx?.params?.forceAll === true) return true;
  const fu = ctx?.forceUrls || (ctx?.params?.forceUrls ? new Set(ctx.params.forceUrls) : null);
  return Boolean(unit?.url && fu && fu.has(unit.url));
}

// 从 siteDir 路径反推站名（RunCtx 未带 siteName 时的兜底：basename 去 NN_ 前缀）
export function siteNameFromSd(sd) {
  return basename(String(sd || '')).replace(/^\d+_/, '') || 'site';
}

// ===== 每目标运行态隔离（stageAdapter 为模块级单例，多目标并发不得互串计数）=====
// ① 主机制：通道 run() 以 AsyncLocalStorage 作用域包裹本次运行——pipeline 在其内 await 的全部阶段调用
//   （plan/storeToc/worker 循环/finalize）继承同一 store，stats() 因此能返回"本次运行"的活对象
//   （驱动 bumpStats 无 ctx 可传，只能依赖此机制；§4.5「stats() 必须返回 adapter 内部活对象」）；
// ② 兜底：以 decision 对象为键的 WeakMap（pipeline 的 planCtx.decision === ctx.decision === opts.decision 同引用），
//   测试直接调 runStages(stageAdapter, opts)（无 ALS 作用域）时仍能按目标隔离；
// ③ 末级：stats() 在两者皆缺时返回最近一次登记的活对象（顺序直调场景）。
const runScope = new AsyncLocalStorage();
const statsByDecision = new WeakMap();
let lastRunStats = null;

// StageStats 活对象工厂（§4.5）：驱动在其上累加跳过/失败，finalize 以同一对象落 manifest
export function newStageStats(extra = {}) {
  return {
    files: 0, bytes: 0, failures: 0,
    skippedByUrl: 0, skippedExists: 0,
    emptyContents: 0, http403: 0, http404: 0,
    chapN: 0, chapTotal: 0,
    failedUnits: [],
    ...extra,
  };
}

// 阶段实现取本次运行 stats：优先 ALS，其次 decision 键 WeakMap，末级挂 ctx
export function stOf(ctxLike) {
  const viaAls = runScope.getStore()?.st;
  if (viaAls) return viaAls;
  const d = ctxLike?.decision;
  if (d && typeof d === 'object') {
    if (!statsByDecision.has(d)) statsByDecision.set(d, newStageStats());
    return statsByDecision.get(d);
  }
  if (!ctxLike.__st) ctxLike.__st = newStageStats();
  return ctxLike.__st;
}

// stats() 契约实现（无参访问器）：ALS 作用域 → 最近运行（顺序直调兜底）
export function statsAccessor() {
  return runScope.getStore()?.st || lastRunStats || newStageStats();
}

// CLI 直跑的 emit 适配：驱动逐单元的通用 progress 行（"章节进度 i/n"）与通道自身明细行重复，吞之保持控制台现状；
// 其余级别照常映射 log.*（引擎路径传入自有 emit，不经此函数）
export function cliEmit(level, msg, data) {
  if (level === 'progress') return;
  const fn = typeof log[level] === 'function' ? log[level] : log.info;
  fn(msg);
}

// 可选进度回调钩子合成（orchestrator/autonomous 的 additive opts）：
// emit(level,msg,data?) 全量事件；onProgress(i,n,msg) 仅进度。回调异常一律吞掉（不得中断抓取）
export function makeEmitHook({ emit, onProgress } = {}) {
  if (typeof emit !== 'function' && typeof onProgress !== 'function') return undefined;
  return (level, msg, data) => {
    try { if (typeof emit === 'function') emit(level, msg, data); } catch { /* 钩子异常不致中断 */ }
    try {
      if (typeof onProgress === 'function' && level === 'progress' && data && Number.isFinite(data.i)) {
        onProgress(data.i, data.n, data.msg ?? msg);
      }
    } catch { /* 同上 */ }
  };
}

// 通道 run(opts) 统一入口（§4.6，E1 豁免边）：直调引擎驱动 pipeline.runStages（限流/EventBuffer/协停唯一实现）。
// F-45：pipeline 不可用即抛错（不再回退本地复刻驱动）。
export async function runWithPipeline(adapter, opts = {}) {
  const m = await import('../engine/pipeline.mjs');
  if (!m || typeof m.runStages !== 'function') {
    throw new Error(`引擎驱动 pipeline.runStages 不可用（channel=${adapter?.channel || '?'}）`);
  }
  return m.runStages(adapter, opts);
}

// 通道导出wrapper：创建本次运行的 stats 活对象并进入 ALS 作用域（并发目标互不串数）；
// 同时暂存 run opts——PlanCtx（pipeline 构造）不带 outputDir/siteName/idx，kb/repo 的复合 plan 需要据此
// 推导 siteDir（与 pipeline createRunCtx 的 sd 公式逐字一致）。
// 另在此统一接线两个进程级参数（F-30 采集侧 / F-38，CLI 与引擎路径共用本入口）：
//   · probeCacheTtlMs → recon.beginProbeCacheTtlScope（A-27：栈式作用域，run 结束只摘除本 run 的声明，
//     并发目标各带不同 TTL 时取活跃声明最小值，不再「改前存/还原」互踩）；
//   · browserPoolSize → httpInfra.beginBrowserScope（浏览器池上限按活跃 run 最大值，run 结束归还）。
// robots 作用域（A-01 并发隔离）：仅站点抓取（crawl）通道经 withRobotsScope 挂载（ALS 机制，仿本文件
// runScope）——通道内全部 fetch（ctx.http 的静态/渲染/图片/归档分支）按 robots.txt 评估（log 默认仅记
// 事件、enforce 拦截）；api/kb/repo 三通道不激活不受约束；并发 run 各自异步链互不可见，run 结束只摘除
// 本 run。模式解析（robotsGate 内）：opts.params.robotsMode（任务级覆盖）> 全局配置 robotsMode > 'log'。
let RUN_SCOPE_SEQ = 0; // run 登记序号（robots 作用域观测标识，进程内唯一）
export async function runStageAdapter(adapter, opts = {}) {
  const st = newStageStats();
  lastRunStats = st;
  const endTtlScope = beginProbeCacheTtlScope(opts.params?.probeCacheTtlMs); // 非法/未设定：内部 no-op
  const endBrowserScope = beginBrowserScope(opts.params?.browserPoolSize ?? opts.browserPoolSize);
  const robotsRunId = `${Date.now().toString(36)}-${++RUN_SCOPE_SEQ}`; // run 标识（仅观测用，非持久键）
  try {
    return await runScope.run({ st, opts }, () => withRobotsScope(
      { mode: opts.params?.robotsMode, runId: robotsRunId, active: adapter?.channel === 'crawl' },
      () => runWithPipeline(adapter, opts),
    ));
  } finally {
    endTtlScope();
    endBrowserScope();
  }
}

// 取本次运行的 run opts（仅在通道 run() 的 ALS 作用域内可用；直调 runStages/plan 等测试场景返回 null）
export function runOptsOf() {
  return runScope.getStore()?.opts || null;
}

// 以指定 run opts 进入运行作用域执行 fn（A-03 单测进入位：kb/repo 复合 plan 的 sdOfRunOpts 依赖本 ALS，
// 直调 plan 的测试用此包装提供 outputDir/siteName/idx；生产路径由 runStageAdapter 进入，不经此函数）。
export function withRunScope(opts, fn) {
  const st = newStageStats();
  return runScope.run({ st, opts }, fn);
}

// 由 run opts 推导 siteDir（与 pipeline.createRunCtx 的 sd 公式一致；kb/repo plan 用）
// T09：与 pipeline 同款 fitPathBudget 预算收缩（同输入恒同输出，kb/repo plan 推导与引擎 sd 不漂移）
export function sdOfRunOpts() {
  const ro = runOptsOf();
  if (!ro) throw new Error('kb/repo plan 需经通道 run() 进入（缺 outputDir 运行上下文）');
  const root = resolve(ro.outputDir || '.');
  return join(root, fitPathBudget({ base: root, site: siteDirName(ro.idx || 1, ro.siteName || 'site') }).site);
}
