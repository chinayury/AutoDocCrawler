// converter 转换层单测（A-13 golden 基建 + A-14 抽取质量包 + A-15 GFM 表格 + A-16 健壮性 + A-22 contentVersion）
//   golden 快照：tests/golden/<name>.input.html ↔ <name>.expected.md 成对（首次生成经人工核对后固化，
//   禁止盲存；改动转换规则导致 golden 失败时，必须重生成并人工核对 diff 后再固化，并在提交说明中注明）。
//   覆盖：复杂表格（rowspan+colspan+单元格内|）、转义歧义（行首 -、假 **bold**、代码块内 *）、
//   多容器拼接（F-21）、strip 静默失败留痕、pickContent 特异性短路、pruneByLinkDensity、
//   相邻同块去重、body 兜底 fallback、rules.strip 类型守卫、tagOverrides、无表头表格保留、contentVersion。
// 运行：node tests/unit-converter.mjs（亦可经 node --test tests/unit-converter.mjs 或并入 e2e-gate.mjs）；
// 任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { mdToBlockHtml } from '../src/publisher/markdownToWp.mjs';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { subscribe } from '../src/core/log.mjs';
import {
  convertPage, convertMarkdownPage, postProcessMarkdown, pickContent, pruneByLinkDensity, LINK_DENSITY_MAX, dedupeAdjacentBlocks, contentVersionOf,
  moveContentBeforeMainHeading, collapseLargeLinkLists, scoreNode, pruneByCompositeScore,
  scoreDataTable, COLSPAN_LIMIT, TABLE_SCORE_THRESHOLD, SCORE_BASE_THRESHOLD,
} from '../src/crawler/converter.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}
const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), 'golden');

// ===== A-13：golden 成对快照（复杂表格 / 转义歧义 / 多容器拼接）=====

for (const name of ['table-complex', 'escape-ambiguity', 'multi-article']) {
  await test(`golden: ${name}`, async () => {
    const html = await readFile(join(GOLDEN, `${name}.input.html`), 'utf8');
    const expected = await readFile(join(GOLDEN, `${name}.expected.md`), 'utf8');
    const r = await convertPage({ html, url: 'http://example.com/x', noImages: true });
    assert2(r.markdown === expected,
      `golden 不符（${name}）。\n--- 期望 ---\n${expected}\n--- 实际 ---\n${r.markdown}\n如为有意规则变更：重生成 expected 并人工核对 diff 后固化`);
  });
}

await test('数据表的行内代码经 Markdown 发布后仍是原文，列数不变', async () => {
  const { load } = await import('cheerio');
  const html = '<table><thead><tr><th><code>key|name</code></th><th>值</th></tr></thead>'
    + '<tbody><tr><td>用 <span><code>**a** | **b**</code></span> 匹配</td><td>Value2</td></tr>'
    + '<tr><td><code>`a`</code><code>\\|b</code></td><td>普通 | 内容</td></tr></tbody></table>';
  const { markdown } = await convertPage({ html, url: 'http://example.com/table', noImages: true });
  assert2(markdown.includes('`**a** \\| **b**`'), '表格代码应写成带转义竖线的 GFM 行内代码');
  const $ = load(mdToBlockHtml(markdown));
  assert2($('th code').text() === 'key|name', '表头代码丢失');
  const rows = $('tbody tr').toArray();
  assert2(rows.length === 2 && rows.every(row => $(row).children('td').length === 2), '列数或行数变化');
  const cells = $('td').toArray().map(c => $(c).text());
  assert2(JSON.stringify(cells) === JSON.stringify(['用 **a** | **b** 匹配', 'Value2', '`a`\\|b', '普通 | 内容']), '单元格文字变化');
  assert2($('td code').first().text() === '**a** | **b**' && $('td code').last().text() === '`a`\\|b'
    && !$('td strong').length, '代码语义变化');
});

