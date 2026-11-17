// 发布编排：任务产物（Markdown + 本地图）→ WordPress 文章 + MinIO 图床
// 流程：定位任务产物目录 → 收集章节 .md → 逐图上传 MinIO（内容寻址幂等）并改写链接 →
//       Markdown→Gutenberg 块 → 按「章节多篇 / 站点合一」创建 WP 文章（默认草稿）→ 报告 + 任务事件。
// 设计约束：
//   - 发布是只读消费产物的事后动作，不改任务状态/产物文件；
//   - 图片路径解析后必须仍在任务产物目录内（防 ../ 逃逸读任意文件上传图床）；
//   - 单次发布规模有硬上限（章节/图片数），防误把巨型任务一次性灌进 WP；
//   - WP/MinIO 客户端经 deps 注入（单测用本地 mock，路由层用真实客户端）。
import { readFile, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative, resolve, dirname, basename, isAbsolute, sep } from 'node:path';
import { appendEvents, getTask, kvGet, kvSet } from '../db/store.mjs';
import { settings } from '../config/config.mjs';
import { mdToBlockHtml, parseFrontMatter, chapterTitle } from './markdownToWp.mjs';
import { ensureFeaturedImage } from './wpFeaturedImage.mjs';
import { log } from '../core/log.mjs';
import { slugTail } from '../core/naming.mjs'; // Q1 收敛：slug 尾段单一出处（原本文件内本地副本已删除）
import { nextScheduleSlot, rollbackScheduleDate, scheduleStrategyOf, RE_WP_DATE, SCHEDULE_STEP_DAYS } from './schedule.mjs'; // 递增发布时间（仅 status=publish 生效）

export const MAX_CHAPTERS_PER_RUN = 300;
export const MAX_IMAGES_PER_RUN = 500;
export const WP_STATUSES = ['draft', 'publish', 'private', 'pending'];
// B-10（borrow:D4）：转换器版本戳——md→Gutenberg 转换逻辑变化时递增，使台账双层跳过（srcHash 未变仍
// 强制重建）能感知转换输出语义变化。
// 集成收尾（B-10 × A-22 合流）：早期本常量是 publish.mjs 的本地整数，与 src/crawler/converter 的 A-22
// 转换指纹（contentVersionOf → `cv1-td<版本>-<规则哈希12>`，由采集侧写入章节 front-matter）各持一个
// 版本号、语义漂移。现改为双层复合戳（见 converterStampOf）：发布侧整数 + 采集侧 contentVersion，
// 任一层变化都使台账 converterVersion 失配 → 强制重建。converter 侧只经 front-matter 读取，
// 不反向 import crawler（保持 L4→L2 分层单向，依赖方向纪律不动）。
export const CONVERTER_VERSION = 1;
// 复合转换器版本戳：`wp<发布侧整数>|<章节 front-matter contentVersion>`。
// 章节缺 contentVersion（A-22 之前的旧产物）时退化为 `wp<整数>`——与旧台账写入值逐字节一致，
// 老台账因此不会因本次升级被误判为「版本变化」而触发全量重发（一次性迁移成本为零）。
const converterStampOf = fm => `wp${CONVERTER_VERSION}` + (fm && fm.contentVersion ? `|${String(fm.contentVersion)}` : '');
// 发布台账（借鉴 docspress 受管边界 + wp-publisher-mcp 的 wp_id 写回）：
// kv `wp:publish:<taskId>` = { at, posts: { <章节相对路径|site:站点>: { wpId, hash } } }。
// 重发布按台账对账：内容 hash 未变→跳过；已变→update；台账外→create。每任务终身只自动发布的
// 语义由 autoPublish 的 kv 独立承担；本台账只回答「这篇 WP 文章是不是我发的、内容是不是这版」。
export const KV_PUBLISH_PREFIX = 'wp:publish:';

// 任务行字段兼容读取（引擎层不 import server/views——分层单向：L4 不反向依赖 L5）
const fldRow = (o, c, s) => { const v = o[c] !== undefined ? o[c] : o[s ?? c]; return v === undefined ? null : v; };
const jparseRow = (v, fb = null) => { if (v == null) return fb; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return fb; } };
// 兜底定位：output/<id>_<name>（与 views.findTaskDir 同口径，本地实现避免跨层依赖）
async function findTaskDirLocal(id) {
  const out = resolve(settings.outputDir);
  const ents = await readdir(out, { withFileTypes: true }).catch(() => null);
  for (const e of ents || []) if (e.isDirectory() && e.name.startsWith(id + '_')) return join(out, e.name);
  return null;
}

const RE_CHAPTER_FILE = /^\d{2,3}\.\d{3}_.+\.md$/i;     // NNN.NNN_章节名.md
const RE_INDEX_FILE = /^00_.+\.md$/;                     // 00_栏目目录.md（站点索引，默认不发）
// Markdown 图片引用：![alt](./assets/x.svg) / ![alt](assets/x.png)——绝对 URL（http(s)/data:）不动
const RE_IMG_REF = /(!\[[^\]]*\]\()([^)\s]+)([^)]*\))/g;

function evt(taskId, level, msg, data) {
  try { appendEvents([{ taskId, level, msg, ...(data ? { data } : {}) }]); } catch { /* 事件失败不阻断发布 */ }
}

// 收集章节：递归遍历任务产物目录，布局自适应——
//   产品布局：<task>/targets/<N>_<site>/<NN>_<site>/<栏目>/NNN.NNN_章节.md（引擎任务产物）
//   旧版布局：<task>/<NN>_<site>/<栏目>/NNN.NNN_章节.md（历史产物 / CLI fixture 直写 output 根）
//   站点归属：自章节目录向上找「站点根」（含 00_*.md 或 _manifest.json 的目录，缓存判定），
//   找不到时回退章节目录本身（单层布局）。站点名去 NN_ 序号前缀作分类/合并篇标题。
const MAX_WALK_ENTRIES = 20000;
async function collectChapters(taskDir, { includeIndex = false } = {}) {
  const chapters = [], indexes = [];
  const siteRootCache = new Map();
  let walked = 0;
  async function walk(d) {
    let ents;
    try { ents = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (walked > MAX_WALK_ENTRIES) return;
      if (e.name.startsWith('.')) continue;
      if (e.isSymbolicLink()) continue; // 与 views.tree 同纪律：软链不跟进（越界/成环）
      const p = join(d, e.name);
      if (e.isDirectory()) { await walk(p); continue; }
      if (!e.isFile()) continue;
      walked++;
      const rel = relative(taskDir, p).replace(/\\/g, '/');
      const base = e.name.replace(/\.md$/i, '');
      if (RE_CHAPTER_FILE.test(e.name)) chapters.push({ file: p, section: basename(d), rel, base });
      else if (includeIndex && RE_INDEX_FILE.test(e.name)) indexes.push({ file: p, section: basename(d), rel, base, isIndex: true });
    }
  }
  await walk(taskDir);
  async function siteOf(ch) {
    let dir = dirname(ch.file);
    for (let up = 0; up < 5; up++) {
      if (!dir.startsWith(taskDir) || dir === taskDir) break;
      if (siteRootCache.has(dir)) return siteRootCache.get(dir);
      const siblings = await readdir(dir).catch(() => []);
      if (siblings.some(f => RE_INDEX_FILE.test(f) || f === '_manifest.json')) {
        const label = basename(dir);
        siteRootCache.set(dir, label);
        return label;
      }
      dir = dirname(dir);
    }
    return basename(dirname(ch.file)); // 兜底：章节所在目录（单层/无站点根布局）
  }
  for (const ch of chapters) ch.site = await siteOf(ch);
  for (const ix of indexes) ix.site = await siteOf(ix);
  const out = [...chapters, ...indexes];
  out.sort((a, b) => a.file.localeCompare(b.file, 'zh-CN'));
  return out;
}

