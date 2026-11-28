// sitemap 纯解析单测（零网络、零 DB、零文件写入）：契约 + 容错 + 截断/去重 全覆盖
//   ① 基本语义   —— urlset / sitemapindex / lastmod 有值·空值·缺省·先于 loc / children 仅本层 loc
//   ② 容错       —— 命名空间前缀 / CDATA / BOM / XML 声明 / DOCTYPE / 注释 / 大小写 / 属性顺序 / 实体
//   ③ base 解析  —— 相对 loc → 绝对 URL；无 base / 非法 base / 绝对 loc 原样保留
//   ④ 上限与去重 —— maxUrls 截断 / 去重保序 / 重复不消耗容量 / base 归一后去重
//   ⑤ 垃圾输入   —— 空与垃圾 / HTML 错误页 / 深层畸形（未闭合标记、根未闭合、错配嵌套）一律空结构不抛
// 运行：node tests/unit-sitemap.mjs；断言用 node:assert/strict，全部通过退出码 0，任一失败退出码 1。
import { strict as assert } from 'node:assert';
import { parseSitemapXml } from '../src/crawler/sitemap.mjs';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

// ===== ① 基本语义 =====
await test('urlset: 基本解析（含 XML 声明/属性/空白，lastmod 有值与缺省）', () => {
  const doc = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>http://example.com/a</loc>
    <lastmod>2024-01-01</lastmod>
  </url>
  <url><loc>http://example.com/b</loc></url>
</urlset>`;
  assert.deepEqual(parseSitemapXml(doc), {
    urls: [
      { loc: 'http://example.com/a', lastmod: '2024-01-01' },
      { loc: 'http://example.com/b', lastmod: null },
    ],
    children: [],
    isIndex: false,
    truncated: false,
  });
});

await test('lastmod: 有值/纯空白/空标签/先于 loc/缺省', () => {
  const doc = '<urlset>'
    + '<url><loc>http://example.com/1</loc><lastmod>2024-01-02T03:04:05+08:00</lastmod></url>'
    + '<url><loc>http://example.com/2</loc><lastmod>   </lastmod></url>'
    + '<url><loc>http://example.com/3</loc><lastmod></lastmod></url>'
    + '<url><lastmod>2024-01-01</lastmod><loc>http://example.com/4</loc></url>'
    + '<url><loc>http://example.com/5</loc></url></urlset>';
  const r = parseSitemapXml(doc);
  assert.deepEqual(r.urls.map(u => u.lastmod),
    ['2024-01-02T03:04:05+08:00', null, null, '2024-01-01', null], 'lastmod 五种形态');
  assert.deepEqual(r.urls.map(u => u.loc),
    ['http://example.com/1', 'http://example.com/2', 'http://example.com/3', 'http://example.com/4', 'http://example.com/5'], 'loc 顺序');
});

await test('sitemapindex: isIndex=true，children 仅本层 loc（lastmod 忽略，不递归）', () => {
  const doc = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>http://example.com/sm1.xml</loc><lastmod>2024-02-02</lastmod></sitemap>
  <sitemap><loc>http://example.com/sm2.xml</loc></sitemap>
</sitemapindex>`;
  const r = parseSitemapXml(doc);
  assert.equal(r.isIndex, true, 'isIndex');
  assert.deepEqual(r.children, ['http://example.com/sm1.xml', 'http://example.com/sm2.xml'], 'children');
  assert.deepEqual(r.urls, [], 'urls 必为空');
  assert.equal(r.truncated, false, 'truncated');
});

await test('图片扩展: 页面地址和修改日期取自 url 的直接子元素', () => {
  const doc = '<urlset xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">'
    + '<url><loc>/guide</loc><lastmod>2026-05-01</lastmod>'
    + '<image:image><image:loc>/cover.png</image:loc><image:lastmod>2025-01-01</image:lastmod></image:image></url>'
    + '<url><loc>/next</loc></url></urlset>';
  assert.deepEqual(parseSitemapXml(doc).urls, [
    { loc: '/guide', lastmod: '2026-05-01' }, { loc: '/next', lastmod: null },
  ]);
});

await test('图片扩展: 没有页面 loc 的条目不占用 URL 配额', () => {
  const doc = '<urlset><url><image:image><image:loc>/only.png</image:loc></image:image></url>'
    + '<url><loc>/page</loc></url></urlset>';
  assert.deepEqual(parseSitemapXml(doc, { maxUrls: 1 }), {
    urls: [{ loc: '/page', lastmod: null }], children: [], isIndex: false, truncated: false,
  });
});