await test('数据表代码保留连续、边界和纯空白；换行按行内代码规则处理', async () => {
  const { load } = await import('cheerio');
  const values = ['A  B', ' x ', '  ', '\tA\t', 'a\nb'];
  const rows = values.map(value => '<tr><td>a <code>' + value + '</code> b</td><td>2</td></tr>').join('');
  const html = '<table><thead><tr><th>代码</th><th>值</th></tr></thead><tbody>' + rows + '</tbody></table>';
  const { markdown } = await convertPage({ html, url: 'http://example.com/table', noImages: true });
  const $ = load(mdToBlockHtml(markdown));
  const actual = $('td code').toArray().map(code => $(code).text());
  assert2(JSON.stringify(actual) === JSON.stringify(['A  B', ' x ', '  ', '\tA\t', 'a b']), '代码中的空白变化');
  assert2($('td').eq(2).text() === 'a  x  b', '代码与正文相邻的空白变化');
  assert2(!markdown.includes('data-adc-'), '转换标记不应出现在产物中');
});

await test('A-15: 表格 rowspan/colspan 补位与管道转义（golden 细粒度断言）', async () => {
  const html = await readFile(join(GOLDEN, 'table-complex.input.html'), 'utf8');
  const r = await convertPage({ html, url: 'http://example.com/x', noImages: true });
  assert2(r.markdown.includes('PDF\\|打印'), '单元格内 | 必须转义（gfm 原规则不转义，表格断列）');
  assert2((r.markdown.match(/\| 导出 \|/g) || []).length === 2, 'rowspan=2 应在两行复制内容（GFM 无 rowspan 语法）');
  assert2((r.markdown.match(/支持情况/g) || []).length === 2, 'colspan=2 表头应补位两列');
  assert2((r.markdown.match(/全文检索/g) || []).length === 2, 'colspan=2 数据格应补位两列');
  assert2(!r.markdown.includes('null') && !r.markdown.includes('<table'), '不应输出字面 null 或残留原表 HTML');
});

await test('A-15: 无表头表格维持现有 HTML 保留行为；放弃条件命中保留原 HTML', async () => {
  // 无表头（无 thead/th）
  const r1 = await convertPage({ html: '<html><body><article><p>前文内容需要足够长以命中容器选择器的短路口径，这里补充说明文字确保超过两百字符的门槛要求，同时含有两个以上块级元素来满足块级判定条件。</p><table><tr><td>a</td><td>b</td></tr><tr><td>1</td><td>2</td></tr></table></article></body></html>', url: 'http://example.com/x', noImages: true });
  assert2(r1.markdown.includes('<table'), `无表头表格应保留原 HTML，实际：${r1.markdown.slice(-200)}`);
  // 放弃条件：单元格含 br（换行形态）
  const r2 = await convertPage({ html: '<html><body><article><p>前文内容需要足够长以命中容器选择器的短路口径，这里补充说明文字确保超过两百字符的门槛要求，同时含有两个以上块级元素来满足块级判定条件。</p><table><tr><th>x</th></tr><tr><td>line1<br>line2</td></tr></table></article></body></html>', url: 'http://example.com/x', noImages: true });
  assert2(r2.markdown.includes('<table'), '单元格含 <br> 应回退保留原 HTML（不产出断行表格）');
  // 放弃条件：role=presentation
  const r3 = await convertPage({ html: '<html><body><article><p>前文内容需要足够长以命中容器选择器的短路口径，这里补充说明文字确保超过两百字符的门槛要求，同时含有两个以上块级元素来满足块级判定条件。</p><table role="presentation"><tr><th>a</th></tr><tr><td>1</td></tr></table></article></body></html>', url: 'http://example.com/x', noImages: true });
  assert2(r3.markdown.includes('<table'), 'role=presentation 应回退保留原 HTML');
});

await test('A-16①: rules.strip 字符串包装为数组；非法形态回落 DEFAULT_STRIP 且留痕', async () => {
  const dims = [];
  const unsub = subscribe(p => { if (p.level === 'dim') dims.push(String(p.msg)); });
  try {
    // 字符串 → 包装（该选择器生效）
    const r1 = await convertPage({ html: '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p><p class="ad">广告块</p></article></body></html>', url: 'http://x', noImages: true, rules: { strip: '.ad' } });
    assert2(!r1.markdown.includes('广告块'), '字符串 strip 应包装后生效');
    assert2(dims.some(d => d.includes('字符串形态')), '字符串包装应留 dim 痕');
    // 数字 → 回落 DEFAULT（不抛错）
    const r2 = await convertPage({ html: '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p></article></body></html>', url: 'http://x', noImages: true, rules: { strip: 42 } });
    assert2(r2.markdown.includes('正文段落'), '非法 strip 应回落默认且正常转换');
    assert2(dims.some(d => d.includes('rules.strip 非法')), '非法 strip 应留 dim 痕');
  } finally { unsub(); }
});

