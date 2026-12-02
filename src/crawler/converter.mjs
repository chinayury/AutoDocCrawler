// 转换层（方法论 1.5 转换保真）：cheerio 取正文容器 → 配置化 strip → Turndown+GFM → 图片改写本地相对路径
// 关键设计：strip 与 content 选择器是"数据"（LLM 生成或启发式），脚本只做解释器，新增站点不改代码。
//
// 职责边界（borrow:B5）：convertPage 的输入必须是【已正确解码的 UTF-8 HTML 字符串】——编码检测/转码由
// httpInfra.decodeHtmlResponse（HTTP 头 charset → meta charset → utf-8 严格 → gb18030 兜底）在抓取层完成；
// 浏览器渲染路径由 Chromium 自行解码。本层不做任何编码检测，产物乱码应排查抓取层而非本层。
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import * as cheerio from 'cheerio';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { downloadImage, imageBaseKey, imagePixelScore, parseSrcset } from './assets.mjs';
import { stripUrlCredentials } from './httpInfra.mjs';
import { log } from '../core/log.mjs';

// turndown 版本（contentVersion 转换指纹的组成之一；包元数据读取失败降级 unknown）
const TURNDOWN_VERSION = (() => {
  try { return createRequire(import.meta.url)('turndown/package.json').version || 'unknown'; }
  catch { return 'unknown'; }
})();

// 正文容器候选（启发式自动探测，免规则即可跑——离线 fixture 路径依赖此）。
// borrow:A1：按候选特异性序【短路】——首个「text≥200 且含≥2 块级元素」的容器即选定（不再取全文
// 最长者，避免 body 恒胜出吞掉 article）；候选词表按 article/entry/story/content 词族扩充；
// body 恒排最后兜底；全部未达标时沿用旧「最长文本」口径（小页面/离线 fixture 行为不变）。
const CONTENT_CANDIDATES = [
  'article', 'main', '[role="main"]',
  '#content', '.content', '#main', '.doc', '.markdown-body',
  '#docs-main', '.document', '.post-content', '#docContent',
  '.entry-content', '.article-content', '.article-body', '.story-body', '.post-body', '.doc-content',
  '[class*="entry-content"]', '[class*="article"]', '[class*="story"]', '[class*="content"]', '[id*="content"]',
  'body',
];
const BLOCK_SEL = 'p,div,section,article,li,td,pre,blockquote,ul,ol,table,h1,h2,h3,h4,h5,h6';
const PICK_MIN_TEXT = 200;   // 短路阈值（字符数）：初值自选——覆盖典型正文页，过小会让宽容器提前命中
const PICK_MIN_BLOCKS = 2;   // 短路块级元素数阈值

// 选择正文容器：特异性序短路 → 未达标回落旧「最长文本」口径（保底兼容）
export function pickContent($) {
  for (const sel of CONTENT_CANDIDATES) {
    if (sel === 'body') break; // body 只参与下方兜底口径，不参与短路
    const el = $(sel);
    if (!el.length) continue;
    if (el.text().trim().length >= PICK_MIN_TEXT && el.find(BLOCK_SEL).length >= PICK_MIN_BLOCKS) return sel;
  }
  let best = 'body', bestLen = 0;
  for (const sel of CONTENT_CANDIDATES) {
    const el = $(sel);
    if (el.length) {
      const len = el.text().trim().length;
      if (len > bestLen) { best = sel; bestLen = len; }
    }
  }
  return best;
}

// 默认 strip 规则（导航杂质；与 rules.strip 两级合并）。
// borrow:A2：结构词表之外扩为概念词表（cheerio 属性子串选择器：share/social/newsletter/related/
// breadcrumb/widget/comment/teaser/aria-hidden/display:none）——语义词族覆盖站点各自命名的杂质容器；
// author/link 等过宽 token 不进默认表（作者块/内链是正文组成部分，误删代价高），
// 保持「strip 即数据」数组形态与 llmAgent rules.strip 契约。
// P09+P22（borrow:firecrawl excludeNonMainTags / siteone implicit_excluded_selectors，本轮增量）：
//   语义化隐身清单兜底——cookie 横幅/弹窗/广告位/验证码徽标/语义隐藏容器。.social/.share 与既有的
//   [class*="…"] 子串选择器存在包含关系（保留字面项只为对齐素材清单，语义上冗余）；[aria-hidden]
//   双引号形态已含单引号写法的同等语义（CSS 属性选择器引号可互换，不重复登记）。
const DEFAULT_STRIP = [
  '.navheader', '.navfooter', '.prev-next', '.pagination',
  '.sidebar', '.aside', '.toc', '#toc', '.docs-toc', '.docs-prevnext',
  '.edit-this-page', '.page-nav', 'script', 'style', 'nav', 'header', 'footer',
  '[class*="share"]', '[id*="share"]', '[class*="social"]', '[id*="social"]',
  '[class*="newsletter"]', '[id*="newsletter"]', '[class*="related"]', '[id*="related"]',
  '[class*="breadcrumb"]', '[id*="breadcrumb"]', '[class*="widget"]', '[id*="widget"]',
  '[class*="comment"]', '[id*="comment"]', '[class*="teaser"]', '[id*="teaser"]',
  '[aria-hidden="true"]', '[style*="display:none"]', '[style*="display: none"]',
  // —— P09+P22 隐式排除清单（firecrawl/siteone 合并）——
  '.cookie', '.cookie-banner', '.modal', '.popup', '.ad',
  '.social', '.share', '[aria-label="Cookie consent"]',
  '.grecaptcha-badge', '.hidden', '.invisible', '[role="menu"]',
];

// borrow:A3：链接密度剪枝（纯函数：只改 $ 内部 DOM，不触网络/文件）。LINK_DENSITY_MAX=0.5 模块常量
//（初值自选，对齐 Readability 系常用 0.5~0.6 区间下沿；过激削正文、过松留导航残留）。
// 只评估叶子级块（div/section/td/li——含子块的容器交给子块自证）；p 不参与（段落多为正文，
// 整段链接的误删代价大于残留代价）。返回移除的块数。
export const LINK_DENSITY_MAX = 0.5;
export function pruneByLinkDensity($, rootEl, { max = LINK_DENSITY_MAX } = {}) {
  let removed = 0;
  rootEl.find('div,section,td,li').each((_, n) => {
    const $n = $(n);
    if ($n.find('div,section,td').length) return; // 非叶子块：交给子块自证
    const total = $n.text().replace(/\s+/g, '').length;
    if (total < 30) return; // 过短块不评估（链接密度噪声比高）
    const linked = $n.find('a').text().replace(/\s+/g, '').length;
    if (linked / total > max) { $n.remove(); removed++; }
  });
  return removed;
}

