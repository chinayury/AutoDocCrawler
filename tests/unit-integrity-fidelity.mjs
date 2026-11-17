// P15 转换保真门禁单测（T05）：integrity.checkContentFidelity 纯函数（与 converter 不共享实现，互相纠错）
//   覆盖：字数损失 >15% 判 ERROR、>5% 判 WARN、正常样本零误报、<pre>/fenced 与 <table>/GFM 守恒、
//         非页面类入参返回 null（pipeline 挂接点零动作）、fence 配对与表格分隔行识别边界。
// 运行：node tests/unit-integrity-fidelity.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import {
  checkContentFidelity, htmlPlainText, markdownPlainText, countFencedBlocks, countGfmTables,
  CHECK_TYPES,
} from '../src/engine/integrity.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

await test('CHECK_TYPES 并列新增 content_fidelity（既有五类不丢）', async () => {
  for (const t of ['record_count', 'required_fields', 'content_truncation', 'pagination', 'time_range']) {
    assert2(CHECK_TYPES.includes(t), `既有校验类型 ${t} 不得丢失`);
  }
  assert2(CHECK_TYPES.includes('content_fidelity'), 'content_fidelity 应入词表');
  assert2(CHECK_TYPES.length === 6, `词表应为 6 类，实际 ${CHECK_TYPES.length}`);
});

await test('正常样本零误报：段落+代码块+表格的 HTML→Markdown 保真转换 level=ok', async () => {
  const html = `<html><body><article>
    <h1>安装指南</h1>
    <p>本文介绍如何安装与配置系统，包含环境准备、依赖安装与初始化步骤的完整说明，正文长度需要超过纯文本阈值的百分之五，这里继续补充足够多的说明文字用于字数损失率的稳定判定，避免短文本的比值抖动造成误报。</p>
    <pre><code class="language-js">const a = 1;</code></pre>
    <table><tr><th>参数</th><th>说明</th></tr><tr><td>host</td><td>主机地址</td></tr></table>
    <p>结尾段落：完成以上步骤后即可正常运行，如遇问题请查阅常见故障排查一节的详细说明，并确认版本号与依赖清单一致。</p>
  </article></body></html>`;
  const markdown = [
    '# 安装指南',
    '',
    '本文介绍如何安装与配置系统，包含环境准备、依赖安装与初始化步骤的完整说明，正文长度需要超过纯文本阈值的百分之五，这里继续补充足够多的说明文字用于字数损失率的稳定判定，避免短文本的比值抖动造成误报。',
    '',
    '```js',
    'const a = 1;',
    '```',
    '',
    '| 参数 | 说明 |',
    '| --- | --- |',
    '| host | 主机地址 |',
    '',
    '结尾段落：完成以上步骤后即可正常运行，如遇问题请查阅常见故障排查一节的详细说明，并确认版本号与依赖清单一致。',
  ].join('\n');
  const r = checkContentFidelity({ html, markdown });
  assert2(r && r.level === 'ok', `正常样本应 level=ok，实际 ${JSON.stringify(r)}`);
  assert2(r.ok === true, 'ok 字段应为 true');
  assert2(r.reasons.length === 0, `零误报不应有 reasons：${JSON.stringify(r.reasons)}`);
  const cb = r.checks.find(c => c.item === 'code_blocks');
  const tb = r.checks.find(c => c.item === 'tables');
  assert2(cb.ok && cb.preCount === 1 && cb.fenceCount === 1, `<pre>/fenced 应 1:1 守恒：${JSON.stringify(cb)}`);
  assert2(tb.ok && tb.tableCount === 1 && tb.mdTableCount === 1, `<table>/GFM 应 1:1 守恒：${JSON.stringify(tb)}`);
});

await test('字数损失 >15% 判 ERROR（产物大面积缺文）', async () => {
  const paras = Array.from({ length: 12 }, (_, i) => `<p>第${i + 1}段正文内容，这里是一段足够长的中文说明文字用于累计源文本字数，保证损失率判定的分母足够大，避免短文本抖动，段落序号${i + 1}。</p>`).join('\n');
  const html = `<html><body><article>${paras}</article></body></html>`;
  const markdown = '第1段正文内容，这里是一段足够长的中文说明文字用于累计源文本字数，保证损失率判定的分母足够大，避免短文本抖动，段落序号1。'; // 仅保留 ~1/12
  const r = checkContentFidelity({ html, markdown });
  assert2(r && r.level === 'error', `大面积缺文应判 ERROR，实际 ${JSON.stringify(r)}`);
  assert2(r.ok === false, 'ERROR 时 ok 应为 false');
  assert2(/纯文本字数损失/.test(r.reasons.join('')), `reasons 应含字数损失文案：${JSON.stringify(r.reasons)}`);
  const tl = r.checks.find(c => c.item === 'text_loss');
  assert2(tl && tl.ok === false && tl.loss > 0.15, `text_loss 检查应失败且损失率 >15%：${JSON.stringify(tl)}`);
});