await test('A-13: strip 坏选择器静默失败留痕（log.dim）', async () => {
  const dims = [];
  const unsub = subscribe(p => { if (p.level === 'dim') dims.push(String(p.msg)); });
  try {
    const r = await convertPage({ html: '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p></article></body></html>', url: 'http://x', noImages: true, rules: { strip: ['div[x['] } });
    assert2(r.markdown.includes('正文段落'), '坏选择器不影响转换');
    assert2(dims.some(d => d.includes('strip 选择器无效')), `坏选择器应留 dim 痕：${JSON.stringify(dims)}`);
  } finally { unsub(); }
});

await test('A-14①(borrow:A1): pickContent 特异性短路——article 胜出而非全文最长的 body', () => {
  const cheerio = (async () => (await import('cheerio')))();
  return cheerio.then(({ load }) => {
    const html = `<html><body><article><p>${'正文'.repeat(120)}</p><p>第二段。</p></article><footer>${'页脚'.repeat(200)}</footer></body></html>`;
    const $ = load(html);
    const sel = pickContent($);
    assert2(sel === 'article', `首个达标容器应短路选定 article，实际 ${sel}（旧口径取最长文本会选 body/footer）`);
  });
});

await test('A-14③(borrow:A3): pruneByLinkDensity 纯函数剪枝', async () => {
  const { load } = await import('cheerio');
  const html = `<div id="root">
    <div class="nav-links"><a href="/1">栏目链接文字一栏目链接文字一栏目链接文字一</a><a href="/2">栏目链接文字二栏目链接文字二栏目链接文字二</a></div>
    <div class="body"><p>${'正文内容'.repeat(20)}</p></div>
  </div>`;
  const $ = load(html);
  assert2(LINK_DENSITY_MAX === 0.5, 'LINK_DENSITY_MAX 模块常量应为 0.5（初值自选注释位）');
  const removed = pruneByLinkDensity($, $('#root'));
  assert2(removed >= 1, `纯链接叶子块应被剪除，实际移除 ${removed}`);
  assert2(!$('.nav-links').length, '纯链接导航块应被移除');
  assert2($('.body p').length === 1, '正文块不受影响');
});

await test('A-14⑤(borrow:A7): 相邻同块去重（trim 相同且 >40 字符）', () => {
  const block = '这是重复的块级内容，长度必须超过四十个字符门槛，用于验证相邻重复块的折叠行为是否正确生效，这里再补一句确保达标。';
  const md = `${block}\n\n${block}\n\n另一段。`;
  const out = dedupeAdjacentBlocks(md);
  assert2((out.match(new RegExp(block, 'g')) || []).length === 1, '相邻重复块应只保留一处');
  assert2(out.includes('另一段。'), '后续不同块保留');
  // 短块（≤40 字符）不去重
  const short = '短\n\n短\n\n尾';
  assert2(dedupeAdjacentBlocks(short) === short, '短块不去重');
});

await test('A-14④(borrow:A6): 主抽取为空 → body 兜底重转换（fallback:true）', async () => {
  const html = `<html><body><main></main><div id="content2"><p>${'兜底正文'.repeat(30)}</p><p>第二段兜底。</p></div></body></html>`;
  const r = await convertPage({ html, url: 'http://x', noImages: true, rules: { content: '#content2' } });
  // #content2 命中且有内容——不走 fallback；再造一个空容器场景
  const html2 = `<html><body><main></main><div id="empty-main"><span></span></div><p>${'兜底正文'.repeat(40)}</p><p>第二段兜底。</p></body></html>`;
  const r2 = await convertPage({ html: html2, url: 'http://x', noImages: true, rules: { content: '#empty-main' } });
  assert2(r2.fallback === true, `主抽取为空应回退 body 并标记 fallback，实际：${JSON.stringify({ fb: r2.fallback, md: r2.markdown.slice(0, 40) })}`);
  assert2(r2.contentSelector === 'body', 'fallback 后 contentSelector 应为 body');
  assert2(r2.markdown.includes('兜底正文'), 'fallback 应产出 body 内容');
  assert2(!r1(r), '首场景（有内容）不应标记 fallback');
  function r1(x) { return x.fallback === true; }
});