await test('索引扩展: 嵌套 loc 和 sitemap 不替换或添加子地图', () => {
  const doc = '<sitemapindex><sitemap><loc>/docs.xml</loc>'
    + '<ext:meta><ext:loc>/image.xml</ext:loc></ext:meta></sitemap>'
    + '<ext:meta><sitemap><loc>/other.xml</loc></sitemap></ext:meta></sitemapindex>';
  assert.deepEqual(parseSitemapXml(doc).children, ['/docs.xml']);
});

await test('扩展中的 url 与容器不计为根条目，也不改变文档类型', () => {
  const doc = '<urlset><url><loc>/real</loc><ext:meta><url><loc>/inner</loc></url></ext:meta></url>'
    + '<ext:meta><sitemapindex/><url><loc>/outer</loc></url></ext:meta></urlset>';
  assert.deepEqual(parseSitemapXml(doc), {
    urls: [{ loc: '/real', lastmod: null }], children: [], isIndex: false, truncated: false,
  });
});

await test('双根混排: 首个容器定模式，isIndex 按 sitemapindex 出现判定', () => {
  const doc = '<urlset><url><loc>http://example.com/u</loc></url></urlset>'
    + '<sitemapindex><sitemap><loc>http://example.com/s</loc></sitemap></sitemapindex>';
  const r = parseSitemapXml(doc);
  assert.equal(r.isIndex, true, '出现 sitemapindex 即判 index');
  assert.deepEqual(r.urls.map(u => u.loc), ['http://example.com/u'], 'urlset 先到先得，url 条目照收');
  assert.deepEqual(r.children, [], 'urls 模式下 sitemap 条目不收');
});

await test('自闭合根: <sitemapindex/> 与 <urlset/> 视同开+闭，文档不算截断', () => {
  assert.deepEqual(parseSitemapXml('<sitemapindex xmlns="x"/>'),
    { urls: [], children: [], isIndex: true, truncated: false });
  assert.deepEqual(parseSitemapXml('<urlset/>'),
    { urls: [], children: [], isIndex: false, truncated: false });
});

// ===== ② 容错 =====
await test('命名空间前缀: 混合前缀/无前缀条目与字段', () => {
  const doc = '<x:urlset xmlns:x="u" xmlns:y="v">'
    + '<x:url><x:loc>http://example.com/1</x:loc></x:url>'
    + '<url><y:loc>http://example.com/2</y:loc></url>'
    + '<ns:url><loc>http://example.com/3</loc></ns:url></x:urlset>';
  const r = parseSitemapXml(doc);
  assert.deepEqual(r.urls.map(u => u.loc),
    ['http://example.com/1', 'http://example.com/2', 'http://example.com/3'], '前缀剥离后统一收口');
});

await test('CDATA: 字面直取（实体不解）+ 分段拼接', () => {
  const doc = '<urlset><url>'
    + '<loc><![CDATA[http://example.com/p?a=1&b=2]]></loc>'
    + '<lastmod><![CDATA[2024-05-06]]></lastmod></url>'
    + '<url><loc><![CDATA[http://example.com/]]><![CDATA[q]]></loc></url></urlset>';
  const r = parseSitemapXml(doc);
  assert.equal(r.urls[0].loc, 'http://example.com/p?a=1&b=2', 'CDATA 内 & 不解码');
  assert.equal(r.urls[0].lastmod, '2024-05-06', 'CDATA lastmod');
  assert.equal(r.urls[1].loc, 'http://example.com/q', '多段 CDATA 拼接');
});

await test('实体: 命名/数字字符引用解码，无分号与未知实体原样保留', () => {
  const doc = '<urlset>'
    + '<url><loc>http://example.com/p?x=1&amp;y=2&lt;z&#x2F;w</loc></url>'
    + '<url><loc>http://example.com/raw&amp</loc></url>'
    + '<url><loc>http://example.com/u&amp;unknown;</loc></url></urlset>';
  const r = parseSitemapXml(doc);
  assert.deepEqual(r.urls.map(u => u.loc), [
    'http://example.com/p?x=1&y=2<z/w', // &amp; &lt; &#x2F; 均解码
    'http://example.com/raw&amp',        // 无分号 → 原样
    'http://example.com/u&unknown;',     // 未知实体 → 原样
  ]);
});

await test('大小写/属性顺序/DOCTYPE/注释: 全部容忍', () => {
  const doc = '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<!DOCTYPE urlset>\n<!-- generated at 2024 -->\n'
    + '<URLSET XMLNS="http://www.sitemaps.org/schemas/sitemap/0.9" B="2" A="1" >\n'
    + '  <URL><LOC>http://example.com/up</LOC><LASTMOD>2024-03-03</LASTMOD></URL>\n'
    + '</URLSET >';
  assert.deepEqual(parseSitemapXml(doc), {
    urls: [{ loc: 'http://example.com/up', lastmod: '2024-03-03' }],
    children: [],
    isIndex: false,
    truncated: false,
  });
});