// 站点展示名：目录名去 NN_ 前缀（01_Fixture示例站 → Fixture示例站）
function siteLabel(dirName) {
  return String(dirName || '').replace(/^\d+_/, '').trim() || String(dirName || '站点');
}

// 图片上传与链接改写：返回改写后的 markdown；跨章节同文件经 cache 去重（内容寻址键天然幂等）
// P01（borrow:P01 图片转存 fail-closed，限流豁免）：失败分两类记账——
//   ①传输/校验类（上传异常/路径越界/非法编码）→ imageReport.failed，计入 rep.ok 判定（见 report）：
//     rep.ok=false → 指纹不落（autoPublish/publish.routes 均以 rep.ok 为指纹落账前提）→ 下次自动重试；
//     且单图失败不再保留本地相对路径（剔除）——相对链接在 WP 域下是裂图/404，发布的正文不该带它。
//   ②规模超限（超过 MAX_IMAGES_PER_RUN）→ imageReport.limitSkipped，不计入 ok：规模超限非传输失败，
//     重试无意义；若也判 fail 会让大图站 rep.ok 永假、指纹永不落、autoPublish 每轮整任务重试
//     （从「成功」回归为「永不成功」）。保留 warn 事件与报告展示。
async function localizeImages({ md, mdDir, taskDir, minio, imageReport, cache, dryRun }) {
  return {
    md: await replaceAsync(md, RE_IMG_REF, async (m, head, url, tail) => {
      if (/^(https?:|data:|\/\/)/i.test(url)) return m; // 远程/内联图不动
      let abs;
      try {
        abs = resolve(mdDir, decodeURIComponent(url));
      } catch (e) { // 非法百分号序列（如 assets/50%off.png）抛 URIError：按单图降级，不击穿整章发布
        imageReport.failed.push({ ref: url, error: `图片路径含非法百分号编码（${e.message}），已剔除该图` });
        return ''; // P01：校验类失败同样剔除（相对地址在 WP 域下不可解析）
      }
      const rel = relative(taskDir, abs);
      // B-06②（audit 域4#4）：越界判断收紧为「= .. 或 ..+分隔符开头」——原 startsWith('..') 会把产物目录
      // 内名字以 .. 开头的正常文件（如 ..foo.png，rel='..foo.png'）误判为逃逸而漏发（内容缺失，报告失真）。
      // win32：跨盘绝对路径（D:\other）与 UNC（\\host\share）经 relative() 仍原样返回（是绝对路径、不以
      // .. 开头），单查 .. 会漏放（任意本机/共享文件被读走上传图床，UNC 还会触发 SMB 凭据外泄），补 isAbsolute。
      if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
        imageReport.failed.push({ ref: url, error: '路径越出任务产物目录，已剔除该图' });
        return '';
      }
      if (cache.has(abs)) return head + cache.get(abs) + tail;
      if (imageReport.uploaded + imageReport.reused + imageReport.planned.length >= MAX_IMAGES_PER_RUN) {
        imageReport.limitSkipped.push({ ref: url, error: `超过单次发布图片上限（${MAX_IMAGES_PER_RUN}）` });
        return m; // 超上限条目保留原引用（不计入 ok 判定，报告可见）
      }
      if (dryRun) {
        const pubUrl = `https://<minio>/${basename(abs)}`;
        cache.set(abs, pubUrl);
        imageReport.planned.push({ ref: url });
        return head + pubUrl + tail;
      }
      try {
        const r = await minio.uploadImage(abs);
        cache.set(abs, r.url);
        r.existed ? imageReport.reused++ : imageReport.uploaded++;
        imageReport.urls.push({ ref: url, url: r.url, key: r.key, existed: r.existed });
        return head + r.url + tail;
      } catch (e) {
        imageReport.failed.push({ ref: url, error: e.message });
        return ''; // P01 fail-closed：传输失败剔除图片（rep.ok 已 false，指纹不落，下次发布自动重试）
      }
    }),
  };
}

// 异步版 String.replace：全局正则逐个命中交 async replacer，占位符最终回填。
// 【串行执行】（与 wpPublishFlow.replaceAsync 同口径）：逐图上传/改写共享 imageReport 计数器与 cache，
// 并行会让所有命中在首个 await 前同时通过上限/缓存判定——单章超上限漏记 limitSkipped、同图重复上传、
// 计数失真。串行后逐命中结算，上限与去重口径精确（图片上传本就逐张 await，吞吐差异可忽略）。
async function replaceAsync(src, re, asyncReplacer) {
  const pieces = [];
  let last = 0;
  let m;
  re.lastIndex = 0;
  while ((m = re.exec(src)) !== null) {
    pieces.push(src.slice(last, m.index));
    pieces.push(await asyncReplacer(...m, m.index, src));
    last = m.index + m[0].length;
  }
  pieces.push(src.slice(last));
  return pieces.join('');
}

// 单章节 → { title, fm, html, body }；raw 由调用方预读（B-10：同一份字节既算 srcHash 又做转换，避免双读）
// pre：调用方已解析的 front-matter（B-10 × A-22 双层跳过时为了取 contentVersion 提前解析过一次），
// 传入则复用，避免同一份字节解析两遍。
// ctx.links（P07）：{ table, misses } 站内链接别名表与 miss 收集——在图片改写之后、块转换之前改写。
async function buildChapterHtml(ch, taskDir, ctx, raw, pre = null) {
  const { data: fmData, body } = pre || parseFrontMatter(raw);
  const { md } = await localizeImages({ md: body, mdDir: dirname(ch.file), taskDir, ...ctx });
  // P07：站内链接改写（replaceAsync 串行；有别名表时返回 Promise，必须 await——否则正文被 [object Promise] 污染）
  const mdLinked = await rewriteChapterLinks({
    md, mdDir: dirname(ch.file), taskDir, links: ctx.links, from: ch.rel,
  });
  const html = mdToBlockHtml(mdLinked);
  return { title: chapterTitle(fmData, body, ch.base), fmData, html, body };
}

// 任务级发布互斥：台账读（kvGet）与整对象覆盖写（kvSet）之间跨越逐图上传与多次 WP 网络往返，全程无锁；
// 路由（publish.routes）与 autoPublish 钩子两条独立入口并发同一任务时都会读到同一台账并各自 createPost，
// 后写覆盖先写 → WP 重复文章 + 一篇 wpId 永久失联。进程内 per-task 串行化：后到者排队等前一次发布
// 完成后再执行（复跑走台账对账，成功过的章节 unchanged，不会重复发文，报告仍真实返回）。
const publishLocks = new Map(); // taskId -> 尾随 Promise（排队者的完成信号；空闲即删除）

async function acquirePublishLock(taskId) {
  const prev = publishLocks.get(taskId);
  if (prev) log.dim(`  任务 ${taskId} 上一次发布尚未结束，本次发布排队等待`);
  let release;
  const gate = new Promise(r => { release = r; });
  const tail = (prev || Promise.resolve()).then(() => gate);
  publishLocks.set(taskId, tail);
  await prev?.catch(() => {}); // 前序发布失败不阻断本次（锁只负责互斥，不传递结果）
  return () => {
    release();
    if (publishLocks.get(taskId) === tail) publishLocks.delete(taskId); // 无新排队者则归还
  };
}

// ===== B-06④（borrow:C2）：确定性序列化 + 发布指纹哈希 =====
// 键序稳定的 JSON 序列化（对象键字典序递归展开）：同一逻辑内容任何时刻产出同一字节串，
// 哈希域才可跨进程/跨运行对账。数组保序，标量原样。
function stableJson(v) {
  if (Array.isArray(v)) return v.map(stableJson);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, stableJson(v[k])]));
  }
  return v;
}
const sha256hex32 = s => createHash('sha256').update(String(s), 'utf8').digest('hex').slice(0, 32);
// 发布指纹哈希域（borrow:C2 修正「改 tags 等元数据静默漂移」）：标题/正文/状态/站点/摘要 +
// front-matter 分类与标签【名称】一起进哈希。名称而非 id：分类/标签 id 解析涉及 WP 网络往返，
// 跳过路径必须零网络（命中哈希即零请求）。站点用展示名（去 NN_ 序号前缀），与目录改名解耦。
function publishHash({ title, html, status, site, cats, tags, excerpt }) {
  return sha256hex32(JSON.stringify(stableJson({ title, html, status, site, cats, tags, excerpt })));
}