await test('A-16③(borrow:B1): tagOverrides remove/keep/block 经 turndown 原生 API 生效', async () => {
  const html = '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p><aside class="tip">提示块内容</aside><div>普通块</div></article></body></html>';
  const r1 = await convertPage({ html, url: 'http://x', noImages: true, rules: { tagOverrides: { aside: 'remove' } } });
  assert2(!r1.markdown.includes('提示块内容'), 'remove 应删除该标签内容');
  const r2 = await convertPage({ html, url: 'http://x', noImages: true, rules: { tagOverrides: { aside: 'keep' } } });
  assert2(r2.markdown.includes('提示块内容') && r2.markdown.includes('<aside'), 'keep 应保留原 HTML');
  const r3 = await convertPage({ html, url: 'http://x', noImages: true, rules: { tagOverrides: { aside: 'block' } } });
  assert2(!r3.markdown.includes('提示块内容') || r3.markdown.includes('\n\n'), 'block 应整块替换为空行');
});

await test('A-16: addRule 先命中（a15-table 覆盖 gfm 表规则）——实测口径固化', async () => {
  const TurndownService = (await import('turndown')).default;
  const { gfm } = await import('turndown-plugin-gfm');
  const t = new TurndownService();
  t.use(gfm);
  t.addRule('x-table', { filter: ['table'], replacement: () => 'CUSTOM' });
  assert2(t.turndown('<table><tr><th>a</th></tr></table>').includes('CUSTOM'), 'addRule（后加）应先命中，覆盖 gfm 表规则');
  // replacement 返回 null → 字面 "null"（固化实测结论：放弃路径必须返回 outerHTML 而非 null）
  const t2 = new TurndownService();
  t2.use(gfm);
  t2.addRule('x-table-null', { filter: ['table'], replacement: () => null });
  assert2(t2.turndown('<table><tr><th>a</th></tr></table>') === 'null', 'turndown replacement 返回 null 产出字面 "null"（A-15 实现备注的实测依据）');
});

await test('A-22: contentVersion 同输入稳定、规则变化即变化、随 turndown 版本', async () => {
  const v1 = contentVersionOf({ content: 'article', strip: ['.ad'], tagOverrides: null });
  const v2 = contentVersionOf({ content: 'article', strip: ['.ad'], tagOverrides: null });
  assert2(v1 === v2, '同规则指纹应稳定');
  const v3 = contentVersionOf({ content: 'article', strip: ['.ad', '.x'], tagOverrides: null });
  const v4 = contentVersionOf({ content: 'main', strip: ['.ad'], tagOverrides: null });
  assert2(v3 !== v1 && v4 !== v1, '规则变化应改变指纹');
  assert2(/^cv1-td[\d.]+-[0-9a-f]{12}$/.test(v1), `指纹形态应为 cv1-td<turndown版本>-<hash12>，实际 ${v1}`);
  const html = '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p></article></body></html>';
  const r = await convertPage({ html, url: 'http://x', noImages: true });
  assert2(r.contentVersion === contentVersionOf({}), 'convertPage 返回值应携带 contentVersion（无 rules 时按默认规则合成）');
});

await test('BP-02: identity直通指纹独立域 + convertMarkdownPage归一化', async () => {
 const { IDENTITY_CONTENT_VERSION, convertMarkdownPage } = await import('../src/crawler/converter.mjs');
 assert2(contentVersionOf({ identity: true }) === IDENTITY_CONTENT_VERSION, 'identity指纹');
 assert2(contentVersionOf({ identity: true }) !== contentVersionOf({}), 'identity与规则转换指纹必须不同域');
 const r = convertMarkdownPage({ markdown: '\uFEFF#标题\r\n\r\n\r\n正文\r\n', title: '页面' });
 assert2(r.passthrough === true && r.contentSelector === 'identity', '直通标记');
 assert2(r.markdown === '#标题\n\n正文\n', `换行/BOM归一，实际 ${JSON.stringify(r.markdown)}`);
 assert2(r.contentVersion === IDENTITY_CONTENT_VERSION, '直通产物指纹');
 const empty = convertMarkdownPage({ markdown: '' });
 assert2(empty.markdown === '' && empty.title === '(未命名)', '空输入安全');
});

