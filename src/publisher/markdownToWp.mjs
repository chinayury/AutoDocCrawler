// Markdown → WordPress Gutenberg 块 HTML（发布链路核心转换，零依赖）
// 输入方言：本仓 turndown+gfm 产物（见 crawler/converter.mjs）——front-matter、ATX 标题、fenced 代码、
//   GFM 表格、`-`/`1.` 列表（4 空格缩进嵌套）、`>` 引用、`---` 分隔线、行内强调查询 `**` `` ` `` `[]()` `![]()`。
// 输出：WordPress 块编辑器原生块标记（<!-- wp:heading --> 等），文章内容可直接在 Gutenberg 中逐块编辑。
// 设计约束：
//   - 纯函数、同步、零 IO——图片本地路径→MinIO 公网 URL 的改写由上游 publish.mjs 在转换前完成；
//   - 未识别结构一律降级为段落块（宁保守勿丢内容）；所有动态文本经 esc() 转义（与 admin.html 同口径）。
import { sanitize } from '../core/naming.mjs';

// ===== HTML 转义 =====
export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escAttr(s) { return esc(s); }

// ===== URL scheme 白名单（链接 href / 图片 src）=====
// 产物 md 来自不可信页面内容，escAttr 只做 HTML 转义、拦不住危险协议：javascript:/vbscript:/
// data:text/html 原样进入 WP 文章即存储型 XSS（unfiltered_html 账号下 KSES 不生效，预览草稿即触发）。
// 白名单：http(s)/mailto/tel，图片另放行 data:image/*（爬取产物内联图的合法形态）；无 scheme 的
// 相对地址（./x.png、#锚点、//host）放行；白名单外一律中性化为 '#'（保留标签与文案，仅废地址）。
// 判定前先剔除 URL 解析时浏览器会忽略的字符（TAB/LF/CR 全部、首尾 C0 控制符与空格），
// 防 `java\nscript:`、`\x01javascript:` 等解析变体绕过字符串前缀比对。
const RE_URL_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const SAFE_URL_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);
function safeUrl(raw, { allowDataImage = false } = {}) {
  const s = String(raw ?? '');
  const cleaned = s.replace(/[\t\n\r]/g, '').replace(/^[\x00-\x20]+/, '').replace(/[\x00-\x20]+$/, '');
  if (/[\x00-\x1f]/.test(cleaned)) return '#'; // 内部仍含控制符：URL 已损坏（如 java\x00script:），中性化，不向文章属性输出畸形字符
  const m = RE_URL_SCHEME.exec(cleaned);
  if (!m) return s; // 相对地址/锚点/协议相对：无可滥用的 scheme
  const scheme = m[1].toLowerCase();
  if (SAFE_URL_SCHEMES.has(scheme)) return s;
  if (allowDataImage && scheme === 'data' && /^data:image\//i.test(cleaned)) return s;
  return '#';
}

// ===== front-matter：`---\nk: "v"\n---`（naming.fm 产物；值含转义引号）=====
export function parseFrontMatter(md) {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(String(md ?? ''));
  if (!m) return { data: {}, body: String(md ?? '') };
  const data = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_]+):\s*"?(.*?)"?\s*$/.exec(line.trim());
    if (kv) data[kv[1]] = kv[2].replace(/\\"/g, '"');
  }
  return { data, body: md.slice(m[0].length) };
}

// ===== 行内解析：图片/链接/加粗/斜体/行内码/转义 =====
// token 化而非嵌套正则回溯：img → link → code → strong → em 逐层收纳，文本节点 esc()。
const RE_INLINE_IMAGE = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/;
const RE_LINK_TARGET = /^\(([^)\s]+)(?:\s+"([^"]*)")?\)/;