// ===== P19：五因子复合打分剪枝（borrow:crawl4ai PruningContentFilter，素材源码核对；opt-in）=====
// 并列于 pruneByLinkDensity 的第二套剪枝：单指标链接密度 → text_density/link_density/tag_weight/
// class_id_weight/text_length 五因子加权（link_density 反向、text_length 取 log(len+1)）+ 动态阈值
// （tag_importance>1 ×0.8、text_ratio>0.4 ×0.9、link_ratio>0.6 ×1.2——合计落 ×0.8~1.2 区间），
// 基准阈值 0.48 对齐素材默认值。必须以 convertPage 的 compositePrune:true 显式启用——默认路径零漂移
//（golden 契约不容默认行为变化）。导出仅供单测（P19 验收）。
export const SCORE_METRIC_WEIGHTS = { text_density: 0.4, link_density: 0.2, tag_weight: 0.2, class_id_weight: 0.1, text_length: 0.1 };
export const SCORE_BASE_THRESHOLD = 0.48;
const SCORE_TAG_WEIGHTS = { div: 0.5, p: 1.0, article: 1.5, section: 1.0, span: 0.3, li: 0.5, ul: 0.5, ol: 0.5, h1: 1.2, h2: 1.1, h3: 1.0, h4: 0.9, h5: 0.8, h6: 0.7 };
const SCORE_TAG_IMPORTANCE = { article: 1.5, main: 1.4, section: 1.3, p: 1.2, h1: 1.4, h2: 1.3, h3: 1.2, div: 0.7, span: 0.6 };
const SCORE_NEGATIVE_RE = /nav|footer|header|sidebar|ads|comment|promo|advert|social|share/i;

// 五因子复合打分（纯函数）：返回 { score, threshold }。cheerio 上 $el.text() 与 $el.html()（内层
// HTML 长度）即素材的 text_len/tag_len 口径；link 文本只统计直接子级 <a>（素材 find_all(recursive=False)）。
export function scoreNode($, el, { base = SCORE_BASE_THRESHOLD } = {}) {
  const $el = $(el);
  const tagName = String(el.tagName || '').toLowerCase();
  const text = $el.text().replace(/\s+/g, ' ').trim();
  const textLen = text.length;
  const tagLen = ($el.html() || '').length;
  let linkTextLen = 0;
  $el.children('a').each((_, a) => { linkTextLen += $(a).text().trim().length; });
  // 五因子加权（素材 _compute_composite_score 同式）：text_density=text/tag、link_density 反向、
  // tag_weight 词表、class_id_weight 负模式 -0.5/处（max(0,·) 钳制）、text_length=log(len+1)
  const totalWeight = Object.values(SCORE_METRIC_WEIGHTS).reduce((a, b) => a + b, 0);
  let w = 0;
  const textDensity = tagLen > 0 ? textLen / tagLen : 0;
  const linkDensity = textLen > 0 ? 1 - (linkTextLen / textLen) : 1;
  let classScore = 0;
  const cls = String($el.attr('class') || '');
  const id = String($el.attr('id') || '');
  if (cls && SCORE_NEGATIVE_RE.test(cls)) classScore -= 0.5;
  if (id && SCORE_NEGATIVE_RE.test(id)) classScore -= 0.5;
  w += SCORE_METRIC_WEIGHTS.text_density * textDensity;
  w += SCORE_METRIC_WEIGHTS.link_density * linkDensity;
  w += SCORE_METRIC_WEIGHTS.tag_weight * (SCORE_TAG_WEIGHTS[tagName] ?? 0.5);
  w += SCORE_METRIC_WEIGHTS.class_id_weight * Math.max(0, classScore);
  w += SCORE_METRIC_WEIGHTS.text_length * Math.log(textLen + 1);
  const score = w / totalWeight;
  // 动态阈值（素材同式）：基准 0.48，重要标签 ×0.8、文本占比高 ×0.9、链接占比高 ×1.2
  let threshold = base;
  const tagImportance = SCORE_TAG_IMPORTANCE[tagName] ?? 0.7;
  if (tagImportance > 1) threshold *= 0.8;
  const textRatio = tagLen > 0 ? textLen / tagLen : 0;
  const linkRatio = textLen > 0 ? linkTextLen / textLen : 1;
  if (textRatio > 0.4) threshold *= 0.9;
  if (linkRatio > 0.6) threshold *= 1.2;
  return { score, threshold };
}

// P19 剪枝执行体（opt-in；仿素材 _prune_tree 先决后递归：低于阈值整体移除，否则下钻子节点）
export function pruneByCompositeScore($, rootEl, { base = SCORE_BASE_THRESHOLD } = {}) {
  let removed = 0;
  const walk = (parentEl) => {
    const children = $(parentEl).children().toArray();
    for (const child of children) {
      if (!child.tagName || !$(child).parent().length) continue; // 已被兄弟移除波及：跳过
      const { score, threshold } = scoreNode($, child, { base });
      if (score < threshold) { $(child).remove(); removed++; continue; }
      walk(child);
    }
  };
  walk(rootEl);
  return removed;
}

// 围栏的首尾行都属于代码。短围栏、不同字符和带文字的同字符行都留在示例内。
function* markdownRegions(md) {
  const lines = md.split('\n');
  let start = 0;
  let opener = '';
  for (let i = 0; i < lines.length; i++) {
    const match = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(lines[i]);
    if (!match) continue;
    const [, marks, tail] = match;
    if (opener) {
      if (marks[0] === opener[0] && marks.length >= opener.length && /^[ \t\r]*$/.test(tail)) {
        yield { code: true, lines: lines.slice(start, i + 1) };
        start = i + 1;
        opener = '';
      }
    } else if (marks[0] === '~' || !tail.includes('`')) {
      if (start < i) yield { code: false, lines: lines.slice(start, i) };
      start = i;
      opener = marks;
    }
  }
  if (start < lines.length) yield { code: Boolean(opener), lines: lines.slice(start) };
}