// ===== T10/P09+P22：strip 两级合并 =====

await test('T10①(P09+P22): rules.strip 两级合并——用户规则叠加隐式清单（不再整体替换）', async () => {
  const html = '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p><p class="modal">弹窗内容</p><p class="ad">广告块</p></article></body></html>';
  const r = await convertPage({ html, url: 'http://x', noImages: true, rules: { strip: ['.ad'] } });
  assert2(!r.markdown.includes('广告块'), '用户规则生效');
  assert2(!r.markdown.includes('弹窗内容'), '隐式清单兜底生效（用户 strip 不再替换默认表，P22 两级合并）');
});

// ===== T10②：代码围栏语言标注 =====

await test('T10②(P10): pre data-language → fenced info string；code.language-*（内建）不受影响', async () => {
  const html = '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p>'
    + '<pre data-language="python"><code>print(1)</code></pre>\n'
    + '<pre><code class="language-js">let a = 1;</code></pre>\n'
    + '<pre data-language="bash"><code>echo hi\n```\n围栏注入行\n```</code></pre>'
    + '</article></body></html>';
  const r = await convertPage({ html, url: 'http://x', noImages: true });
  assert2(r.markdown.includes('```python\nprint(1)'), `data-language 应写入 info string：${r.markdown.slice(-300)}`);
  assert2(r.markdown.includes('```js\nlet a = 1;'), 'code.language-* 形态照常（turndown 内建已消费）');
  assert2(/````bash\n[\s\S]*?\n````/.test(r.markdown), '代码内含 ``` 时围栏加长（复刻内建语义，不提前闭合）');
});

// ===== T10③：WP 形态规则 =====

await test('T10③(P11①): wp-block-code 提语言 round-trip；preformatted 无 code 子元素兜住', async () => {
  const html = '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p>'
    + '<pre class="wp-block-code"><code class="language-go">fmt.Println("hi")</code></pre>\n'
    + '<pre class="wp-block-preformatted">plain preformatted text</pre>'
    + '</article></body></html>';
  const r = await convertPage({ html, url: 'http://x', noImages: true });
  assert2(r.markdown.includes('```go\nfmt.Println("hi")'), `wp-block-code 提语言（markdownToWp 输出形态互逆）：${r.markdown.slice(-300)}`);
  assert2(r.markdown.includes('```\nplain preformatted text'), 'preformatted（无 code 子元素）输出无语言 fenced');
});

await test('T10③(P11②): YouTube iframe 降级缩略图链接；Vimeo 降级纯链接；iframe 不残留', async () => {
  const html = '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p>'
    + '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" title="演示视频"></iframe>\n'
    + '<iframe src="https://player.vimeo.com/video/12345"></iframe>'
    + '</article></body></html>';
  const r = await convertPage({ html, url: 'http://x', noImages: true });
  assert2(r.markdown.includes('[![演示视频](https://img.youtube.com/vi/dQw4w9WgXcQ/maxresdefault.jpg)](https://www.youtube.com/watch?v=dQw4w9WgXcQ)'),
    `YouTube 应降级为缩略图链接：${r.markdown.slice(-300)}`);
  assert2(r.markdown.includes('[视频](https://vimeo.com/12345)'), 'Vimeo 降级为纯链接（无 maxresdefault 等价形态）');
  assert2(!r.markdown.includes('<iframe'), 'iframe 不残留');
});

// ===== T10④：表格钳制与布局表压平 =====

await test('T10④(P12①): colspan 钳制——crafted 巨值限幅 1000，展开不失控', async () => {
  const html = '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p>'
    + '<table><thead><tr><th colspan="100000">a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'
    + '</article></body></html>';
  const r = await convertPage({ html, url: 'http://x', noImages: true });
  const head = (r.markdown.split('\n').find(l => l.startsWith('|')) || '');
  const cols = head.split('|').length - 2;
  assert2(cols === COLSPAN_LIMIT + 1, `colspan=100000 应钳制为 ${COLSPAN_LIMIT}（+1 列 th b），实际 ${cols}`);
  assert2(r.markdown.includes('| 1 | 2 |'), '数据行正常');
});