// ===== B-11①（borrow:D5）：excerpt 兜底 =====
// front-matter 未提供 excerpt 时取正文首个非空段落纯文本化（约 160 字）作摘要；显式值恒优先。
const RE_EXCERPT_SKIP = /^(#{1,6}\s|>|```|~~~|\|)|(?:^|\s)-{3,}\s*$|^\s*(?:[-*+]|\d+[.)])\s|^\s*!\[/;
function excerptFromBody(body) {
  const line = String(body || '').split(/\r?\n/)
    .map(l => l.trim())
    .find(l => l && !RE_EXCERPT_SKIP.test(l));
  if (!line) return '';
  const text = line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')    // 图片去语法
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // 链接保留文字
    .replace(/[*_`~]+/g, '')                  // 强调/行内码标记
    .replace(/<[^>]+>/g, '')                  // 内联 HTML 标签
    .replace(/\s+/g, ' ')
    .trim();
  return [...text].slice(0, 160).join('').trim();
}

// ===== B-06③（borrow:C1）：确定性 contentKey 与 slug =====
// 内容身份 = 站点展示名 + 单元键（chapter=章节相对路径；single=site:<站点>），12 位 hex 摘要。
// 台账被清/换库后按该 slug 反查远端即可复联既有文章走更新，不再「清台账重发=孤儿文章」。
// 语义备案：跨任务对同一站点同路径重爬发布时，会复联/更新前一次任务发布的同一篇文章
// （内容寻址去重语义，与「内容相同即同一篇」一致；如需任务隔离请使用独立 WP 站点）。
function contentKeyOf(u) {
  return createHash('sha256').update(`${siteLabel(u.site)}|${u.key}`, 'utf8').digest('hex').slice(0, 12);
}
// slugTail 已收敛至 core/naming.mjs（Q1）；本文件顶部导入，行为逐字节一致
const postSlugOf = u => `dc-${contentKeyOf(u)}${slugTail(u.title)}`; // WP slug 形态：dc-<contentKey>[-<标题 slug>]

// ===== B-11②（borrow:D7）：溯源注释 =====
// payload 正文顶部注入 Gutenberg 普通注释（非块注释，编辑器原样保留），回查链接记录在台账。
// 注释只拼在【出站 payload】上、不进发布指纹哈希（B-06④）——synced 日期逐次变化会击穿 unchanged 判定。
function sourceComment(u) {
  return `<!-- autodoc-source: ${u.key} synced: ${new Date().toISOString().slice(0, 10)} -->`;
}

// ===== P03（borrow:P03 Gutenberg 序列化归一）：块注释转义/实体差异压平 =====
// WP 每次保存（尤其经块编辑器往返）可能改变块注释属性区的 JSON 转义形态（\/ 与 /、\u005c 与 \\、
// &quot; 与 " 等）与块名大小写——逐字节比对会把「同一内容」误判成 modified。归一只压平语义等价的
// 形态差异：属性区按 JSON 解析后稳定重序列化（解析失败按原文保留——宁误报不漏报），块名小写化。
// 导出供单测直断（P04 冲突拦截的可信前提）。
export function normalizeGutenbergBlocks(s) {
  return String(s ?? '').replace(/\r\n/g, '\n').replace(RE_BLOCK_COMMENT, (m, close, name, attrs) => {
    const n = String(name).toLowerCase();
    return attrs ? `<!-- ${close}wp:${n} ${normalizeBlockCommentAttrs(attrs)} -->` : `<!-- ${close}wp:${n} -->`;
  });
}
// 属性区归一：常见 HTML 实体先回解（WP 部分渲染路径会把引号实体化），再 JSON 解析→稳定序列化。
// JSON.parse 原生消化 \u005c 与 \\ 两种反斜杠转义，无需预替换；解析失败按原文返回（保守不误判）。
function normalizeBlockCommentAttrs(attrs) {
  const s = String(attrs ?? '').replace(/&quot;/g, '"').replace(/&#0*39;/g, "'");
  try { return JSON.stringify(JSON.parse(s)); } catch { return s; }
}
// 属性区贪婪取到注释内最后一个 `}`（JSON 属性可能含嵌套对象/字符串内花括号，非贪婪会截断）
const RE_BLOCK_COMMENT = /<!--\s*(\/?)\s*wp:([a-z0-9][a-z0-9/_-]*)\s*(\{[\s\S]*\})?\s*-->/gi;
// 远端正文 → 参与比对的标准形态：剥 B-11② 溯源注释 + \r\n 归一（块注释归一由 normalizeGutenbergBlocks 负责）
function stripSourceComment(remoteRaw) {
  return String(remoteRaw ?? '')
    .replace(/^<!--\s*autodoc-source:[^>]*-->\s*\n?/, '')
    .replace(/\r\n/g, '\n');
}
// getPost 返回形态兼容：真实客户端（wpClient.readPost）给字符串，测试替身常给 WP 原始 {raw,rendered}
const asTextShim = v => (typeof v === 'string' ? v : String(v?.raw ?? v?.rendered ?? ''));

// ===== P07（borrow:P07 站内链接别名表改写）=====
// 章节间相对链接（../001_概述/001.001_x.md 等）在 WP 域下无法解析（markdownToWp 对相对地址原样放行
// → 404）。发布构建时按「链接所在源目录」把相对链接解析回任务产物内的源文件，查已发布单元的
// WP permalink 改写。别名三形态（docspress createLinkResolver 同源思路）：源文件相对路径 / 去扩展名 /
// 所在目录名（目录链接映射到该目录下排序最靠前的已发布章节）。查表键统一 posix 小写；miss 保留原链。
// 增量发布次轮起生效：本轮新建/更新单元的 link 要到下一轮才进入台账（首轮台账空全 miss 属预期）。
const RE_MD_LINK = /(\[[^\]]*\]\()([^)\s]+)([^)]*\))/g;
const RE_URL_QUERY_HASH = /[?#]/;
const posixDirname = p => {
  const s = String(p || '');
  const i = s.lastIndexOf('/');
  return i > 0 ? s.slice(0, i) : '';
};
// 台账 → 别名表：key = 任务产物内相对路径（posix、小写、去尾斜杠），value = WP permalink。
// chapters 传【已排序】的章节清单（collectChapters 已按全路径排序）：目录别名由该目录下最靠前的
// 已发布章节领取，保证「目录链接 → 栏目首篇」的映射确定可复现。
function buildChapterLinkTable(ledger, chapters) {
  const table = new Map();
  for (const ch of chapters) {
    const ent = ledger.posts?.[ch.rel];
    const link = String(ent?.link || '');
    if (!ent?.wpId || !link) continue;
    const base = String(ch.rel || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (!base || table.has(base)) continue;
    table.set(base, link); // 形态一：源文件相对路径（含 .md）
    if (base.endsWith('.md')) { const ne = base.slice(0, -3); if (!table.has(ne)) table.set(ne, link); } // 形态二：去扩展名
    const dir = posixDirname(base);
    if (dir && !table.has(dir)) table.set(dir, link); // 形态三：所在目录名（栏目首篇）
  }
  return table;
}
// 单章 markdown 的站内链接改写：返回新 md；命中累计 links.rewritten，miss 记入 links.misses
// （保留原链，聚合后 evt warn）。
function rewriteChapterLinks({ md, mdDir, taskDir, links, from }) {
  const table = links?.table;
  if (!table || !table.size) return md;
  return replaceAsync(md, RE_MD_LINK, (m, head, url, tail, index, src) => {
    if (index > 0 && src[index - 1] === '!') return m; // 图片引用（localizeImages 已处理，勿重复改写）
    if (!RE_URL_QUERY_HASH.test(url) && /^(https?:|data:|mailto:|tel:|\/\/)/i.test(url)) return m; // 外部 scheme/协议相对放行
    let pathPart = url;
    let suffix = '';
    const h = url.indexOf('#');
    if (h >= 0) { suffix = url.slice(h) + suffix; pathPart = url.slice(0, h); }
    const q = pathPart.indexOf('?');
    if (q >= 0) { suffix = pathPart.slice(q) + suffix; pathPart = pathPart.slice(0, q); }
    if (!pathPart) return m; // 纯锚点/纯 query：放行（hash 语义由 WP 端承接）
    if (/^(https?:|data:|mailto:|tel:|\/\/)/i.test(pathPart)) return m; // 带外部的绝对地址放行
    let decoded = pathPart;
    try { decoded = decodeURIComponent(pathPart); } catch { /* 非法百分号序列按原文解析 */ }
    let abs;
    try { abs = resolve(mdDir, decoded); } catch { return m; }
    const rel = relative(taskDir, abs).replace(/\\/g, '/').replace(/\/+$/, '');
    if (rel === '..' || rel.startsWith('../') || isAbsolute(rel) || !rel) return m; // 越出产物目录：不是站内章节，放行
    const key = rel.toLowerCase();
    const link = table.get(key) || table.get(key + '.md');
    if (!link) { links.misses.push({ ref: url, from }); return m; } // miss：保留原链（首轮台账未就绪全 miss 属预期）
    links.rewritten = (links.rewritten || 0) + 1;
    return head + link + suffix + tail;
  });
}

// ===== B-13②（borrow:C4① 最小切片）：更新载荷按需组装 =====
// title/status/excerpt 先取远端现值比对，仅在与远端不一致时携带（避免对同值字段做无意义回写/时间戳抖动）；
// content 恒带（本路径的变更驱动）；categories/tags 为已解析 id（涉网络，无本地可比对象），非空即带。
// 取不到远端（网络/权限异常）→ 保守全量回写（等同原行为）。全程仅 GET，零回写。
// 返回值改为 {payload, remote}：remote 是同一趟 GET 的原始结果，特色图兜底要读它的 featuredMedia
// 判断「线上是否已有封面图」——再发一次 GET 属纯浪费（且两次读之间状态可能已变）。
async function buildUpdatePayload(wp, wpId, full) {
  let remote = null;
  try { remote = await wp.getPost(wpId); } catch { remote = null; }
  if (!remote || typeof remote !== 'object') return { payload: full, remote: null };
  const payload = {};
  if (String(remote.title?.raw ?? '') !== String(full.title)) payload.title = full.title;
  if (String(remote.status ?? '') !== String(full.status)) payload.status = full.status;
  if (String(remote.excerpt?.raw ?? '') !== String(full.excerpt)) payload.excerpt = full.excerpt;
  payload.content = full.content;
  // 递增排程：仅当本次分配/复用了槽位才回写 date。按需组装口径（B-13②）——无 date 的更新不碰远端定时，
  // 否则每次内容更新都会把一篇已发文章的时间反复往后拖。
  if (full.date) payload.date = full.date;
  if (full.categories?.length) payload.categories = full.categories;
  if (full.tags?.length) payload.tags = full.tags;
  return { payload, remote };
}

// ===== B-13③（borrow:C5 最小切片，零回写）：远端漂移对账 =====
// 逐单元 getPost 比对远端 content 与台账记录的正文哈希（B-06④ 起 htmHash 单独留存），报告
// remoteModified 清单——「重发会覆盖谁」在下单/试运行前可见。state: match/modified/missing/no-ledger/unknown。
// 比对口径（P03 升级）：剥去 B-11② 注释前缀 + \r\n 归一 + Gutenberg 块注释归一后字符串等值
// （保守：不匹配即报 modified，宁误报不漏报）；title/slug/status/content 分字段报告漂移原因
// （fields，additive）——P04 冲突拦截的可信前提。slug 基准取台账登记值（发布侧更新不改 slug，
// 按当前标题重算会误报）；旧台账无 slug 记录时报 unknown（不参与 modified 判定）。
async function diffRemotePosts(wp, units, ledger, status) {
  const out = [];
  for (const u of units) {
    if (u.error) continue;
    if (u.preUnchanged) { // B-10 短路单元：源字节未变 ⇒ 内容必然一致，直接报 match（零网络，不下探）
      out.push({ key: u.key, title: u.title, wpId: u.prior.wpId, state: 'match' });
      continue;
    }
    if (!u.html) continue;
    const prior = ledger.posts?.[u.key] || null;
    if (!prior?.wpId) { out.push({ key: u.key, title: u.title, state: 'no-ledger' }); continue; }
    let state = 'unknown';
    let fields = null;
    try {
      const remote = await wp.getPost(prior.wpId);
      if (!remote) { out.push({ key: u.key, title: u.title, wpId: prior.wpId, state: 'missing' }); continue; }
      fields = diffFieldsOf(u, remote, prior, status);
      state = Object.values(fields).includes('modified') ? 'modified' : 'match';
    } catch (e) {
      state = Number(e?.status) === 404 ? 'missing' : 'unknown';
    }
    out.push({ key: u.key, title: u.title, wpId: prior.wpId, state, ...(fields ? { fields } : {}) });
  }
  return out;
}
// P03：分字段漂移判定。content 经块注释归一后比对；title/slug/status 逐值比对（远端形态兼容字符串与 {raw}）。
function diffFieldsOf(u, remote, prior, status) {
  const remoteBody = normalizeGutenbergBlocks(stripSourceComment(asTextShim(remote.content))).trim();
  const localBody = normalizeGutenbergBlocks(u.html).trim();
  return {
    title: asTextShim(remote.title) === String(u.title ?? '') ? 'match' : 'modified',
    slug: prior?.slug ? (String(remote.slug ?? '') === String(prior.slug) ? 'match' : 'modified') : 'unknown',
    status: String(remote.status ?? '') === String(status ?? '') ? 'match' : 'modified',
    content: remoteBody === localBody ? 'match' : 'modified',
  };
}

/**
 * 发布任务产物到 WordPress（任务级互斥入口，实现见 runPublishTask；两条入口共用此锁）。
 * @param {object} p
 *   taskId        任务 id（必填）
 *   options       { merge: 'chapter'|'single', includeIndex: bool, status: WP_STATUSES, dryRun: bool, categoryMode: 'site'|'none' }
 *   deps          { minio, wp }（必填；dryRun=false 时两者都必须可用）
 *   cfgRaw        发布配置快照（wpCategoryEnabled 等；路由层从 configStore 取）
 */
export async function publishTask(p) {
  const release = await acquirePublishLock(p.taskId);
  try {
    return await runPublishTask(p);
  } finally {
    release();
  }
}

async function runPublishTask({ taskId, options = {}, deps, cfgRaw = {} }) {
  const t0 = Date.now();
  const raw = (() => { try { return getTask(taskId) || null; } catch { return null; } })();
  if (!raw) { const e = new Error('任务不存在'); e.status = 404; throw e; }
  const taskDir = fldRow(raw, 'outputDir', 'output_dir') || (await findTaskDirLocal(taskId)) || '';
  if (!taskDir) { const e = new Error('任务没有产物目录（尚未产出任何文件）'); e.status = 400; throw e; }
  const taskDirAbs = resolve(taskDir);

  const merge = options.merge === 'single' ? 'single' : 'chapter';
  const includeIndex = options.includeIndex === true;
  const status = WP_STATUSES.includes(options.status) ? options.status
    : WP_STATUSES.includes(cfgRaw.wpDefaultStatus) ? cfgRaw.wpDefaultStatus : 'draft';
  // 递增排程：仅 status=publish 生效——草稿/待审/私密不需要定时，也不该推进排程游标。
  // autoPublish 也走本函数（options 为 {}，status 由 wpDefaultStatus 决定），配置级排程因此同样作用于自动发布。
  const scheduleOn = status === 'publish';
  const scheduleScope = `task:${taskId}`; // 任务级作用域：不同任务天然隔离（助手链路用固定 assistant，见 wp.routes）
  const dryRun = options.dryRun === true;
  // P04（borrow:P04 双侧变更冲突拦截）：远端内容相对上次发布基准已被人工修改、且本地内容亦有变更时的处置。
  // 白名单外值（含缺省）一律回落 skip——冲突时宁拦勿盖（configStore SCHEMA 已限定 overwrite|skip 两值）。
  const conflictPolicy = cfgRaw.wpConflictPolicy === 'overwrite' ? 'overwrite' : 'skip';
  const useCategory = (options.categoryMode !== 'none') && cfgRaw.wpCategoryEnabled !== false;

  // 台账（B-10/B-12/B-13）：加载上提到构建循环之前——srcHash 双层跳过须在逐图上传/块转换前短路；
  // dryRun 不做跳过（试运行报告的「待上传图/待发布清单」口径保持原状），但 diffRemote 对账仍需台账。
  // kvGet 失败（库损坏等）视同空台账：发布路径有逐单元增量落账兜底，空账最多多一次远端查询。
  const upsert = options.upsert !== false; // 默认 true：重复发布=更新而非堆重复文章（显式 upsert:false 才允许再建一篇）
  const force = options.force === true;    // B-12（borrow:C3）：force 逃生门——禁用哈希比对强制全量重发；只影响本手动路径（autoPublish 指纹口径独立，不受影响）
  const kvKey = KV_PUBLISH_PREFIX + taskId;
  const ledgerRaw = (() => { try { return kvGet(kvKey); } catch { return null; } })();
  const ledger = (ledgerRaw && typeof ledgerRaw === 'object' && ledgerRaw.posts && typeof ledgerRaw.posts === 'object')
    ? ledgerRaw : { posts: {} };

  const chapters = await collectChapters(taskDirAbs, { includeIndex });
  if (!chapters.length) { const e = new Error('任务产物中没有可发布的章节（NNN.NNN_*.md）'); e.status = 400; throw e; }
  if (chapters.length > MAX_CHAPTERS_PER_RUN) {
    const e = new Error(`章节过多（${chapters.length} > ${MAX_CHAPTERS_PER_RUN}），请分批发布或改用站点合并模式`);
    e.status = 400; throw e;
  }

  const imageReport = { uploaded: 0, reused: 0, planned: [], failed: [], limitSkipped: [], urls: [] };
  // P07：站内链接别名表（已发布单元的源路径 → WP permalink）。台账此刻已加载（首轮空 → 全 miss 属预期）；
  // 本轮新建/更新单元的 link 到下一轮才进台账——「增量发布次轮起生效」的语义来源。
  const linkTable = buildChapterLinkTable(ledger, chapters);
  const linkMisses = [];
  const imgCtx = { minio: deps?.minio, imageReport, cache: new Map(), dryRun, taskDir: taskDirAbs, links: { table: linkTable, misses: linkMisses, rewritten: 0 } };
  evt(taskId, 'info', `开始发布到 WordPress：${chapters.length} 个章节，模式=${merge === 'single' ? '站点合并' : '逐章节'}，状态=${status}${dryRun ? '（试运行）' : ''}`);

  // 逐章节构建（图片在此阶段上传/改写）。B-10（borrow:D4）双层跳过第一层：
  // 仅 chapter 模式（单元键=章节相对路径）且台账已有该单元成功记录时，先读源文件字节算 srcHash——
  // 源字节与转换器版本都未变 → 直接标 preUnchanged，跳过逐图 MinIO 探测与 mdToBlockHtml 全量转换
  // （未命中再走下方 HTML 指纹链，双层判定）。dryRun/force/upsert:false 不短路：试运行清单与
  // 「强制重发」语义保持原状。字节哈希不受 mtime/重新归档影响，比指纹链更稳。
  const built = [];
  for (const ch of chapters) {
    try {
      const raw = await readFile(ch.file, 'utf8');
      const srcHash = createHash('sha256').update(raw, 'utf8').digest('hex');
      const prior = (!dryRun && upsert && !force && merge === 'chapter') ? ledger.posts[ch.rel] : null;
      // B-10 第一层：srcHash 命中后再比对复合转换器版本戳（B-10 × A-22）。取章节 front-matter 的
      // contentVersion 需要先解析一次 front-matter——只在「已有 prior 且 srcHash 命中」时做（首轮发布
      // 无 prior，热路径零额外解析），解析结果复用给 buildChapterHtml（不双解析）。
      let pre = null;
      if (prior?.wpId && prior.srcHash === srcHash) {
        pre = parseFrontMatter(raw);
        if (prior.converterVersion === converterStampOf(pre.data)) {
          built.push({ ...ch, srcHash, preUnchanged: true, prior, fmData: pre.data });
          continue;
        }
      }
      const b = await buildChapterHtml(ch, taskDirAbs, imgCtx, raw, pre);
      built.push({ ...ch, ...b, srcHash });
    } catch (e) {
      built.push({ ...ch, error: e.message });
      evt(taskId, 'err', `章节构建失败 ${ch.base}：${e.message}`);
    }
  }
  if (imageReport.failed.length > 0) {
    evt(taskId, 'warn', `${imageReport.failed.length} 张图片上传失败（详见发布报告，本次发布按失败计）`);
  }
  if (imageReport.limitSkipped.length > 0) {
    evt(taskId, 'warn', `${imageReport.limitSkipped.length} 张图片超过单次发布上限（${MAX_IMAGES_PER_RUN}）未处理（不计入发布成败，详见发布报告）`);
  }
  if (linkMisses.length > 0 && linkTable.size > 0) {
    // P07：已有别名表可查时的 miss 才告警——首轮台账为空的全 miss 属预期，不刷屏
    evt(taskId, 'warn', `${linkMisses.length} 个站内相对链接未映射到已发布文章（已保留原链，详见发布报告）`);
  }

  // 组装发布单元：chapter 模式 1 章节 1 篇；single 模式每站点 1 篇（按 section 分 H2）
  // 单元 key（台账主键）：chapter=章节相对路径；single=site:<站点>。front-matter 元数据（B2）随单元透传；
  // body/srcHash 随单元透传供 B-11 摘要兜底与 B-10 双层跳过记账。
  const units = [];
  if (merge === 'chapter') {
    for (const b of built) {
      if (b.error) { units.push({ site: b.site, title: b.title, error: b.error }); continue; }
      units.push({
        key: b.rel, site: b.site, title: b.title, html: b.html, fm: b.fmData, body: b.body,
        srcHash: b.srcHash, ...(b.preUnchanged ? { preUnchanged: true, prior: b.prior } : {}),
      });
    }
  } else {
    const bySite = new Map();
    for (const b of built) {
      if (!bySite.has(b.site)) bySite.set(b.site, []);
      bySite.get(b.site).push(b);
    }
    for (const [site, list] of bySite) {
      const ok = list.filter(b => !b.error);
      if (!ok.length) { units.push({ site, title: siteLabel(site), error: list[0]?.error || '全部章节构建失败' }); continue; }
      const html = ok.map(b => `<!-- wp:heading {"level":2} -->\n<h2>${escapeHtml(b.title)}</h2>\n<!-- /wp:heading -->\n\n${b.html}`).join('\n\n');
      units.push({ key: `site:${site}`, site, title: siteLabel(site), html, fm: ok[0].fmData, body: ok[0].body });
    }
  }
  // 发布指纹（autoPublish 复用）：章节清单 + mtime/size 摘要——重归档重跑后内容变没变， readdir+stat 即可判定
  const fingerprint = await computeFingerprint(taskDirAbs, chapters);

  // B-13③（borrow:C5 最小切片，零回写）：diffRemote 显式开启时，发布/试运行前逐单元 getPost 比对
  // 远端 content 与台账（仅 GET，不写任何远端状态），报告 remoteModified 清单——「重发会覆盖谁」在下单前可见。
  const wp0 = deps?.wp || null;
  const remoteDiff = (options.diffRemote === true && wp0)
    ? await diffRemotePosts(wp0, units, ledger, status).catch(() => []) : undefined;

  // dryRun：到此为止（不触 WP 写路径），报告 planned
  if (dryRun) {
    // 排程口径只做说明、不分配槽位：试运行不写 WP，也不该推进递增游标
    const rep = report(taskId, { merge, status, dryRun: true, units, imageReport, links: imgCtx.links, t0, fingerprint, remoteDiff, schedule: { applied: false, reason: '试运行不分配发布时间（也不推进递增游标）' } });
    evt(taskId, 'ok', `发布试运行完成：${units.filter(u => !u.error).length} 篇待发布，${imageReport.planned.length} 张图待上传`);
    return rep;
  }

  // 发布（A1/A2/A5）：台账对账——hash 未变跳过 / 已变更新 / 台账外新建（含按 slug 复联）。
  // 分类与标签按名称缓存解析（每名一次全量检索）；跳过路径（unchanged/preUnchanged）零网络。
  const catCache = new Map(), tagCache = new Map();
  // 站点分类：站点目录名去序号前缀（01_站 → 站）；front-matter 分类为作者显式命名，不做目录名清洗
  const resolveCategory = async (name, { isSite = false } = {}) => {
    const label = isSite ? siteLabel(name) : String(name).trim();
    if (!label) return null;
    if (catCache.has(label)) return catCache.get(label);
    const id = await (deps?.wp?.ensureCategory ? deps.wp.ensureCategory(label) : Promise.resolve(null));
    catCache.set(label, id);
    return id;
  };
  const resolveTag = async (name) => {
    if (tagCache.has(name)) return tagCache.get(name);
    const id = await (deps?.wp?.ensureTag ? deps.wp.ensureTag(name) : Promise.resolve(null));
    tagCache.set(name, id);
    return id;
  };
  const wp = deps?.wp;
  if (!wp) { const e = new Error('WordPress 未配置（站点地址/用户名/应用密码）'); e.status = 400; throw e; }
  // 排程告警去重（run 内 Set）：随机模式容量不足的截断告警逐日逐槽都可能命中，同一文案只记一次事件
  const runWarned = new Set();
  // 定时发布策略快照（供收尾报告展示 mode/perDay）：坏配置不在此处抛——单元内的分配点照常抛错、
  // 按单元失败上报（与现状「非法 wpScheduleStart」同形：中文提示、不写 WP、不推进游标）。
  const strategySnapshot = scheduleOn ? (() => { try { return scheduleStrategyOf(cfgRaw); } catch { return null; } })() : null;
  for (const u of units) {
    if (u.error) continue;
    // 本单元本轮新分配的槽位（失败时归还；成功或未分配则为 ''）。
    // 【按单元作用域声明】修复评审 high 的悬挂指针缺陷：原实现在循环外声明且成功路径不清空，
    // 后续单元走「不分配新槽位的失败」（复用台账槽位后 updatePost 抛错，或分配前 ensureCategory/
    // ensureTag 抛错）时，catch 会拿上一单元已消耗的槽位调 rollbackScheduleDate——v1/v2 守卫都
    // 只看游标、无法分辨 date 属于哪个单元，必过 → 游标错误回退 → 再下一单元复用同日期撞期。
    let assignedDate = '';
    try {
      // B-10：双层跳过第一层已在构建循环完成（chapter 模式）——此处接管 preUnchanged 单元的台账回填与报告口径
      if (u.preUnchanged) {
        u.unchanged = true;
        u.post = { id: u.prior.wpId, link: u.prior.link || '', status: 'unchanged' };
        // 未变单元不分配新槽位，但把台账里已登记的发布时间带进报告，便于前端展示「这篇定时在何时」
        if (scheduleOn && RE_WP_DATE.test(String(u.prior.date || ''))) u.date = String(u.prior.date);
        continue;
      }
      const fmCats = fmList(u.fm?.categories);
      const fmTags = fmList(u.fm?.tags);
      const excerpt = String(u.fm?.excerpt || '').trim() || excerptFromBody(u.body); // B-11①：无显式摘要取正文首段兜底（显式值恒优先）
      // B-06④（borrow:C2）：发布指纹哈希域扩展（见 publishHash 注释）——改 front-matter tags/标题/状态等
      // 元数据不再静默漂移；跳过路径（命中即 continue）零网络。旧台账哈希域（仅正文）首次重发会走一次
      // update 路径完成迁移，属预期的一次性对账。
      const hash = publishHash({ title: u.title, html: u.html, status, site: siteLabel(u.site), cats: fmCats, tags: fmTags, excerpt });
      u.htmlHash = createHash('sha256').update(u.html, 'utf8').digest('hex').slice(0, 32); // B-13③ 远端对账基准（纯正文域）
      const prior = upsert ? ledger.posts[u.key] : null;
      if (prior?.wpId && prior.hash === hash && !force) {
        u.unchanged = true;
        u.post = { id: prior.wpId, link: prior.link || '', status: 'unchanged' };
        // 同上：未变单元沿用台账已登记时间供报告展示，不分配新槽位、不推进游标
        if (scheduleOn && RE_WP_DATE.test(String(prior.date || ''))) u.date = String(prior.date);
        // B-10：unchanged 路径也回填 srcHash/converterVersion（旧台账域迁移/缺字段补齐，下次即可走第一层短路）
        if (u.srcHash) ledger.posts[u.key] = { ...prior, hash, htmlHash: u.htmlHash, srcHash: u.srcHash, converterVersion: converterStampOf(u.fm), link: prior.link || '' };
        continue; // A2：内容零变化零请求（分类/状态都不重写，防把线上已发布文章误改回草稿）
      }
      const cats = [], tags = [];
      if (useCategory) {
        const cid = await resolveCategory(u.site, { isSite: true });
        if (cid) cats.push(cid);
      }
      for (const c of fmCats) {
        const cid = await resolveCategory(c);
        if (cid && !cats.includes(cid)) cats.push(cid);
      }
      for (const t of fmTags) {
        const tid = await resolveTag(t);
        if (tid) tags.push(tid);
      }
      u.categories = cats;
      u.tags = tags;
      const slug = postSlugOf(u); // B-06③：确定性内容 slug（清台账/换库后按 slug 复联既有文章）
      u.slug = slug; // P03/P04：台账登记 slug 供 diffRemote 分字段对账（更新路径优先远端现值，见台账写入口）
      // 递增排程：分配本篇的发布时间。位置在两道短路之后、写 WP 之前——unchanged/preUnchanged 单元
      // 不分配日期也不推进游标（「零变化零请求」的路径不该消耗排程槽位）。
      // 已发过的单元沿用台账登记的槽位：内容变更走 update 时不应把文章漂移到新日期；台账外
      // （新建 / 清台账后按 slug 复联）才分配新槽位。分配动作本身即把游标落 kv（schedule.mjs），
      // 失败按单元错误上报、不下发 date。
      let date = '';
      if (scheduleOn) {
        const priorDate = prior?.wpId ? String(prior.date || '') : '';
        if (RE_WP_DATE.test(priorDate)) {
          date = priorDate; // 沿用台账已登记槽位：未占新槽（失败也不归还，游标本来就没动）
        } else {
          // 定时发布策略（参数中心「WordPress 发布」）：任务链路与发布助手链路共用同一份策略；
          // strategy=null（off）=每日一篇现状路径。startTime 仅 off 模式的首篇初始化消费。
          // 坏策略配置在此抛中文提示 → 被下方 per-unit catch 捕获按单元失败上报（宁响勿哑）。
          const slot = nextScheduleSlot({
            scope: scheduleScope, start: cfgRaw.wpScheduleStart,
            startTime: cfgRaw.wpScheduleStartTime ?? '',
            strategy: scheduleStrategyOf(cfgRaw),
          });
          date = slot.date;
          assignedDate = date; // 本轮新分配的槽位：失败时归还（与助手链路同口径）
          // 排程告警（当前只有随机时段容量不足的截断）：run 内按文案去重后写 warn 事件
          for (const w of slot.warnings) {
            if (runWarned.has(w)) continue;
            runWarned.add(w);
            evt(taskId, 'warn', w);
          }
        }
        u.date = date;
      }
      const full = {
        title: u.title, status, categories: cats, tags, excerpt,
        ...(date ? { date } : {}),
        content: `${sourceComment(u)}\n${u.html}`, // B-11②：正文顶部注入溯源普通注释（不进发布指纹哈希域）
      };
      let p = null;
      let remoteFeatured = 0; // 更新/复联路径上远端已有的特色图（0=没有，才需要生成）
      let remoteSlug = ''; // 更新路径远端现值（台账 slug 以远端为准，防按新标题重算出的 slug 登记错值）
      if (prior?.wpId && (prior.hash !== hash || force)) {
        // A1：内容已变→更新原文章（null=远端已删，回落新建）；B-12 force 命中哈希也强制走更新
        const built = await buildUpdatePayload(wp, prior.wpId, full); // B-13②：字段按需组装
        remoteSlug = String(built.remote?.slug ?? '');
        // ===== P14 / P04（borrow:P14 远端 sha 幂等闸 + P04 双侧变更冲突拦截；复用既有 GET，零新增往返）=====
        // 两道闸都只在「本地内容有变更的更新路径」生效，force 逃生门直通更新（强制重发语义优先）。
        // remoteSameContent：远端正文（剥溯源注释 + Gutenberg 块注释归一）与本次构建结果一致；
        // metaSame：title/status/excerpt/categories/tags 与本次发布意图一致——任一漂移都该照常写。
        const remoteSameContent = !!built.remote
          && normalizeGutenbergBlocks(stripSourceComment(asTextShim(built.remote.content))).trim() === normalizeGutenbergBlocks(u.html).trim();
        const sameIds = (a, b) => { // 两侧都按集合比较；缺字段（旧 mock/旧客户端）视同空数组，不误判漂移
          const A = Array.isArray(a) ? a : [], B = Array.isArray(b) ? b : [];
          return A.length === B.length && [...A].sort((x, y) => x - y).join() === [...B].sort((x, y) => x - y).join();
        };
        const metaSame = !!built.remote
          && asTextShim(built.remote.title) === String(u.title ?? '')
          && String(built.remote.status ?? '') === String(status)
          && asTextShim(built.remote.excerpt) === String(full.excerpt ?? '')
          && sameIds(built.remote.categories, u.categories)
          && sameIds(built.remote.tags, u.tags);
        if (!force && remoteSameContent && metaSame && (!date || date === String(prior.date || ''))) {
          // P14：远端已是本版本 → 更新是纯无谓重写，跳过 updatePost 计 skipped-unchanged。
          // 台账按新 hash 回填（远端内容/元数据确已一致），srcHash/converterVersion 同步刷新供双层短路；
          // date 仅在「沿用台账槽位」时允许跳过（新分配槽位必须落到远端，否则槽位被白白消耗）。
          u.unchanged = true;
          u.skippedRemote = true;
          u.post = { id: prior.wpId, link: prior.link || '', status: 'unchanged' };
          ledger.posts[u.key] = {
            ...prior, hash, htmlHash: u.htmlHash, link: prior.link || '',
            ...(remoteSlug || prior.slug ? { slug: remoteSlug || prior.slug } : {}),
            ...(u.srcHash ? { srcHash: u.srcHash, converterVersion: converterStampOf(u.fm) } : {}),
          };
          kvSet(kvKey, { at: Date.now(), posts: ledger.posts });
          continue;
        }
        if (!force && built.remote && !remoteSameContent) {
          // P04：三路比对（本地新值 / 远端现值 / 上次发布基准）。远端既不等于本地新值、又不等于基准
          // → 远端相对上次发布已被人工修改且本地亦有变更 → 冲突。基准缺失（旧台账无 htmlHash）无法判定
          // 漂移 → 按未改动放行（不因迁移期数据缺口阻断正常更新）。
          const baseHash = String(prior.htmlHash || '');
          const remoteUntouched = !baseHash
            || sha256hex32(stripSourceComment(asTextShim(built.remote.content))) === baseHash;
          if (!remoteUntouched && conflictPolicy !== 'overwrite') {
            if (assignedDate) { // 冲突跳过不落地：归还本单元刚分配的排程槽位（与失败路径同口径，防跳日空洞）
              try { rollbackScheduleDate({ scope: scheduleScope, date: assignedDate }); } catch { /* 归还失败不掩盖冲突 */ }
              assignedDate = '';
            }
            u.conflict = { wpId: prior.wpId, reason: '远端内容相对上次发布基准已被人工修改，且本地内容亦有变更' };
            evt(taskId, 'warn', `冲突跳过写入《${u.title}》（WP id=${prior.wpId}）：远端已被人工修改且本地亦有变更；确认覆盖请将 wpConflictPolicy 设为 overwrite 或使用强制重发`);
            continue;
          }
        }
        p = await wp.updatePost(prior.wpId, built.payload);
        remoteFeatured = Number(built.remote?.featuredMedia ?? built.remote?.featured_media) || 0;
        if (p) u.updated = true;
      }
      if (!p && upsert && !prior?.wpId) {
        // B-06③：台账 miss（台账被清/换库）→ 按确定性 slug 反查远端复联既有文章走更新，防「清台账重发=孤儿文章」
        const found = (typeof wp.findBySlug === 'function') ? await wp.findBySlug(slug).catch(() => null) : null;
        if (found?.id) {
          const built = await buildUpdatePayload(wp, found.id, full);
          p = await wp.updatePost(found.id, built.payload);
          remoteFeatured = Number(built.remote?.featuredMedia ?? built.remote?.featured_media) || 0;
          if (p) { u.updated = true; u.relinked = true; }
        }
      }
      if (!p) {
        p = await wp.createPost({ ...full, slug }); // B-06⑤：创建类请求无 5xx 透明重试（见 wpClient.createPost 注释）
        u.created = true;
      }
      u.post = p;
      ledger.posts[u.key] = {
        wpId: p.id, hash, htmlHash: u.htmlHash, link: p.link || '',
        // P03/P04：slug 供 diffRemote 分字段对账。更新路径以远端现值为准（remoteSlug），
        // 新建/复联路径用本次下发 slug；都缺（旧台账迁移 + 远端未读）才退回重算值。
        slug: remoteSlug || prior?.slug || u.slug,
        ...(u.srcHash ? { srcHash: u.srcHash, converterVersion: converterStampOf(u.fm) } : {}),
        ...(date ? { date } : {}), // 递增排程：登记已分配槽位，内容变更走 update 时复用（不随游标漂移）
      };
      kvSet(kvKey, { at: Date.now(), posts: ledger.posts }); // B-06①：每单元成功即增量落账（进程崩溃窗口不再整批重复建文）
      evt(taskId, 'ok', `${u.relinked ? '已复联更新' : u.updated ? '已更新' : '已发布'}《${u.title}》（${status}，WP id=${p.id}）`);
      // 特色图兜底（wpAutoFeaturedImage 总开关 + deps.imageGen 在场才可能触发；dryRun 在上方已返回，
      // 试运行零外发生成请求）。放在台账之后：文章先落账，生图失败也只记 warning，不回滚发布结果。
      if (deps?.imageGen && cfgRaw.wpAutoFeaturedImage === true) {
        const fr = await ensureFeaturedImage({
          wp, imageGen: deps.imageGen, cfgRaw, postId: p.id, title: u.title, excerpt, existing: remoteFeatured,
        });
        if (fr.warning) evt(taskId, 'warn', `${fr.warning}（《${u.title}》）`);
        else if (fr.featuredMedia > 0) u.featuredMedia = fr.featuredMedia;
      }
    } catch (e) {
      u.error = e.message;
      // 发布失败 → 归还本单元刚分配的排程槽位（复核 SHOULD-FIX #3：否则失败重试会跳日、日期出空洞）。
      // 归还只在「游标仍停在本篇之后的那个槽位」时生效（rollbackScheduleDate 内部判定），
      // 避免与并发/后续分配撞到同一日期。归还失败不影响本单元的失败上报。
      if (assignedDate) {
        try { rollbackScheduleDate({ scope: scheduleScope, date: assignedDate }); } catch { /* 归还失败不掩盖原错误 */ }
        assignedDate = '';
      }
      evt(taskId, 'err', `发布失败《${u.title}》：${e.message}`);
    }
  }
  kvSet(kvKey, { at: Date.now(), posts: ledger.posts }); // B-06①：收尾刷新 at 时间戳（主数据已由逐单元增量落账保证）

  const rep = report(taskId, {
    merge, status, dryRun: false, units, imageReport, links: imgCtx.links, t0, fingerprint, remoteDiff,
    schedule: scheduleOn
      // step 字段保留（既有消费方兼容）；mode/perDay 为 additive（off 时 daily/1，与现状一致）
      ? { applied: true, step: SCHEDULE_STEP_DAYS, scope: scheduleScope, start: String(cfgRaw.wpScheduleStart || ''),
          mode: strategySnapshot?.mode ?? 'daily', perDay: strategySnapshot?.perDay ?? 1 }
      : { applied: false, reason: `当前状态 ${status} 不启用递增排程（仅 publish 生效）` },
  });
  const created = units.filter(u => u.created).length, updated = units.filter(u => u.updated).length;
  const unchanged = units.filter(u => u.unchanged).length;
  const conflictN = units.filter(u => u.conflict).length;
  evt(taskId, rep.ok ? 'ok' : 'err',
    `发布完成：${created} 新建 / ${updated} 更新 / ${unchanged} 未变 / ${rep.failures} 失败；图片 ${imageReport.uploaded} 上传 + ${imageReport.reused} 复用` + (imageReport.failed.length ? `，${imageReport.failed.length} 失败` : '')
    + (conflictN ? `，${conflictN} 篇冲突跳过（远端漂移）` : ''));
  return rep;
}

// front-matter 列表值：数组原样；字符串按中英逗号/顿号/分号切分（naming.fm 产物为引号字符串）
function fmList(v) {
  if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(/[,，、;；]/).map(s => s.trim()).filter(Boolean);
  return [];
}

// 发布指纹：Σ sha1(rel|size|mtimeMs)——不读文件内容（章节可达数百个，stat 足以感知重归档重写）
async function computeFingerprint(taskDirAbs, chapters) {
  const h = createHash('sha1');
  for (const ch of chapters) {
    const st = await stat(ch.file).catch(() => null);
    h.update(`${ch.rel}|${st ? st.size : -1}|${st ? st.mtimeMs : 0}\n`);
  }
  return h.digest('hex').slice(0, 24);
}

// 任务当前发布指纹（autoPublish 决策用）：与 publishTask 默认选项（不含栏目目录）同口径。
// 任务不存在/无产物 → null（调用方按「跳过」处理）。
export async function taskPublishFingerprint(taskId) {
  try {
    const raw = (() => { try { return getTask(taskId) || null; } catch { return null; } })();
    if (!raw) return null;
    const taskDir = fldRow(raw, 'outputDir', 'output_dir') || (await findTaskDirLocal(taskId)) || '';
    if (!taskDir) return null;
    const taskDirAbs = resolve(taskDir);
    const chapters = await collectChapters(taskDirAbs, { includeIndex: false });
    if (!chapters.length) return null;
    return await computeFingerprint(taskDirAbs, chapters);
  } catch { return null; }
}

function escapeHtml(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function report(taskId, { merge, status, dryRun, units, imageReport, links, t0, fingerprint, remoteDiff, schedule }) {
  // featuredMedia 仅在生图兜底真实回填时出现（additive：未开启时该键不出现，报告形状不变）
  const posts = units.filter(u => u.post && !u.unchanged).map(u => ({ title: u.title, id: u.post.id, link: u.post.link, status: u.post.status, action: u.updated ? 'updated' : 'created', ...(u.date ? { date: u.date } : {}), ...(u.featuredMedia ? { featuredMedia: u.featuredMedia } : {}) }));
  const unchanged = units.filter(u => u.unchanged).map(u => ({ title: u.title, id: u.post.id, ...(u.date ? { date: u.date } : {}) }));
  const failed = units.filter(u => u.error);
  const conflicts = units.filter(u => u.conflict).map(u => ({ key: u.key, title: u.title, wpId: u.conflict.wpId, reason: u.conflict.reason }));
  const planned = dryRun ? units.filter(u => !u.error).map(u => ({ title: u.title })) : [];
  return {
    // P01 fail-closed：图片传输/校验类失败与单元失败一并判整体失败——rep.ok=false → 指纹不落
    // （autoPublish/publish.routes 均以 rep.ok 为落账前提）→ 下次自动重试。
    // 规模超限（limitSkipped）豁免：非传输失败，重试无意义（否则大图站 rep.ok 永假、永不收敛）。
    ok: failed.length === 0 && imageReport.failed.length === 0,
    taskId, merge, status, dryRun, fingerprint,
    posts, unchanged, planned,
    created: posts.filter(p => p.action === 'created').length,
    updated: posts.filter(p => p.action === 'updated').length,
    failures: failed.length,
    errors: failed.map(u => ({ title: u.title, error: u.error })),
    images: dryRun
      ? { planned: imageReport.planned.length, failed: imageReport.failed.length, failures: imageReport.failed, limitSkipped: imageReport.limitSkipped.length, limitSkippedList: imageReport.limitSkipped }
      : { uploaded: imageReport.uploaded, reused: imageReport.reused, failed: imageReport.failed.length, failures: imageReport.failed, urls: imageReport.urls, limitSkipped: imageReport.limitSkipped.length, limitSkippedList: imageReport.limitSkipped },
    // P07（additive）：站内链接别名表改写统计与 miss 明细（首轮台账空全 miss 属预期）
    links: { rewritten: links?.rewritten || 0, missed: links?.misses.length || 0, misses: links?.misses || [] },
    // B-13③（additive）：diffRemote=true 时返回远端对账结果（remoteModified 数量便于前端直接展示）
    ...(remoteDiff ? { remoteDiff, remoteModified: remoteDiff.filter(r => r.state === 'modified').length } : {}),
    // P04（additive）：冲突跳过写入清单——远端漂移且本地变更，默认 skip 策略不写（防覆盖人工编辑）
    ...(conflicts.length ? { conflicts, conflictCount: conflicts.length } : {}),
    // P14（additive）：远端 sha 幂等闸命中数（远端已是本版本，跳过无谓重写）
    skippedUnchanged: units.filter(u => u.skippedRemote).length,
    // 递增排程（additive）：是否分配了发布时间及原因/步长，便于前端解释「为什么这批文章带时间」
    ...(schedule ? { schedule } : {}),
    durationMs: Date.now() - t0,
  };
}