await test('字数损失 >5% 且 ≤15% 判 WARN（部分段落缺失）', async () => {
  const paras = Array.from({ length: 20 }, (_, i) => `<p>第${i + 1}段正文内容，这里是一段长度完全一致的中文说明文字用于稳定的损失率计算，段落序号${i + 1}。</p>`).join('\n');
  const html = `<html><body><article>${paras}</article></body></html>`;
  // 保留 19/20 段 → 损失 5% < x ≤ 15%（实际 ≈5.5%）
  const kept = Array.from({ length: 19 }, (_, i) => `第${i + 1}段正文内容，这里是一段长度完全一致的中文说明文字用于稳定的损失率计算，段落序号${i + 1}。`).join('\n');
  const r = checkContentFidelity({ html, markdown: kept });
  assert2(r && r.level === 'warn', `约 5.5% 损失应判 WARN，实际 ${JSON.stringify(r)}`);
  assert2(r.ok === false, 'WARN 时 ok 应为 false');
  // 100% 保真 → ok（对照）
  const all = Array.from({ length: 20 }, (_, i) => `第${i + 1}段正文内容，这里是一段长度完全一致的中文说明文字用于稳定的损失率计算，段落序号${i + 1}。`).join('\n');
  const rOk = checkContentFidelity({ html, markdown: all });
  assert2(rOk && rOk.level === 'ok', `全保真样本应 ok，实际 ${JSON.stringify(rOk)}`);
});

await test('<pre> 不守恒判 WARN（源有代码块产物无 fenced）', async () => {
  const html = `<html><body><article>
    <p>${'这是一段足够长的正文说明文字'.repeat(8)}，用于让字数损失率低于 WARN 阈值，只让代码块守恒项触发报警。</p>
    <pre><code>SELECT 1;</code></pre>
  </article></body></html>`;
  const markdown = '这是一段足够长的正文说明文字'.repeat(8) + '，用于让字数损失率低于 WARN 阈值，只让代码块守恒项触发报警。';
  const r = checkContentFidelity({ html, markdown });
  assert2(r && r.level === 'warn', `<pre> 不守恒应判 WARN，实际 ${JSON.stringify(r)}`);
  const cb = r.checks.find(c => c.item === 'code_blocks');
  assert2(cb.ok === false && cb.preCount === 1 && cb.fenceCount === 0, `代码块检查应失败：${JSON.stringify(cb)}`);
  assert2(/fenced 代码块不守恒/.test(r.reasons.join('')), `reasons 应含守恒文案：${JSON.stringify(r.reasons)}`);
});

await test('<table> 不守恒判 WARN（源有数据表产物无 GFM 表）', async () => {
  const html = `<html><body><article>
    <p>${'这是一段足够长的正文说明文字用于损失率阈值'.repeat(6)}，表格守恒项单独触发。</p>
    <table><tr><td>a</td><td>b</td></tr></table>
  </article></body></html>`;
  const markdown = '这是一段足够长的正文说明文字用于损失率阈值'.repeat(6) + '，表格守恒项单独触发。';
  const r = checkContentFidelity({ html, markdown });
  assert2(r && r.level === 'warn', `<table> 不守恒应判 WARN，实际 ${JSON.stringify(r)}`);
  const tb = r.checks.find(c => c.item === 'tables');
  assert2(tb.ok === false && tb.tableCount === 1 && tb.mdTableCount === 0, `表格检查应失败：${JSON.stringify(tb)}`);
});

await test('非页面类入参返回 null：缺 html/缺 markdown/空体（403/404 空章节）零动作', async () => {
  assert2(checkContentFidelity({}) === null, '缺参应返回 null');
  assert2(checkContentFidelity({ html: '<p>x</p>' }) === null, '缺 markdown 应返回 null');
  assert2(checkContentFidelity({ markdown: 'x' }) === null, '缺 html 应返回 null');
  assert2(checkContentFidelity({ html: '', markdown: 'x' }) === null, '空 html（403/404 空体）应返回 null');
  assert2(checkContentFidelity({ html: '<p>x</p>', markdown: '  ' }) === null, '空白 markdown 应返回 null');
  assert2(checkContentFidelity({ html: 123, markdown: 'x' }) === null, '非字符串 html（kb/repo 通道）应返回 null');
});

await test('纯函数边界：fence 配对（长围栏/混用波浪线）与表格分隔行识别', async () => {
  assert2(countFencedBlocks('```\na\n```') === 1, '单围栏应为 1');
  assert2(countFencedBlocks('````\n```inner\n````') === 1, '长围栏包内层三反引号应为 1（不误计）');
  assert2(countFencedBlocks('~~~\na\n~~~\n```\nb\n```') === 2, '波浪线与反引号各 1，共 2');
  assert2(countFencedBlocks('```\n未闭合') === 1, '未闭合开栏计 1（开栏即计数）');
  assert2(countGfmTables('| a | b |\n| --- | --- |\n| 1 | 2 |') === 1, '标准 GFM 表应为 1');
  assert2(countGfmTables('| a | b |\n| :-- | --: |\n| 1 | 2 |') === 1, '对齐分隔行应为 1');
  assert2(countGfmTables('| a | b |\n| 文字行 | 不算 |\n| 1 | 2 |') === 0, '非分隔行不计表');
  assert2(countGfmTables('普通段落没有表格') === 0, '无表格应为 0');
  // 纯文本口径：script/style 内容不计入源文本（避免 JS 代码被当正文抬高源长度造成假损失）
  const html = '<html><head><style>.x{color:red}</style><script>var y=1;</script></head><body><p>正文内容在此</p></body></html>';
  assert2(htmlPlainText(html) === '正文内容在此', `script/style 应剥除：${JSON.stringify(htmlPlainText(html))}`);
  assert2(markdownPlainText('**加粗** 与 `code` 与 [链接](http://x)') === '加粗 与 code 与 链接', `行内记号应剥除：${JSON.stringify(markdownPlainText('**加粗** 与 `code` 与 [链接](http://x)'))}`);
});

// ===== 汇总 =====
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