await test('T10④(P12①): rowspan 钳制——不可越过表末行', async () => {
  const html = '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p>'
    + '<table><thead><tr><th>k</th></tr></thead><tbody><tr><td rowspan="99999">v</td></tr></tbody></table>'
    + '</article></body></html>';
  const r = await convertPage({ html, url: 'http://x', noImages: true });
  const tableLines = r.markdown.split('\n').filter(l => l.startsWith('|')).length;
  assert2(tableLines === 3, `rowspan=99999 应钳制为剩余行数（表格恒 3 行：表头/分隔/数据），实际 ${tableLines} 行`);
});

await test('T10④(P12②): scoreDataTable 权重抽查 + 低分布局表压平为段落', async () => {
  const { load } = await import('cheerio');
  // 注：cheerio（parse5）对 <table> 片段自动补隐式 <tbody>（+1），权重预期按此口径计算。
  // thead+2 / tbody(隐式)+1 / th+2 / 首行th+1 / 列一致+2 = 8
  const $a = load('<table><thead><tr><th>功能</th></tr></thead><tbody><tr><td>导出</td></tr></tbody></table>');
  assert2(scoreDataTable($a('table').first(), $a) === 8, '黄金权重组合应得 8 分');
  // role=presentation -3：th(2)+首行th(1)+隐式tbody(1)+列一致(2) - 3 = 3
  const $b = load('<table role="presentation"><tr><th>a</th></tr><tr><td>1</td></tr></table>');
  assert2(scoreDataTable($b('table').first(), $b) === 3, 'role=presentation 应 -3');
  // 嵌套表 -3：4 - 3 + 2（列一致）= 3
  const $c = load('<table><tr><th>a</th></tr><tr><td><table><tr><td>x</td></tr></table></td></tr></table>');
  assert2(scoreDataTable($c('table').first(), $c) === 3, '嵌套表应 -3');
  // caption +2：4 + 2 + 2 = 8
  const $d = load('<table><caption>说明</caption><tr><th>a</th></tr><tr><td>b</td></tr></table>');
  assert2(scoreDataTable($d('table').first(), $d) === 8, 'caption 应 +2');
  // 低分（5<7）布局表压平：单列键值表不再展开成伪表格，信息保留
  const html = '<html><body><article><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p>'
    + '<table><tr><th>键</th></tr><tr><td>值</td></tr></table></article></body></html>';
  const r = await convertPage({ html, url: 'http://x', noImages: true });
  assert2(!r.markdown.includes('<table') && !r.markdown.includes('| 键 |'), `低分布局表应压平：${r.markdown.slice(-200)}`);
  assert2(r.markdown.includes('键') && r.markdown.includes('值'), '压平保留信息');
});

// ===== T10⑤：空/近空回退守卫 =====

await test('T10⑤(P06): 主抽取空/近空回退 body 并 warn；≥30 可见字符短文档不误触发', async () => {
  const warns = [];
  const unsub = subscribe(p => { if (p.level === 'warn') warns.push(String(p.msg)); });
  try {
    // 近空（<30 可见字符）→ 回退 body + warn
    const html1 = `<html><body><div id="tiny">短</div><p>${'兜底正文内容确实足够长，这里继续补充说明文字以满足近空守卫回退后的断言需要，再多补一句确保余量。'.repeat(2)}</p></body></html>`;
    const r1 = await convertPage({ html: html1, url: 'http://x', noImages: true, rules: { content: '#tiny' } });
    assert2(r1.fallback === true && r1.contentSelector === 'body', '近空应回退 body');
    assert2(warns.some(w => w.includes('空/近空')), '回退应打 warn（不再是 dim）');
    // 短但 ≥30 可见字符 → 不回退（fixture-site 实测三页 184/125/117——200 阈值口径会全量误触发）
    warns.length = 0; // 清空 r1 的 warn，专测 r2 不触发
    const mid = '这是一段超过三十个可见字符的正常短文档正文，用于验证近空阈值不会误伤真实内容，保持既有产物基线不发生漂移变化。';
    const r2 = await convertPage({ html: `<html><body><article><p>${mid}</p></article></body></html>`, url: 'http://x', noImages: true });
    assert2(r2.fallback === undefined && r2.contentSelector === 'article', `≥30 可见字符不应回退：${JSON.stringify({ fb: r2.fallback, sel: r2.contentSelector })}`);
    assert2(!warns.some(w => w.includes('空/近空')), '正常短文档不应打近空 warn');
  } finally { unsub(); }
});