// 按宽度索引反引号，随后只遍历每个闭定界一次。把完整代码段遮在等长空白后，
// 让外层强调、链接查找自己的闭定界时跳过代码内的星号和方括号；渲染仍取原文。
function indexCodeSpans(src) {
  const byLength = new Map();
  for (const match of src.matchAll(/`+/g)) {
    const length = match[0].length;
    if (!byLength.has(length)) byLength.set(length, []);
    byLength.get(length).push(match.index);
  }
  for (const positions of byLength.values()) positions.reverse();
  const ends = new Map();
  const pieces = [];
  const tokens = /\\[\\`*_{}\[\]()#+\-.!>~|]|!\[|\[|\]|`+/g;
  let copied = 0;
  let inLabel = false;
  for (let token; (token = tokens.exec(src));) {
    const mark = token[0];
    const start = token.index;
    if (mark === '![') {
      const image = RE_INLINE_IMAGE.exec(src.slice(start));
      if (image) { tokens.lastIndex = start + image[0].length; continue; }
      inLabel = true;
    } else if (mark === '[') {
      inLabel = true;
    } else if (mark === ']') {
      const target = inLabel && RE_LINK_TARGET.exec(src.slice(start + 1));
      if (target) tokens.lastIndex += target[0].length;
      inLabel = false;
    } else if (mark[0] === '`') {
      const positions = byLength.get(mark.length);
      while (positions?.length && positions.at(-1) <= start) positions.pop();
      const close = positions?.at(-1);
      if (close === undefined) continue;
      ends.set(start, close);
      tokens.lastIndex = close + mark.length;
      pieces.push(src.slice(copied, start), ' '.repeat(tokens.lastIndex - start));
      copied = tokens.lastIndex;
    }
  }
  pieces.push(src.slice(copied));
  return { ends, syntax: pieces.join('') };
}

function inline(src, collapseWhitespace = false) {
  let out = '';
  let i = 0;
  const n = src.length;
  const spans = src.includes('`') ? indexCodeSpans(src) : null;
  const syntax = spans?.syntax ?? src;
  const prose = value => collapseWhitespace ? value.replace(/\s+/g, ' ') : value;
  while (i < n) {
    const ch = src[i];
    // 转义字符：\X → X（turndown 会对 markdown 元字符做反斜杠转义）
    if (ch === '\\' && i + 1 < n && /[\\`*_{}\[\]()#+\-.!>~|]/.test(src[i + 1])) { out += esc(src[i + 1]); i += 2; continue; }
    // CommonMark：开闭必须是等长反引号串；两端都带空格且内容并非全空格时，各去掉一个。
    if (ch === '`') {
      let end = i + 1;
      while (src[end] === '`') end++;
      const width = end - i;
      const close = spans.ends.get(i);
      if (close === undefined) {
        out += src.slice(i, end);
        i = end;
      } else {
        let code = src.slice(end, close);
        if (code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) code = code.slice(1, -1);
        out += `<code>${esc(code)}</code>`;
        i = close + width;
      }
      continue;
    }
    // 图片：![alt](url "title")
    if (ch === '!' && src[i + 1] === '[') {
      const m = RE_INLINE_IMAGE.exec(src.slice(i));
      if (m) {
        out += `<img src="${escAttr(safeUrl(m[2], { allowDataImage: true }))}" alt="${escAttr(prose(m[1]))}"${m[3] ? ` title="${escAttr(prose(m[3]))}"` : ''}/>`;
        i += m[0].length; continue;
      }
    }
    // 链接：[text](url "title")
    if (ch === '[') {
      const end = syntax.indexOf(']', i + 1);
      const target = end >= 0 && RE_LINK_TARGET.exec(src.slice(end + 1));
      if (target) {
        out += `<a href="${escAttr(safeUrl(target[1]))}"${target[2] ? ` title="${escAttr(prose(target[2]))}"` : ''}>${inline(src.slice(i + 1, end), collapseWhitespace)}</a>`;
        i = end + 1 + target[0].length; continue;
      }
    }
    // 加粗：**..**（优先于斜体判定）
    if (ch === '*' && src[i + 1] === '*') {
      const j = syntax.indexOf('**', i + 2);
      if (j > i + 1) { out += `<strong>${inline(src.slice(i + 2, j), collapseWhitespace)}</strong>`; i = j + 2; continue; }
    }
    // 斜体：*..* 或 _.._（T21①：`_` 增加词内禁用判定——CommonMark 对 `_` 的词内定界语义：
    // 紧邻字母/数字/下划线的 `_` 不构成强调定界符。最小实现：开栏 `_` 前紧邻词字符、或闭栏
    // `_` 后紧邻词字符时不成对——snake_case 标识符（前后均为词字符的 _.._ 对）不再被 <em> 化。
    // `*` 维持现状（CommonMark 对 * 无词内禁用）。
    if ((ch === '*' || ch === '_') && src[i + 1] && src[i + 1] !== ch) {
      const isWordChar = c => /[A-Za-z0-9_]/.test(c);
      const opensIntraword = ch === '_' && i > 0 && isWordChar(src[i - 1]);
      if (!opensIntraword) {
        const j = syntax.indexOf(ch, i + 1);
        const closesIntraword = ch === '_' && j + 1 < n && isWordChar(src[j + 1]);
        if (j > i + 1 && !closesIntraword) { out += `<em>${inline(src.slice(i + 1, j), collapseWhitespace)}</em>`; i = j + 1; continue; }
      }
    }
    // 删除线：~~..~~（gfm）
    if (ch === '~' && src[i + 1] === '~') {
      const j = syntax.indexOf('~~', i + 2);
      if (j > i + 1) { out += `<del>${inline(src.slice(i + 2, j), collapseWhitespace)}</del>`; i = j + 2; continue; }
    }
    if (collapseWhitespace && /\s/.test(ch)) {
      out += ' ';
      do { i++; } while (i < n && /\s/.test(src[i]));
      continue;
    }
    out += esc(ch);
    i++;
  }
  return out;
}

// ===== 块渲染 =====
const block = (name, inner, attrs = '') =>
  `<!-- wp:${name}${attrs ? ' ' + attrs : ''} -->\n${inner}\n<!-- /wp:${name} -->`;

function headingHtml(level, text) {
  return block('heading', `<h${level}>${inline(text)}</h${level}>`, `{"level":${level}}`);
}
function paragraphHtml(text) { return block('paragraph', `<p>${inline(text, true)}</p>`); }
function codeHtml(lines, lang) {
  // wp:code 不带语言属性（Gutenberg 原生无此字段），语言以 <code class="language-x"> 提示，编辑器可装语法插件识别
  const cls = lang ? ` class="language-${escAttr(lang)}"` : '';
  return block('code', `<pre class="wp-block-code"><code${cls}>${esc(lines.join('\n'))}</code></pre>`);
}
function quoteHtml(paras) {
  return block('quote', `<blockquote>${paras.map(p => `<p>${inline(p)}</p>`).join('')}</blockquote>`);
}
function hrHtml() { return block('separator', '<hr class="wp-block-separator"/>'); }

// 列表：行收集（缩进层级）→ 嵌套 <ul>/<ol>；turndown 用 4 空格缩进，按 2 空格一档归一
function listHtml(items) {
  const roots = [];
  const stack = [];
  for (const item of items) {
    while (stack.length && stack.at(-1).indent > item.indent) stack.pop();
    let list = stack.at(-1);
    if (list?.indent === item.indent && list.ordered !== item.ordered) {
      stack.pop();
      list = stack.at(-1);
    }
    if (list?.indent !== item.indent) {
      const siblings = list ? list.children.at(-1).sublists : roots;
      list = { indent: item.indent, ordered: item.ordered, start: item.start, children: [] };
      siblings.push(list);
      stack.push(list);
    }
    list.children.push({ text: item.text, sublists: [] });
  }
  return roots.map(list => renderList(list, needsListItemBlocks(list))).join('\n\n');
}

// 旧块迁移会丢失零起点和同一项的多个子列表；这些树直接使用 Gutenberg 列表项块。
function needsListItemBlocks(list) {
  return (list.ordered && list.start !== 1) ||
    list.children.some(li => li.sublists.length > 1 || li.sublists.some(needsListItemBlocks));
}

function renderList(node, itemBlocks, nested = false) {
  const tag = node.ordered ? 'ol' : 'ul';
  const customStart = node.ordered && node.start !== 1;
  const separator = itemBlocks ? '\n\n' : '';
  const lis = node.children.map(li => {
    const sublists = li.sublists.map(sub => renderList(sub, itemBlocks, true)).join('');
    const item = `<li>${inline(li.text)}${sublists}</li>`;
    return itemBlocks ? block('list-item', item) : item;
  }).join(separator);
  const startAttr = customStart ? ` start="${node.start}"` : '';
  const classAttr = itemBlocks ? ' class="wp-block-list"' : '';
  const html = `<${tag}${startAttr}${classAttr}>${lis}</${tag}>`;
  if (nested && !itemBlocks) return html;
  const attrs = { ordered: true };
  if (customStart) attrs.start = node.start;
  return block('list', html, node.ordered ? JSON.stringify(attrs) : '');
}

// 表格：首行表头 + `---|---` 分隔 + 数据行；对齐标记（:---/:---:）解析为 align
// B-01（audit 域4#1）：单元格内的转义竖线 `\|`（GFM 转义）不能当列分隔符——原实现按裸 | 切列，
// `| a \| b | c |` 被切成 3 格（丢列结构/错位）。现先把 `\|` 换成 NUL 占位符再切，切完回填为 `\|`
// 原形态，交 inline() 的转义分支（| 在 :58 转义字符集内）输出 &#124;。占位符选 \u0000：md 正文经
// esc() 不会输出 NUL、正常单元格不含控制符，不与真实内容冲突。
// 顺序关键：先保护 `\|` 再剥行尾 `|`——行尾若是转义竖线（`| a \|`），它是单元格内容不是分隔符。
function tableHtml(lines) {
  const ESC_PIPE = '\u0000';
  const splitRow = l => String(l)
    .replace(/^\s*\|/, '')
    .replace(/\\\|/g, ESC_PIPE)
    .replace(/\|\s*$/, '')
    .split('|')
    .map(c => c.trim().split(ESC_PIPE).join('|'));
  const head = splitRow(lines[0]);
  const aligns = splitRow(lines[1]).map(a => /^:-+:$/.test(a) ? 'center' : a.endsWith(':') ? 'right' : a.startsWith(':') ? 'left' : '');
  const rows = lines.slice(2).map(splitRow);
  const th = head.map((c, i) => `<th${aligns[i] ? ` style="text-align:${aligns[i]}"` : ''}>${inline(c)}</th>`).join('');
  const trs = rows.map(r => `<tr>${r.map((c, i) => `<td${aligns[i] ? ` style="text-align:${aligns[i]}"` : ''}>${inline(c)}</td>`).join('')}</tr>`).join('');
  const table = `<figure class="wp-block-table"><table class="has-fixed-layout"><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table></figure>`;
  return `<!-- wp:table -->\n${table}\n<!-- /wp:table -->`;
}

// 图片独立成段：单独一张图的段落 → wp:image 块（figure 包裹）
function imageOnlyParagraph(text) {
  const m = /^\s*!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)\s*$/.exec(text);
  if (!m) return null;
  return block('image', `<figure class="wp-block-image"><img src="${escAttr(safeUrl(m[2], { allowDataImage: true }))}" alt="${escAttr(m[1])}"${m[3] ? ` title="${escAttr(m[3])}"` : ''}/></figure>`);
}

const RE_HEADING = /^(#{1,6})\s+(.*)$/;
const RE_HR = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
const RE_UL = /^(\s*)[-*+]\s+(.*)$/;
const RE_OL = /^(\s*)(\d+)[.)]\s+(.*)$/;
const RE_QUOTE = /^ {0,3}>\s?(.*)$/;
const RE_TABLE_SEP = /^\s*\|?\s*:?-{2,}[-|\s:]*\|.*$/; // 第二行 | --- | --- |（宽松：至少一竖线）

function openingFence(line) {
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (match && match[1][0] === '`' && match[2].includes('`')) return null;
  return match;
}

// ===== 主入口：Markdown 正文 → Gutenberg 块标记串 =====
export function mdToBlockHtml(md) {
  const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const n = lines.length;
  while (i < n) {
    const line = lines[i];
    // 空行
    if (!line.trim()) { i++; continue; }
    // fenced 代码（``` / ~~~，可 3 个以上；首行可带语言）。T21②：记录开栏围栏的实际长度与字符，
    // 闭合条件改「行内围栏 ≥ 开栏长度且字符相同、且行内只含围栏」——```` 包裹的 ``` 示例
    // （讲解 Markdown 的文档）不再被内层 ``` 提前收栏导致块结构错位。闭合行按 CommonMark
    // 只认围栏本身（可缩进、不可带 info string）。
    {
      const fm = openingFence(line);
      if (fm) {
        const fchar = fm[1][0];
        const flen = fm[1].length;
        const lang = fm[2].trim();
        const body = [];
        i++;
        while (i < n) {
          const cm = /^\s*(`{3,}|~{3,})\s*$/.exec(lines[i]);
          if (cm && cm[1][0] === fchar && cm[1].length >= flen) { i++; break; } // 闭合 fence
          body.push(lines[i]);
          i++;
        }
        out.push(codeHtml(body, lang));
        continue;
      }
    }
    // 标题
    const h = RE_HEADING.exec(line);
    if (h) { out.push(headingHtml(h[1].length, h[2].trim())); i++; continue; }
    // 分隔线
    if (RE_HR.test(line)) { out.push(hrHtml()); i++; continue; }
    // 表格（当前行含 | 且下一行是分隔行）；tbl 形态 = [表头, 分隔行, 数据行...]（tableHtml 依赖该形态）
    if (line.includes('|') && i + 1 < n && RE_TABLE_SEP.test(lines[i + 1])) {
      const tbl = [line, lines[i + 1]];
      i += 2;
      while (i < n && lines[i].includes('|') && lines[i].trim()) { tbl.push(lines[i]); i++; }
      out.push(tableHtml(tbl));
      continue;
    }
    // 引用（连续 > 行合并；内部按空行分段简化处理——turndown 引用块内为纯文本/行内标记）
    const q = RE_QUOTE.exec(line);
    if (q) {
      const paras = [];
      let cur = [];
      while (i < n) {
        const m2 = RE_QUOTE.exec(lines[i]);
        if (!m2) break;
        if (!m2[1].trim() && cur.length) { paras.push(cur.join(' ')); cur = []; }
        else if (m2[1].trim()) cur.push(m2[1].trim());
        i++;
      }
      if (cur.length) paras.push(cur.join(' '));
      out.push(quoteHtml(paras.length ? paras : ['']));
      continue;
    }
    // 列表（连续列表行，含嵌套缩进）
    const ul = RE_UL.exec(line), ol = RE_OL.exec(line);
    if (ul || ol) {
      const items = [];
      while (i < n) {
        const l = lines[i];
        const mu = RE_UL.exec(l), mo = RE_OL.exec(l);
        if (mu) items.push({ indent: Math.floor(mu[1].replace(/\t/g, '    ').length / 2), ordered: false, text: mu[2].trim() });
        else if (mo) {
          // Markdown 有序标记最多九位；更长的旧输入沿用默认序号。
          const start = mo[2].length <= 9 ? Number(mo[2]) : 1;
          items.push({ indent: Math.floor(mo[1].replace(/\t/g, '    ').length / 2), ordered: true, start, text: mo[3].trim() });
        }
        else if (l.trim() && items.length && /^\s{2,}\S/.test(l)) { items[items.length - 1].text += ' ' + l.trim(); } // 列表项续行
        else break;
        i++;
      }
      out.push(listHtml(items));
      continue;
    }
    // 段落：到空行或下一块级起点为止
    const para = [line];
    i++;
    while (i < n) {
      const l = lines[i];
      if (!l.trim()) break;
      if (RE_HEADING.test(l) || RE_HR.test(l) || RE_QUOTE.test(l) || RE_UL.test(l) || RE_OL.test(l) || openingFence(l)) break;
      if (l.includes('|') && i + 1 < n && RE_TABLE_SEP.test(lines[i + 1] || '')) break;
      para.push(l);
      i++;
    }
    const text = para.join(' ').trim();
    // 整段仅一张图 → wp:image；否则段落块
    const img = text.startsWith('![') && imageOnlyParagraph(text.replace(/\s+/g, ' '));
    out.push(img || paragraphHtml(text));
  }
  return out.join('\n\n') + '\n';
}

// ===== 章节标题：front-matter.title > 正文 H1 > 文件名（去 NNN.NNN_ 序号前缀）=====
export function chapterTitle(fmData, body, fileBaseName) {
  const t = String(fmData?.title ?? '').trim();
  if (t) return t;
  const h1 = /^#\s+(.+)$/m.exec(body);
  if (h1) return h1[1].trim();
  return sanitize(fileBaseName.replace(/^\d+(?:\.\d+)?_/, '').trim() || '未命名章节', 120);
}