await test('BOM: utf-8 BOM 剥离后正常解析', () => {
  const doc = '\uFEFF<?xml version="1.0"?>\n<urlset><url><loc>http://example.com/bom</loc></url></urlset>';
  const r = parseSitemapXml(doc);
  assert.deepEqual(r.urls.map(u => u.loc), ['http://example.com/bom']);
});

// ===== ③ base 解析 =====
await test('相对 loc: 各形态经 base 解析为绝对 URL，绝对 loc 原样', () => {
  const doc = '<urlset>'
    + '<url><loc>/docs/a.html</loc></url>'
    + '<url><loc>b.html</loc></url>'
    + '<url><loc>../c.html</loc></url>'
    + '<url><loc>//cdn.example.com/d</loc></url>'
    + '<url><loc>https://abs.example.com/e</loc></url></urlset>';
  const r = parseSitemapXml(doc, { base: 'https://example.com/dir/index.html' });
  assert.deepEqual(r.urls.map(u => u.loc), [
    'https://example.com/docs/a.html',   // 根相对
    'https://example.com/dir/b.html',    // 目录相对
    'https://example.com/c.html',        // 上跳
    'https://cdn.example.com/d',         // 协议相对（继承 https）
    'https://abs.example.com/e',         // 绝对地址不受 base 影响
  ]);
});

await test('相对 loc: 无 base / 非法 base / null base 原样保留', () => {
  const doc = '<urlset><url><loc>/x</loc></url></urlset>';
  assert.deepEqual(parseSitemapXml(doc).urls.map(u => u.loc), ['/x'], '无 base');
  assert.deepEqual(parseSitemapXml(doc, { base: 'not-a-base' }).urls.map(u => u.loc), ['/x'], '非法 base 解析失败不抛');
  assert.deepEqual(parseSitemapXml(doc, { base: null }).urls.map(u => u.loc), ['/x'], 'null base');
});

// ===== ④ 上限与去重 =====
const manyUrls = (n) => '<urlset>'
  + Array.from({ length: n }, (_, k) => `<url><loc>http://example.com/${k}</loc></url>`).join('')
  + '</urlset>';

await test('maxUrls: 超出置 truncated 不再收录；恰好等于与默认 500 不置', () => {
  const r = parseSitemapXml(manyUrls(5), { maxUrls: 3 });
  assert.deepEqual(r.urls.map(u => u.loc),
    ['http://example.com/0', 'http://example.com/1', 'http://example.com/2'], '只收前 maxUrls 个');
  assert.equal(r.truncated, true, '超出置标志');
  assert.equal(parseSitemapXml(manyUrls(3), { maxUrls: 3 }).truncated, false, '恰好等于上限不置');
  const d = parseSitemapXml(manyUrls(5));
  assert.equal(d.urls.length, 5, '默认 maxUrls=500 不截断');
  assert.equal(d.truncated, false, '默认不置标志');
});

await test('去重: 保序去重、重复不消耗 maxUrls 容量、base 归一后去重', () => {
  const doc = '<urlset>'
    + '<url><loc>http://example.com/a</loc></url>'
    + '<url><loc>http://example.com/b</loc></url>'
    + '<url><loc>http://example.com/a</loc></url>'
    + '<url><loc>http://example.com/b</loc></url>'
    + '<url><loc>http://example.com/c</loc></url></urlset>';
  const r = parseSitemapXml(doc);
  assert.deepEqual(r.urls.map(u => u.loc),
    ['http://example.com/a', 'http://example.com/b', 'http://example.com/c'], '保序去重');
  assert.equal(r.truncated, false, '去重不置截断');

  const trip = '<urlset>'
    + '<url><loc>http://example.com/a</loc></url>'.repeat(3) + '</urlset>';
  const r2 = parseSitemapXml(trip, { maxUrls: 1 });
  assert.deepEqual(r2.urls.map(u => u.loc), ['http://example.com/a'], '重复不消耗容量');
  assert.equal(r2.truncated, false, '唯一 loc 未超上限');

  const norm = '<urlset>'
    + '<url><loc>/a</loc></url><url><loc>a</loc></url>'
    + '<url><loc>/b</loc></url></urlset>';
  const r3 = parseSitemapXml(norm, { base: 'https://example.com/' });
  assert.deepEqual(r3.urls.map(u => u.loc),
    ['https://example.com/a', 'https://example.com/b'], 'base 解析后同址去重');
});