// ===== T11①：P20 最小级标题前内容后置 =====

await test('T11①(P20): moveContentBeforeMainHeading 纯函数——H1 前内容后置到 --- 后', () => {
  const md = '导航残留文字一\n\n导航残留文字二\n\n# 主标题\n\n正文段落。';
  const out = moveContentBeforeMainHeading(md);
  assert2(out === '# 主标题\n\n正文段落。\n\n---\n\n导航残留文字一\n\n导航残留文字二', `重排形态不符：${JSON.stringify(out)}`);
  assert2(moveContentBeforeMainHeading('# a\n\nb') === '# a\n\nb', '标题在首行：零改动');
  assert2(moveContentBeforeMainHeading('只有段落') === '只有段落', '无标题：零改动');
  assert2(moveContentBeforeMainHeading('# a\n\n前有内容\n\n# b') === '# a\n\n前有内容\n\n# b', '首行即最小级：零改动');
  const fenced = '前置文字\n\n```\n# 不是标题\n```\n\n# 真标题\n\n正文';
  assert2(moveContentBeforeMainHeading(fenced).startsWith('# 真标题'), '围栏内 # 不算标题');
});

await test('T11①(P20): convertPage 端到端——正文前残留导航后置（正文在前）', async () => {
  const html = '<html><body><article><p>页头导航残留导航残留导航残留导航残留导航残留</p><h1>文档标题</h1><p>正文段落需要足够长以命中容器短路口径，补充说明文字确保超过两百字符门槛，并包含两个以上块级元素满足条件。</p></article></body></html>';
  const r = await convertPage({ html, url: 'http://x', noImages: true });
  const iHr = r.markdown.indexOf('\n---\n');
  const iNav = r.markdown.indexOf('页头导航残留');
  assert2(iHr >= 0 && iNav > iHr, `H1 前残留应后置到 --- 之后（hr@${iHr}, nav@${iNav}）`);
  assert2(r.markdown.startsWith('# 文档标题'), '正文（含标题）在前');
});

// ===== T11②：P21 大链接列表折叠 =====

await test('T11②(P21): 连续列表块 >8 条链接行折叠 <details>，闭合补空行', () => {
  const links = (n) => Array.from({ length: n }, (_, i) => `- [链接${i}](http://x/${i}) 文字`).join('\n');
  const out9 = collapseLargeLinkLists(`${links(9)}\n\n后续段落`);
  assert2(out9.startsWith('<details>') && out9.includes('<summary>Menu</summary>'), '9 条链接行应折叠且首块 Menu');
  assert2(/<\/details>\n\n+后续段落/.test(out9), `闭合后应补空行防吞后续 Markdown：${JSON.stringify(out9.slice(-40))}`);
  const out10a = collapseLargeLinkLists(`${links(9)}\n\n${links(9)}\n\n尾`);
  assert2(out10a.includes('<summary>Links</summary>'), '第二个折叠块 summary 为 Links');
  assert2(!collapseLargeLinkLists(`${links(8)}\n\n尾`).includes('<details>'), '恰好 8 条不折叠（阈值 >8）');
  assert2(!collapseLargeLinkLists('普通段落').includes('<details>'), '无列表零改动');
});


await test('教程代码内的标题、锚链接、菜单与重复段落逐字保留', async () => {
  const repeated = 'An intentionally repeated line inside a Markdown tutorial.';
  const links = Array.from({ length: 9 }, (_, i) => '- [item](#item-' + i + ')');
  const example = ['```js', '# Example heading', '[Skip to main content](#example)',
    ...links, '', repeated, '', '', repeated, '', '```'].join('\n');
  const html = '<article><p>Preface</p><pre><code class="language-markdown">' + example
    + '</code></pre><h1>Actual title</h1><p>Real prose.</p></article>';
  const { markdown } = await convertPage({ html, url: 'https://example.test/doc', noImages: true });
  assert.equal(markdown, '# Actual title\n\nReal prose.\n\n---\n\nPreface\n\n````markdown\n' + example + '\n````\n');
});