// borrow:A6：相邻同块去重（strip/容器重复渲染类站点常见「同一块级内容相邻出现两遍」）——
// turndown 输出按空行分块，相邻块 trim 后相同且长度 >40 视为重复只留一处。
export function dedupeAdjacentBlocks(md) {
  const text = String(md);
  const out = [];
  let start = 0;
  let offset = 0;
  function append(end) {
    const block = text.slice(start, end);
    const trimmed = block.trim();
    if (trimmed.length <= 40 || out.at(-1)?.trim() !== trimmed) out.push(block);
  }
  for (const { code, lines } of markdownRegions(text)) {
    const end = offset + lines.join('\n').length;
    if (!code) {
      // 与整篇按空行分段一致，计入相邻围栏外侧的换行；围栏内没有分段点。
      const from = Math.max(0, offset - 1);
      const prose = text.slice(from, end + 1);
      for (const gap of prose.matchAll(/\n{2,}/g)) {
        const split = from + gap.index;
        append(split);
        start = split + gap[0].length;
      }
    }
    offset = end + 1;
  }
  append(text.length);
  return out.join('\n\n');
}

// borrow:R2-1（firecrawl html-to-markdown.ts removeSkipToContentLinks 思路移植）：删除「跳到正文」
// 无障碍锚行——形如 [Skip to main content](#…) / [跳到正文](#main) 的整行锚链接是纯导航噪声，
// 对归档正文零信息量（常态已被 strip 的 nav/header 覆盖，此处兜底「锚点落在正文容器内」的站点）。
// 仅命中「整行只有一个 # 锚链接且文本为 skip 措辞」；代码围栏（```/~~~）内逐行原样保留。
// 注：firecrawl 同源的多行链接折叠经 turndown 实测不需要——turndown 已把 <a> 内换行折叠为空格。
export function postProcessMarkdown(md) {
  const out = [];
  for (const { code, lines } of markdownRegions(String(md ?? ''))) {
    for (const line of lines) {
      if (!code && /^\s*\[[^\]\\]*\]\(#[^)\s]*\)\s*$/.test(line)
        && /skip\s+to(\s+main)?\s+content|跳到正文|跳转至正文|跳至正文/i.test(line)) continue;
      out.push(line);
    }
  }
  return out.join('\n');
}