await test('children: 相对 loc 也经 base 解析且去重', () => {
  const doc = '<sitemapindex>'
    + '<sitemap><loc>/s1.xml</loc></sitemap>'
    + '<sitemap><loc>/s1.xml</loc></sitemap>'
    + '<sitemap><loc>s2.xml</loc></sitemap></sitemapindex>';
  const r = parseSitemapXml(doc, { base: 'https://example.com/maps/' });
  assert.equal(r.isIndex, true);
  assert.deepEqual(r.children, ['https://example.com/s1.xml', 'https://example.com/maps/s2.xml']);
  assert.deepEqual(r.urls, []);
});

await test('opts 容错: 缺省/null opts、maxUrls=0、非法 maxUrls、null base', () => {
  const doc = '<urlset><url><loc>http://example.com/x</loc></url></urlset>';
  assert.equal(parseSitemapXml(doc).urls.length, 1, '缺省 opts');
  assert.equal(parseSitemapXml(doc, null).urls.length, 1, 'null opts 不抛');
  assert.deepEqual(parseSitemapXml(doc, { maxUrls: 0 }),
    { urls: [], children: [], isIndex: false, truncated: true }, 'maxUrls=0 全部截断');
  assert.equal(parseSitemapXml(doc, { maxUrls: Number.NaN }).urls.length, 1, '非法 maxUrls 回落默认 500');
  const neg = parseSitemapXml(doc, { maxUrls: -3 });
  assert.equal(neg.urls.length, 0, '负 maxUrls 收缩为 0');
  assert.equal(neg.truncated, true, '收缩为 0 后唯一 loc 也算超出 → 置标志');
});

// ===== ⑤ 垃圾输入 =====
await test('空与垃圾输入: 一律空结构不抛', () => {
  const junk = ['', '   \n\t  ', null, undefined, 12345, 'plain text without tags', '<>', 'a < b and c > d', '<<>>'];
  for (const x of junk) {
    assert.deepEqual(parseSitemapXml(x),
      { urls: [], children: [], isIndex: false, truncated: false },
      `垃圾输入应返回空结构: ${JSON.stringify(x)}`);
  }
});

await test('HTML 错误页: 含伪 sitemap 注释/正文 url 片段/脚本尖括号也返回空结构', () => {
  const doc = `<!DOCTYPE html>
<html lang="zh">
<head><meta charset="utf-8"><title>404 Not Found</title></head>
<body>
<h1>404</h1>
<p>页面不存在或已迁移。</p>
<!-- <urlset><url><loc>http://example.com/fake</loc></url></urlset> -->
<pre><url><loc>http://example.com/in-pre</loc></url></pre>
<script>if (a < b) { console.log("<urlset>"); }</script>
</body></html>`;
  assert.deepEqual(parseSitemapXml(doc),
    { urls: [], children: [], isIndex: false, truncated: false });
});

await test('深层畸形: 未闭合标记/根未闭合/尾截断 → 一律空结构', () => {
  const cases = [
    '<urlset><url><loc>http://example.com/a',                               // loc 文本中途截断
    '<urlset><url><loc>http://example.com/a</loc></url',                    // 闭合标签中途截断
    '<urlset><url><loc>http://example.com/a</loc></url>',                   // 根元素未闭合
    '<urlset><url><loc>http://example.com/a</loc',                          // loc 闭合标签未完成
    '<urlset><url>',                                                        // 条目未闭合
    '<urlset><url><loc>ok</loc></url></urlset><urlset><url><loc>http://b',  // 第二段截断殃及整份
    '<urlset><url><loc>ok</loc></url></urlset><',                           // 尾部悬空 '<'
    '<![CDATA[never closed',                                                // CDATA 未闭合
    '<urlset><!-- comment never closed',                                    // 注释未闭合
    '<?xml version="1.0"',                                                  // PI 未闭合
  ];
  for (const doc of cases) {
    assert.deepEqual(parseSitemapXml(doc),
      { urls: [], children: [], isIndex: false, truncated: false },
      `截断/畸形应返回空结构: ${doc}`);
  }
});

await test('深层畸形: 错配闭合与错配嵌套 → 残缺条目作废、不抛', () => {
  // loc 被 </lastmod> 抢先错配闭合 → loc 未正常收口 → 条目作废
  assert.deepEqual(parseSitemapXml('<urlset><url><loc>http://a</lastmod></url></urlset>').urls, []);
  // 嵌套 <url> 重置条目且外层 loc 未闭合 → 无有效条目
  assert.deepEqual(parseSitemapXml('<urlset><url><loc><url>x</url></loc></url></urlset>').urls, []);
  // 无容器根的裸条目不收（mode 未定）
  assert.deepEqual(parseSitemapXml('<url><loc>http://a</loc></url>').urls, []);
});

console.log(`\n${passed} 通过 / ${failures.length} 失败`);
if (failures.length) {
  console.log('失败明细：');
  for (const f of failures) console.log(`  - ${f}`);
}
process.exitCode = failures.length ? 1 : 0;