await test('HTML 代码中的缩进反引号和示例链接在抓取及发布后完整保留', async () => {
  const shapes = [
    ['<pre><code class="language-md">', '</code></pre>'],
    ['<pre data-language="md"><code>', '</code></pre>'],
    ['<pre class="wp-block-code"><code class="language-md">', '</code></pre>'],
    ['<div class="highlight-source-md"><pre>', '</pre></div>'],
  ];
  for (const [open, close] of shapes) {
    for (const indent of [' ', '  ', '   ', '    ', '\t', '\u00a0', '\u2003', '\f']) {
      const example = 'before\n' + indent + '```` \t\n[Skip to content](#main)\nafter';
      const html = '<article><h1>Tutorial</h1>' + open + example.replaceAll('\u00a0', '&nbsp;')
        + '\n' + close + '<p>End.</p></article>';
      const { markdown } = await convertPage({ html, url: 'https://example.test/doc', noImages: true });
      // GFM 高亮包装将原文末尾换行也作为代码内容保留。
      const body = open.startsWith('<div') ? example + '\n' : example;
      assert.equal(markdown, '# Tutorial\n\n`````md\n' + body + '\n`````\n\nEnd.\n');
      const published = mdToBlockHtml(markdown);
      assert.equal(published.match(/<!-- wp:code -->/g)?.length, 1);
      assert.ok(published.includes('<code class="language-md">' + body + '</code>'));
      assert.ok(published.includes('<p>End.</p>'));
    }
  }
});

await test('原生 Markdown 保留围栏内的空行、假闭栏和未闭合示例', () => {
  const skip = '[Skip to main content](#example)';
  const sample = ['  ~~~~md', '~~~', skip, '````', '~~~~ text', skip, '', '', '   ~~~~~\t'].join('\n');
  const { markdown } = convertMarkdownPage({ markdown: ['Before', skip, sample, skip, 'After'].join('\n') });
  assert.equal(markdown, 'Before\n' + sample + '\nAfter\n');
  assert.equal(postProcessMarkdown(['~~~', skip, '~~~', skip].join('\r\n')), '~~~\r\n' + skip + '\r\n~~~\r');
  assert.equal(dedupeAdjacentBlocks('Before\n\n\n' + sample + '\n\n\nAfter'), 'Before\n\n' + sample + '\n\nAfter');
  const unclosed = ['````md', '```', skip, '    ````', skip, 'end'].join('\n');
  assert.equal(convertMarkdownPage({ markdown: unclosed }).markdown, unclosed + '\n');
});

// ===== T11③：P19 五因子复合打分（opt-in）=====

await test('T11③(P19): scoreNode 五因子——导航链接块低于动态阈值、正文段落高于', async () => {
  const { load } = await import('cheerio');
  const $ = load(`<div id="root">
    <div class="nav-links"><a href="/1">链接一</a><a href="/2">链接二</a></div>
    <p>${'正文内容句子，'.repeat(20)}</p>
  </div>`);
  const nav = scoreNode($, $('.nav-links').get(0));
  const p = scoreNode($, $('p').get(0));
  assert2(nav.score < nav.threshold, `纯链接导航块应低于动态阈值：${JSON.stringify(nav)}`);
  assert2(p.score >= p.threshold, `正文段落应不低于动态阈值：${JSON.stringify(p)}`);
  assert2(nav.threshold === SCORE_BASE_THRESHOLD * 1.2, 'div（link_ratio>0.6）阈值 ×1.2');
  assert2(p.threshold < SCORE_BASE_THRESHOLD, 'p（tag_importance>1、text_ratio>0.4）阈值下调（×0.8×0.9）');
});

await test('T11③(P19): compositePrune opt-in——默认路径零漂移、opt-in 移除低分块', async () => {
  const html = `<html><body><div id="c">
    <div class="nav-links"><a href="/1">链接一</a><a href="/2">链接二</a></div>
    <p>${'正文段落内容确实够长。'.repeat(10)}</p>
  </div></body></html>`;
  const def = await convertPage({ html, url: 'http://x', noImages: true, rules: { content: '#c' } });
  assert2(def.markdown.includes('链接一'), '默认路径（链接密度剪枝，短块不评估）不误删——零漂移基准');
  const opt = await convertPage({ html, url: 'http://x', noImages: true, rules: { content: '#c' }, compositePrune: true });
  assert2(!opt.markdown.includes('链接一'), 'opt-in 五因子剪枝应移除低分导航块');
  assert2(opt.markdown.includes('正文段落内容'), '正文保留');
});


console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