// ===== P20：最小级标题前内容后置（borrow:siteone move_content_before_main_heading_to_end）=====
// strip 未覆盖、锚点落在正文容器内的站点会在正文前残留页头/导航——取全文最小级别标题的首现偏移，
// 之前非空内容整体移到 '---' 分隔线之后（保守重排不删信息）。ATX 与 Setext 两种标题形态都识别
// （围栏内逐行跳过）；无标题/标题在首行/之前无非空内容时零改动（golden 默认路径不漂移的前提）。
// 导出仅供单测（P20 验收）。
export function moveContentBeforeMainHeading(md) {
  const lines = [];
  let best = null; // { idx, level }
  for (const region of markdownRegions(String(md ?? ''))) {
    for (const [i, line] of region.lines.entries()) {
      const idx = lines.length;
      lines.push(line);
      if (region.code || best?.level === 1) continue;
      const atx = line.match(/^(#{1,6})\s+\S/);
      let level = atx?.[1].length;
      if (!level && !best && line.trim()) {
        const next = region.lines[i + 1]?.trim() || '';
        if (/^={2,}$/.test(next)) level = 1;
        else if (/^-{2,}$/.test(next)) level = 2;
      }
      if (level && (!best || level < best.level)) best = { idx, level };
    }
  }
  if (!best || best.idx === 0) return md;
  const before = lines.slice(0, best.idx);
  if (!before.some(l => l.trim())) return md; // 之前无非空内容：不重排
  while (before.length && !before[before.length - 1].trim()) before.pop(); // 尾部空行不随迁（产物整洁）
  const rest = lines.slice(best.idx);
  return [...rest, '', '---', '', ...before].join('\n');
}

// ===== P21：≥8 条链接的列表块折叠为 <details>（borrow:siteone collapse_large_link_lists）=====
// 按行扫描列表块（连续列表项/缩进续行；空行与非列表行截断块），块内含 ]( 的行数 >8 时整块包进
// <details><summary>——首块 summary 用 Menu、后续用 Links（素材语义：首个折叠块通常为导航菜单）。
// 闭合后补空行防吞后续 Markdown；围栏内逐行原样跳过。导出仅供单测（P21 验收）。
export const MIN_LINKS_FOR_COLLAPSE = 8;
export function collapseLargeLinkLists(md, { minLinks = MIN_LINKS_FOR_COLLAPSE } = {}) {
  const out = [];
  let block = [], blockLinks = 0, collapsedCount = 0;
  const flush = () => {
    if (!block.length) return;
    if (blockLinks > minLinks) {
      collapsedCount++;
      const summary = collapsedCount === 1 ? 'Menu' : 'Links';
      out.push(`<details>`, `<summary>${summary}</summary>`, '', ...block, `</details>`, '');
    } else {
      out.push(...block);
    }
    block = []; blockLinks = 0;
  };
  const isListItem = (l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l) || (/^\s{2,}\S/.test(l) && block.length > 0);
  for (const { code, lines } of markdownRegions(String(md ?? ''))) {
    for (const line of lines) {
      if (code || !isListItem(line)) {
        flush();
        out.push(line);
      } else {
        block.push(line);
        if (/]\(/.test(line)) blockLinks++;
      }
    }
  }
  flush();
  return out.join('\n');
}

// ===== A-15：GFM 表格增强（rowspan/colspan 展开 + 单元格内 | 转义）=====
// 实测基线（turndown 7.2.4 + turndown-plugin-gfm 1.0.2）：gfm 表规则不转义单元格内 `|`（产物表格
// 断列）、colspan/rowspan 直接丢列错位、<br> 产出断行单元格。本规则经 t.addRule 覆盖（addRule 即
// unshift，后加先命中——见 tests/unit-converter.mjs 同款实测断言），放弃条件命中时返回 node.outerHTML
// 保留原 HTML（与 gfm 对不可转换表的原样保留行为一致；turndown 的 replacement 返回 null 会输出
// 字面 "null"，绝不可用——见 A-15 实现备注）。
// 放弃条件（沿用惯例）：任一单元格含换行形态（br/块级子元素）、表内含 hr/ul/嵌套表、role=presentation、
// 无表头行（thead>tr 或首个含 th 的行）。
// P12（borrow:crawl4ai table_extraction.DefaultTableExtraction，素材源码核对）：
//   ① colspan 钳制 COLSPAN_LIMIT=1000（HTML Standard 上限，浏览器同样钳制）；rowspan 钳制到
//      「剩余行数」——crafted 值不再触发 10^N 次网格展开循环（垃圾 span 按 1 处理语义保持）；
//   ② 网格展开前 is_data_table 打分（阈值 7）判数据表/布局表：低分压平为段落（信息保留、不产
//      伪表格）。权重与素材一致（thead+2/tbody+1/th+2/首行th+1/列数方差<1 +2/caption+2/
//      summary+1/文本密度>20:+3 >10:+2/data-* ×0.5/≥2行均≥2列 +2/嵌套表-3/role-3）。其中
//      嵌套表与 role=presentation 在调用方更早的放弃条件已先行保 HTML（评分权重保留以对齐素材、
//      供单测直测纯函数）。
// 导出仅供单测（P12 验收：权重逐项断言）。
export const COLSPAN_LIMIT = 1000;
export const TABLE_SCORE_THRESHOLD = 7;

// P12：数据表/布局表打分（纯函数；table 为 cheerio 包装的 <table>，$ 为其所属文档）
export function scoreDataTable(table, $) {
  let score = 0;
  const hasThead = table.find('thead').length > 0;
  if (hasThead) score += 2;
  if (table.find('tbody').length > 0) score += 1;
  if (table.find('th').length > 0) {
    score += 2;
    if (hasThead || table.find('tr').first().find('th').length > 0) score += 1;
  }
  if (table.find('table').length > 0) score -= 3;                    // 嵌套表（生产路径已先行保 HTML）
  const role = String(table.attr('role') || '').trim().toLowerCase();
  if (role === 'presentation' || role === 'none') score -= 3;        // 同上
  const rows = table.find('tr').toArray();
  if (!rows.length) return score;
  const colCounts = rows.map(r => $(r).find('th,td').length);
  const avg = colCounts.reduce((a, b) => a + b, 0) / colCounts.length;
  const variance = colCounts.reduce((a, c) => a + (c - avg) ** 2, 0) / colCounts.length;
  if (variance < 1) score += 2;                                      // 列数一致
  if (table.find('caption').length > 0) score += 2;
  if (String(table.attr('summary') || '').trim()) score += 1;
  // 文本密度（素材同式：单元格总文本 / 后代元素数；>20 → +3，>10 → +2。素材按 lxml 节点计数，
  // 此处以元素数为分母——典型数据表两者均落不进加分区间，判定结果一致）
  const totalText = rows.reduce((a, r) => a + $(r).find('th,td').toArray().reduce((x, c) => x + $(c).text().trim().length, 0), 0);
  const totalTags = table.find('*').length;
  const textRatio = totalText / (totalTags + 1e-5);
  if (textRatio > 20) score += 3;
  else if (textRatio > 10) score += 2;
  const attrs = table.attr() || {};
  score += Object.keys(attrs).filter(k => String(k).startsWith('data-')).length * 0.5; // data-* ×0.5
  if (rows.length >= 2 && avg >= 2) score += 2;                      // 规模：≥2 行且平均 ≥2 列
  return score;
}

// P12：布局表压平——逐行单元格文本拼为段落（信息保留；空行剔除）
function flattenTableToParagraphs(table, $) {
  const rows = table.find('tr').toArray();
  const paras = rows
    .map(r => $(r).find('th,td').toArray().map(c => $(c).text().replace(/\s+/g, ' ').trim()).filter(Boolean).join(' '))
    .map(s => s.trim())
    .filter(Boolean);
  return paras.join('\n\n');
}

// GFM 在行内解析之前拆表格列，因此代码中的竖线也须在整格写出时转义。
function tableCellMarkdown(cell, $) {
  const escapePipes = text => text.replace(/\|/g, '\\|');
  if (!$(cell).find('code').length) {
    return escapePipes($(cell).text().replace(/\s+/g, ' ').trim());
  }

  const parts = [];
  function collect(node) {
    const code = node.name === 'code';
    if (!code && node.type !== 'text') {
      for (const child of node.children ?? []) collect(child);
      return;
    }
    const text = code ? $(node).text() : node.data;
    if (!text) return;
    const previous = parts.at(-1);
    // 相邻代码元素共用一个代码段，避免两个定界符相接被读成一串。
    if (previous?.code === code) previous.text += text;
    else parts.push({ code, text });
  }
  collect(cell);
  const markdown = parts.map(({ code, text }) => {
    if (!code) return text.replace(/\s+/g, ' ').replace(/([\\`])/g, '\\$1');
    const body = text.replace(/\r\n?|\n/g, ' ');
    let width = 1;
    for (const run of body.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
    const fence = '`'.repeat(width);
    const padding = /^`|`$/.test(body) || (/^ .* $/s.test(body) && /[^ ]/.test(body)) ? ' ' : '';
    return fence + padding + body + padding + fence;
  }).join('');
  return escapePipes(markdown.trim());
}

function gfmTableReplacement(node, sourceCells) {
  try {
    const $ = cheerio.load(node.outerHTML);
    const table = $('table').first();
    if (!table.length) return node.outerHTML;
    if (String(table.attr('role') || '').trim().toLowerCase() === 'presentation') return node.outerHTML;
    if (table.find('hr, ul, ol, table').length) return node.outerHTML;
    const rows = table.find('tr').toArray();
    if (!rows.length) return node.outerHTML;
    const headerRow = table.find('thead > tr').get(0) || rows.find(r => $(r).find('th').length > 0) || null;
    if (!headerRow) return node.outerHTML; // 无表头：维持现有 HTML 保留行为
    for (const r of rows) {
      for (const cell of $(r).find('th,td').toArray()) {
        if ($(cell).find('br, p, div, table, h1, h2, h3, h4, h5, h6, blockquote, pre').length) return node.outerHTML;
      }
    }
    // P12②：网格展开前打分判数据/布局表——低分布局表压平为段落（不再展开成伪表格）
    const score = scoreDataTable(table, $);
    if (score < TABLE_SCORE_THRESHOLD) {
      const flat = flattenTableToParagraphs(table, $);
      if (flat) {
        log.dim(`布局表压平为段落（score=${score}<${TABLE_SCORE_THRESHOLD}）`);
        return flat;
      }
      return node.outerHTML; // 压平产出为空（无可提取文本）：维持原 HTML 保留行为
    }
    // 网格展开：colspan 横向补位；rowspan 纵向复制内容（GFM 无 rowspan 语法，复制填充保留信息）。
    // P12①：span 钳制——colspan 上限 1000（HTML Standard，浏览器同款钳制）；rowspan 上限=剩余行数
    // （rowspan 语义本就不可越过表末行）。crafted 巨值（如 colspan=100000）不再触发 10^N 次循环。
    const grid = [];  // grid[r][c] = 单元格文本
    const used = [];  // used[r][c] = 是否已被占（区分「合法空单元格」与「未放置」）
    const ensureRow = (arr, r) => { while (arr.length <= r) arr.push([]); };
    let cellIndex = 0;
    rows.forEach((r, ri) => {
      const cells = $(r).find('th,td').toArray();
      let c = 0;
      for (const cell of cells) {
        const cs = Math.min(Math.max(1, Math.floor(Number($(cell).attr('colspan')) || 1)), COLSPAN_LIMIT);
        const rs = Math.min(Math.max(1, Math.floor(Number($(cell).attr('rowspan')) || 1)), Math.max(1, rows.length - ri));
        while (used[ri] && used[ri][c]) c++; // 跳过被上方 rowspan 占用的槽位
        // 有代码的单元格从原 DOM 读，连同代码与正文交界处的空白一并保留。
        const text = tableCellMarkdown(sourceCells?.[cellIndex] ?? cell, $);
        cellIndex++;
        for (let dr = 0; dr < rs; dr++) {
          for (let dc = 0; dc < cs; dc++) {
            ensureRow(grid, ri + dr); ensureRow(used, ri + dr);
            grid[ri + dr][c + dc] = text;
            used[ri + dr][c + dc] = true;
          }
        }
        c += cs;
      }
    });
    if (!grid.length || !grid.some(r => r.some(c => c !== undefined))) return node.outerHTML;
    const headerIdx = rows.indexOf(headerRow);
    if (headerIdx < 0) return node.outerHTML;
    const colCount = Math.max(...grid.map(r => r.length));
    const pad = (row) => { const out = []; for (let i = 0; i < colCount; i++) out.push(row[i] === undefined ? '' : row[i]); return out; };
    const line = (cells) => `| ${cells.join(' | ')} |`;
    const bodyRows = grid.map((r, i) => ({ r, i })).filter(x => x.i !== headerIdx).map(x => pad(x.r));
    return [line(pad(grid[headerIdx])), line(pad(grid[headerIdx]).map(() => '---')), ...bodyRows.map(line)].join('\n');
  } catch (e) {
    log.dim(`表格转换失败（保留原 HTML）：${e?.message || e}`);
    return node.outerHTML;
  }
}

// ===== P10/P11：代码围栏语言标注 + WP 形态规则（borrow:crawl4ai html2text / ownwords convert）=====

// 发布器也接受制表符和深缩进的闭栏。外栏须长于这些行里的反引号串。
function fencedCodeBlock(code, lang = '', preserveFinalNewline = false) {
  let fenceSize = 3;
  for (const match of code.matchAll(/^[^\S\r\n\u2028\u2029]*(`{3,})/gm)) {
    fenceSize = Math.max(fenceSize, match[1].length + 1);
  }
  const fence = '`'.repeat(fenceSize);
  const body = preserveFinalNewline ? code : code.replace(/\n$/, '');
  return `\n\n${fence}${lang}\n${body}\n${fence}\n\n`;
}

// pre 的 code 子元素（turndown 的 DOM 为 domino 节点）
function codeChildOf(node) {
  return (node?.childNodes ? Array.from(node.childNodes) : []).find(c => c.nodeName === 'CODE') || null;
}

// P10：data-language 提取（pre 或其内层 code）。
function dataLanguageOf(node) {
  const attr = (n) => { try { return String(n?.getAttribute?.('data-language') || '').trim(); } catch { return ''; } };
  return attr(node) || attr(codeChildOf(node));
}

// P11①：WP 形态 pre（wp-block-code / wp-block-preformatted）提语言——从内层 code 的 class=language-*
// 或 data-language 提取（markdownToWp.codeHtml 的输出形态，抓取自发布站时 round-trip 互逆闭合）。
function wpCodeLanguageOf(node) {
  const codeChild = codeChildOf(node);
  const cls = [(() => { try { return String(node?.getAttribute?.('class') || ''); } catch { return ''; } })(),
    (() => { try { return String(codeChild?.getAttribute?.('class') || ''); } catch { return ''; } })()].join(' ');
  const m = cls.match(/language-([\w+#.-]{1,24})/i);
  return (m && m[1]) || dataLanguageOf(node);
}

// P11②：YouTube/Vimeo 嵌入播放器降级——YouTube 降级为 maxresdefault 缩略图链接（ownwords 同款
// Markdown 保真形态）；Vimeo 无 maxresdefault 等价形态（img.youtube.com 只服务 YouTube 资源 ID），
// 降级为纯链接（保留标题与 URL，不杜撰第三方缩略图服务）。
function embedFallbackMarkdown(node) {
  const src = String((() => { try { return node.getAttribute('src') || ''; } catch { return ''; } })());
  const title = String((() => { try { return node.getAttribute('title') || node.getAttribute('aria-label') || ''; } catch { return ''; } })())
    .trim().replace(/[[\]]/g, '') || '视频';
  const yt = src.match(/youtube\.com\/embed\/([\w-]+)|youtu\.be\/([\w-]+)/i);
  if (yt) {
    const id = yt[1] || yt[2];
    return `\n\n[![${title}](https://img.youtube.com/vi/${id}/maxresdefault.jpg)](https://www.youtube.com/watch?v=${id})\n\n`;
  }
  const vm = src.match(/player\.vimeo\.com\/video\/(\d+)/i);
  if (vm) return `\n\n[${title}](https://vimeo.com/${vm[1]})\n\n`;
  return ''; // filter 已保证命中 YouTube/Vimeo，防御位
}

// pre → fenced 的代码文本（有 code 子元素取其文本；wp-block-preformatted 无 code 子元素取 pre 文本）
function preCodeTextOf(node) {
  const codeChild = codeChildOf(node);
  return codeChild ? codeChild.textContent : node.textContent;
}


// 转换服务工厂。
// 注释纠偏（borrow:B2 第一步）：TurndownService 默认开启 Markdown 转义（*_[]() 等元字符；代码块/
// 行内代码内免转义），本服务未关闭转义、未调用任何 escape 定制（grep 全 src 无 escape 代码）——
// 产物中的反斜杠转义符来自 turndown 默认行为，并非「转义被禁用」的 bug。
// borrow:B1：rules.tagOverrides（{"tag":"remove"|"keep"|"block"}）用 turndown 原生 API 解释：
//   remove → t.remove(tag)；keep → t.keep(tag)；block → 原生 addRule 替换为空行。
function makeService(rules, tableKey, sourceCellsByTable) {
  const t = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  t.use(gfm);
  // 与 Turndown 和 GFM 的节点、语言及末尾换行约定一致，在用户 block 覆盖前注册。
  t.addRule('pre-code', {
    filter: node => node.nodeName === 'PRE' && node.firstChild?.nodeName === 'CODE',
    replacement: (content, node) => {
      const code = node.firstChild;
      const lang = (code.getAttribute('class') || '').match(/language-(\S+)/)?.[1];
      return fencedCodeBlock(code.textContent, lang);
    },
  });
  const highlightLanguage = /highlight-(?:text|source)-([a-z0-9]+)/;
  t.addRule('highlighted-code', {
    filter: node => node.nodeName === 'DIV' && node.firstChild?.nodeName === 'PRE'
      && highlightLanguage.test(node.className),
    replacement: (content, node) => fencedCodeBlock(node.firstChild.textContent,
      node.className.match(highlightLanguage)[1], true),
  });
  const tagOverrides = (rules && typeof rules.tagOverrides === 'object' && !Array.isArray(rules.tagOverrides))
    ? rules.tagOverrides : null;
  if (tagOverrides) {
    for (const [rawTag, action] of Object.entries(tagOverrides)) {
      const tag = String(rawTag || '').trim().toLowerCase();
      if (!/^[a-z][a-z0-9-]*$/.test(tag)) { log.dim(`tagOverrides 非法标签（${String(rawTag).slice(0, 30)}），跳过`); continue; }
      try {
        if (action === 'remove') t.remove(tag);
        else if (action === 'keep') t.keep(tag);
        else if (action === 'block') t.addRule(`tag-block-${tag}`, { filter: [tag], replacement: () => '\n\n' });
        else log.dim(`tagOverrides 未知动作（${tag}: ${String(action).slice(0, 20)}），跳过`);
      } catch (e) { log.dim(`tagOverrides 应用失败（${tag}）：${e?.message || e}`); }
    }
  }
  // 注意 replacement 签名：(content, node, options)——首参是该节点内容的 markdown，节点在第二位。
  // addRule 即 unshift（后加先命中）：规则优先级 p11-wp-block-code / p11-embed-iframe / p10-data-language
  // 高于内建与 gfm——三者 filter 互不重叠（wp 类名 / YouTube·Vimeo src / data-language），互斥无歧义。
  // P10：data-language → fenced info string（turndown 内建只读 code 的 class=language-*）
  t.addRule('p10-data-language', {
    filter: (node) => node.nodeName === 'PRE' && Boolean(dataLanguageOf(node)),
    replacement: (content, node) => fencedCodeBlock(preCodeTextOf(node), dataLanguageOf(node)),
  });
  // P11①：WP 块形态代码块（markdownToWp.codeHtml 产出 pre.wp-block-code>code.language-x，抓回自发布
  // 站时提语言重建 fenced——round-trip 互逆）；wp-block-preformatted（无 code 子元素）同规则兜住
  t.addRule('p11-wp-block-code', {
    filter: (node) => node.nodeName === 'PRE'
      && /\bwp-block-(?:code|preformatted)\b/.test(String((() => { try { return node.getAttribute('class') || ''; } catch { return ''; } })())),
    replacement: (content, node) => fencedCodeBlock(preCodeTextOf(node), wpCodeLanguageOf(node)),
  });
  // P11②：YouTube/Vimeo 嵌入播放器降级为缩略图/链接（非嵌入 iframe 不命中本规则，维持默认处理）
  t.addRule('p11-embed-iframe', {
    filter: (node) => node.nodeName === 'IFRAME'
      && /youtube\.com\/embed\/|youtu\.be\/|player\.vimeo\.com\//i.test(String((() => { try { return node.getAttribute('src') || ''; } catch { return ''; } })())),
    replacement: (content, node) => embedFallbackMarkdown(node),
  });
  t.addRule('a15-table', { filter: ['table'], replacement: (content, node) => {
    const id = node.getAttribute(tableKey);
    node.removeAttribute(tableKey);
    return gfmTableReplacement(node, sourceCellsByTable.get(id));
  } });
  return t;
}

// A-16①：rules.strip 类型守卫 + P09/P22 两级合并——数组照用并叠加隐式清单（去重保序，用户规则在
// 前、隐式清单兜底在后；空数组沿用旧「回落 DEFAULT_STRIP」口径 = 仅隐式清单）；单个字符串包装为
// [字符串]（LLM 误给单选择器时保住其意图）；其余形态回落 DEFAULT_STRIP 并留痕。
// 合并后的全集进 contentVersionOf 指纹：隐式清单变化同样驱动重转换（P22 两级合并语义）。
function normalizeStrip(raw) {
  if (raw === undefined || raw === null) return DEFAULT_STRIP;
  let user = null;
  if (Array.isArray(raw)) {
    if (!raw.length) return DEFAULT_STRIP; // 与旧口径一致：空 strip 视为未提供
    user = raw.map(s => String(s)).filter(Boolean);
  } else if (typeof raw === 'string' && raw.trim()) {
    log.dim(`rules.strip 为字符串形态，已按单选择器包装：${raw.slice(0, 60)}`);
    user = [raw.trim()];
  } else {
    log.dim(`rules.strip 非法（${Array.isArray(raw) ? 'array' : typeof raw}），回落默认 strip`);
    return DEFAULT_STRIP;
  }
  if (!user.length) return DEFAULT_STRIP;
  const seen = new Set();
  return [...user, ...DEFAULT_STRIP].filter(s => (seen.has(s) ? false : (seen.add(s), true)));
}

// A-22：转换指纹（turndown 版本 + strip/content/tagOverrides 规则哈希）——同输入稳定、规则变化即变化；
// 写入章节 front-matter（base.writeChapter 透传），供发布侧（B-10）与重转换计划按版本过滤。
// BP-02（borrow:llms.txt规范「markdown版本」）：站点直接提供 .md时跳过 HTML→MD转换。
// identity直通必须使用独立指纹域——否则「规则变更」与「直通产物」共用一个哈希，
//改转换规则后既有直通章节会被误判为未变化而跳过重转换。
export const IDENTITY_CONTENT_VERSION = 'cv1-identity';

export function contentVersionOf(rules = {}) {
 if (rules && rules.identity === true) return IDENTITY_CONTENT_VERSION;
 const normalized = {
    content: rules.content ?? null,
    strip: normalizeStrip(rules.strip),
    tagOverrides: (rules.tagOverrides && typeof rules.tagOverrides === 'object' && !Array.isArray(rules.tagOverrides)) ? rules.tagOverrides : null,
  };
  const h = createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 12);
  return `cv1-td${TURNDOWN_VERSION}-${h}`;
}

// BP-02（borrow:llms.txt规范「markdown版本」）：`.md`直通落盘前的归一化——不做 HTML→MD转换。
//仅统一 BOM/换行、清理 skip锚行、去相邻重复块，保留站点自述正文原貌。返回结构与 convertPage
//同形（caller可直接并入章节写入流程），contentVersion使用 identity独立指纹域。
export function convertMarkdownPage({ markdown, title } = {}) {
 const raw = String(markdown ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
 const md = dedupeAdjacentBlocks(postProcessMarkdown(raw)).trim();
 return {
 title: String(title || '').trim() || '(未命名)',
 markdown: md ? md + '\n' : '',
 contentSelector: 'identity',
 images: [],
 passthrough: true,
 contentVersion: IDENTITY_CONTENT_VERSION,
 };
}

//把 HTML正文转为 Markdown，图片本地化
// fetchImpl（§4.8 扩展位，F-07 接通）：可选自定义取图器（引擎路径注入 ctx.http.image——图片下载自动过限流/
// 超时收口）；缺省回退 assets.downloadImage 内建 fetch（同样带超时/安全闸/content-type 守卫）。
export async function convertPage({ html, url, rules = {}, assetsAbsDir, assetsRel = 'assets', dedupeMap, noImages = false, cookieHeader = '', referer = '', fetchImpl, compositePrune = false } = {}) {
  const $ = cheerio.load(html);
  const contentVersion = contentVersionOf(rules); // A-22
  // 修复（2026-10-31）：rules.content 同属 LLM 生成规则（llmAgent SYSTEM_PROMPT 的 rules.content 字段），
  // 非法 CSS 选择器会让 $(sel) 解析抛错掀翻整个 convert——siteCrawl 逐单元用同一份 decision.rules 调
  // convertPage，单个坏选择器即整目标全部章节计失败。与 tocExtractor 对 rules.tocContainer 的容错同构：
  // 回落启发式容器（pickContent）继续转换，并 log.dim 留痕；合法但无匹配仍走下方空结果分支（行为不变）。
  let contentSel = rules.content || pickContent($);
  let el;
  try {
    el = $(contentSel);
  } catch (e) {
    log.dim(`rules.content 非法选择器（${String(rules.content).slice(0, 60)}），回落启发式容器：${e.message}`);
    contentSel = pickContent($);
    el = $(contentSel);
  }
  if (!el.length) {
    return { title: ($('title').text() || '').trim(), markdown: '', contentSelector: contentSel, images: [], contentVersion };
  }
  // 标题：优先正文内 h1，再页面 h1，再 <title>
  const title = (el.find('h1').first().text()
    || $('h1').first().text()
    || $('title').text() || '').trim();

  // strip 即数据（方法论 1.5 最有价值抽象）+ 链接密度剪枝（borrow:A3）。
  // P19（opt-in）：compositePrune:true 时以五因子复合打分剪枝替换单指标链接密度（默认路径零漂移）。
  const strip = normalizeStrip(rules.strip);
  const applyStripAndPrune = (scope) => {
    for (const s of strip) {
      try { scope.find(s).remove(); } catch (e) { log.dim(`strip 选择器无效（${String(s).slice(0, 60)}）：${e?.message || e}`); } // A-16③ 静默 catch 改留痕
    }
    try {
      if (compositePrune) pruneByCompositeScore($, scope);
      else pruneByLinkDensity($, scope);
    } catch (e) { log.dim(`链接密度剪枝失败（继续转换）：${e?.message || e}`); }
  };
  applyStripAndPrune(el);

  // 图片本地化（borrow:A1/A-16② 一次遍历版 + P08/T13① 变体收集版）：
  //   ① 逐 img 收集三处变体 URL：src/data-src（主引用）、srcset/data-srcset（解析取最大尺寸再绝对化）、
  //      data-orig-file（WP 画廊原图指向）；全部绝对化后按 base key（assets.imageBaseKey）归组，
  //      组内按像素评分（assets.imagePixelScore，无尺寸=原图 MAX_SAFE_INTEGER 优先）取最优，
  //      每组只调一次 downloadImage——修复按 URL-hash 去重把 -150x150.jpg 与原图当两张图的问题。
  //   ② 下载成功后组内全部变体 URL 都映射同一 rel（dedupeMap 逐 URL 登记，跨页复用免重下），
  //      节点改写为本地路径并清掉 srcset/data-orig-file 等陈旧变体属性。
  const localizeImages = async (scope) => {
    const bySrc = new Map(); // 变体 URL -> [cheerio 包装节点]
    scope.find('img').each((_, img) => {
      const $img = $(img);
      const src = $img.attr('src') || $img.attr('data-src') || '';
      if (!src || src.startsWith('./')) return; // 已本地化（fallback 重扫场景）：不再重复处理
      const candidates = [src];
      const srcsetRaw = $img.attr('srcset') || $img.attr('data-srcset') || '';
      const bestSrcset = parseSrcset(srcsetRaw).sort((a, b) => b.w - a.w)[0];
      if (bestSrcset && bestSrcset.url) candidates.push(bestSrcset.url);
      const origFile = String($img.attr('data-orig-file') || '').trim();
      if (origFile) candidates.push(origFile);
      const absList = [];
      for (const c of candidates) {
        try {
          const abs = new URL(c, url || undefined).href; // 相对/绝对统一绝对化（data: URI 本身即合法 URL）
          if (/^https?:/i.test(abs)) absList.push(stripUrlCredentials(abs));
          else if (/^data:image\//i.test(abs)) absList.push(abs); // T13⑤：内联图直通 downloadImage 本地化分支
        } catch { continue; }
      }
      for (const abs of absList) {
        if (!bySrc.has(abs)) bySrc.set(abs, []);
        bySrc.get(abs).push($img);
      }
    });
    const images = [];
    // base key 归组 → 组内像素评分取最优（平票=同为原图分时取先登记的主引用），只下载一张
    const groups = new Map(); // baseKey -> { urls, best, bestPx }
    for (const abs of bySrc.keys()) {
      const k = imageBaseKey(abs);
      const g = groups.get(k) || { urls: [], best: null, bestPx: -1 };
      groups.set(k, g);
      g.urls.push(abs);
      const px = imagePixelScore(abs);
      if (g.best === null || px > g.bestPx) { g.best = abs; g.bestPx = px; }
    }
    for (const g of groups.values()) {
      const rel = await downloadImage(g.best, { assetsAbsDir, assetsRel, dedupeMap, baseUrl: url, noImages, cookieHeader, referer: referer || url, fetchImpl });
      if (!rel) continue; // 下载失败/非图片/安全策略拒绝：整组保持远程引用现状，不计入图片改写
      images.push(rel);
      for (const abs of g.urls) {
        if (dedupeMap) dedupeMap.set(abs, rel); // 组内全部变体登记同一产物（跨页/后续变体复用；直测无 dedupeMap 时跳过）
        for (const $img of bySrc.get(abs) || []) {
          if (String($img.attr('src') || '').startsWith('./')) continue; // 已被本页其他组改写
          $img.attr('src', rel)
            .removeAttr('data-src')
            .removeAttr('srcset')
            .removeAttr('data-srcset')
            .removeAttr('data-orig-file');
        }
      }
    }
    return images;
  };
  const images = noImages ? [] : await localizeImages(el);

  // F-21：正文选择器命中多个元素时全部拼接（原实现只取第一个匹配的 HTML，多 article 页面其余内容静默丢失）
  const toMarkdown = (scope) => {
    // 在 Turndown 折叠空白前暂存数据表里的代码，只在序列化副本上标记对应表格。
    const tableKey = 'data-adc-' + randomUUID();
    const sourceCellsByTable = new Map();
    const inner = scope.map((_, n) => {
      const element = $(n);
      if (!element.find('table code').length) return element.html();
      const copy = element.clone();
      copy.find('table').each((_, table) => {
        const t = $(table);
        if (t.parents('table').length || t.find('table').length) return;
        const cells = t.find('th,td').toArray().map(cell => $(cell).find('code').length ? cell : null);
        if (!cells.some(Boolean)) return;
        const id = String(sourceCellsByTable.size);
        sourceCellsByTable.set(id, cells);
        t.attr(tableKey, id);
      });
      return copy.html();
    }).get().join('\n');
    const service = makeService(rules, tableKey, sourceCellsByTable);
    // 外层元素若被整段保留为 HTML，表格替换规则不会消费标记。
    const markdown = service.turndown(inner).replace(new RegExp(' ' + tableKey + '="[0-9]+"', 'g'), '');
    // 转换后处理链（strip 之后、落盘之前）：skip 锚清理 → P20 最小级标题前内容后置 →
    // P21 大链接列表折叠 → borrow:A7 相邻同块去重（先删锚再去重，相邻正文块可借空位合并）。
    // P20/P21 均为保守重排（无非空前置内容/无超阈列表块时逐字节零改动），golden 默认路径不漂移。
    return dedupeAdjacentBlocks(
      collapseLargeLinkLists(
        moveContentBeforeMainHeading(
          postProcessMarkdown(markdown),
        ),
      ),
    );
  };
  let markdown = toMarkdown(el).trim() + '\n';

  // borrow:A6：主抽取空/近空 → 放弃 rules.content 取整 body 过扩充 strip 重跑（fallback:true）。
  // P06 终局守卫（borrow:firecrawl onlyMainContent 提空回退语义）：阈值语义是「空/近空」而非「提短」
  // ——可见字符数 <30 才回退（实测 fixture-site 三页 article 剥空白可见字符 184/125/117，若按
  // 「<200 即回退」会把正常短文档全量误触发 fallback、破坏既有产物基线；30 只兜住真提空/残迹）。
  // 首轮已本地化的图（./ 前缀）在重扫中跳过；首轮范围外的新图照常下载（共享 dedupeMap 不重复落盘）。
  const visibleChars = (s) => String(s).replace(/\s+/g, '').length;
  const VISIBLE_FLOOR = 30;
  let fallback = false;
  if (contentSel !== 'body' && visibleChars(markdown) < VISIBLE_FLOOR) {
    log.warn(`主抽取（${String(contentSel).slice(0, 60)}）产出空/近空（可见字符 ${visibleChars(markdown)}<${VISIBLE_FLOOR}），回退整页 body 重转换`);
    const bodyScope = $('body');
    applyStripAndPrune(bodyScope);
    if (!noImages) await localizeImages(bodyScope);
    const fbMd = toMarkdown(bodyScope).trim() + '\n';
    if (fbMd.trim()) {
      markdown = fbMd;
      contentSel = 'body';
      fallback = true;
    }
  }

  return {
    title: title || '(未命名)',
    markdown,
    contentSelector: contentSel,
    images,
    ...(fallback ? { fallback: true } : {}),
    contentVersion,
  };
}
