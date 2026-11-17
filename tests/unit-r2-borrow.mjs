// 第二轮同类项目借鉴（R2）落地点单元测试——纯函数面，零网络零 IO。
// 运行：node tests/unit-r2-borrow.mjs；断言失败即非零退出。
// 覆盖：
//   ① robots 尾斜杠意图补判（borrow:R2-2，firecrawl robots-txt.ts 窄口径移植）：
//      正常（核心意图补判/query 参与）、边界（斜杠结尾不构造变体、锚定规则不误扩）、
//      异常安全（显式 Allow 例外不被推翻、畸形 URL 兜底放行）；
//   ② converter skip 锚行清理（borrow:R2-1，firecrawl removeSkipToContentLinks 思路移植）：
//      正常（英文/中文 skip 锚删除）、边界（围栏内保留、非整行/普通锚保留）、异常（空输入）。
import { parseRobots, evaluate } from '../src/crawler/robotsTxt.mjs';
import { postProcessMarkdown } from '../src/crawler/converter.mjs';

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok - ${msg}`); }
  else { failed++; console.error(`  FAIL - ${msg}`); }
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(a === e, `${msg}${a === e ? '' : `（期望 ${e}，实际 ${a}）`}`);
}

// ============ ① robots 尾斜杠意图补判 ============
console.log('\n== robots 尾斜杠意图补判（borrow:R2-2）==');
{
  // 正常：目录型 Disallow 挡住无尾斜杠入口（RFC 字面放行、意图补判改禁）
  const r1 = parseRobots('User-agent: *\nDisallow: /private/\n');
  eq(evaluate(r1, 'https://s.com/private').allowed, false, 'Disallow:/private/ 挡住无尾斜杠入口 /private');
  eq(evaluate(r1, 'https://s.com/private').rule, '/private/', '改判时 rule 记变体命中模式');
  eq(evaluate(r1, 'https://s.com/private/').allowed, false, '带尾斜杠变体照常字面判禁');
  eq(evaluate(r1, 'https://s.com/private/sub/page').allowed, false, '目录子页照常判禁');
  eq(evaluate(r1, 'https://s.com/public/page').allowed, true, '无关路径不受影响');
  // query 参与：变体为 pathname+'/' 与 search 拼接
  eq(evaluate(r1, 'https://s.com/private?x=1').allowed, false, '带 query 的无斜杠路径同样补判');
  // 边界：pathname 已以 / 结尾 → 不构造变体（行为与字面一致）
  eq(evaluate(r1, 'https://s.com/private/').allowed, false, '斜杠结尾路径单次评估收口');
  // 边界：根路径不构造变体
  const rRoot = parseRobots('User-agent: *\nDisallow: //\n');
  eq(evaluate(rRoot, 'https://s.com/').allowed, true, '根路径不做变体补判（空 Disallow 语义不变）');
  // 异常安全：显式 Allow 例外不被推翻（窄口径核心）
  const r2 = parseRobots('User-agent: *\nDisallow: /p/\nAllow: /p\n');
  eq(evaluate(r2, 'https://s.com/p').allowed, true, '显式 Allow 精确命中无斜杠路径 → 不改判');
  const r3 = parseRobots('User-agent: *\nDisallow: /sec/\nAllow: /\n');
  eq(evaluate(r3, 'https://s.com/sec').allowed, true, '全局 Allow 命中 → 维持 RFC 字面放行');
  const r4 = parseRobots('User-agent: *\nAllow: /only$\nDisallow: /\n');
  eq(evaluate(r4, 'https://s.com/only').allowed, true, '锚定 Allow 例外不被变体检查推翻');
  // 异常安全：字面已禁的路径结论不变（补判只收紧不放宽）
  const r5 = parseRobots('User-agent: *\nDisallow: /a\nAllow: /a/b\n');
  eq(evaluate(r5, 'https://s.com/a/b').allowed, true, '更长 Allow 字面覆盖照常生效');
  eq(evaluate(r5, 'https://s.com/a').allowed, false, '字面已禁路径不受补判影响');
  // 畸形 URL：兜底放行语义不变
  eq(evaluate(r1, 'not-a-url').allowed, true, '畸形 URL 维持兜底放行');
}

// ============ ② converter skip 锚行清理 ============
console.log('\n== skip 锚行清理（borrow:R2-1）==');
{
  // 正常：英文/中文 skip 锚整行删除
  eq(postProcessMarkdown('[Skip to main content](#main)\n\n正文段落'),
    '\n正文段落', '英文 skip 锚整行删除');
  eq(postProcessMarkdown('[跳到正文](#top)\n\n正文'),
    '\n正文', '中文 skip 锚整行删除');
  eq(postProcessMarkdown('[Skip to content](#content)'),
    '', '整篇仅 skip 锚时清空');
  // 边界：代码围栏内原样保留
  eq(postProcessMarkdown('```\n[Skip to main content](#main)\n```'),
    '```\n[Skip to main content](#main)\n```', '代码围栏内不清理');
  eq(postProcessMarkdown('~~~\n[跳到正文](#top)\n~~~'),
    '~~~\n[跳到正文](#top)\n~~~', '波浪线围栏同样豁免');
  eq(postProcessMarkdown('````\n[Skip to content](#x)\n````'),
    '````\n[Skip to content](#x)\n````', '四反引号围栏豁免');
  // 边界：非整行（行内链接）不删；普通锚不删；非锚链接不删
  eq(postProcessMarkdown('参见 [Skip to main content](#main) 说明'),
    '参见 [Skip to main content](#main) 说明', '行内非整行 skip 链接保留');
  eq(postProcessMarkdown('[返回顶部](#top)'),
    '[返回顶部](#top)', '普通锚链接保留');
  eq(postProcessMarkdown('[Skip to main content](https://x/y)'),
    '[Skip to main content](https://x/y)', '非 # 锚目标保留');
  // 异常：空输入与多行混合
  eq(postProcessMarkdown(''), '', '空输入返回空串');
  const mixed = '# 标题\n\n[skip to main content](#m)\n\n正文A\n';
  eq(postProcessMarkdown(mixed), '# 标题\n\n\n正文A\n', '混合文档只删目标行');
}

// ============③ archiveCheck归档一致性校验（BP-14，rclone check思路）============
console.log('\n== archiveCheck四分类（BP-14）==');
{
 const { createMinioClient } = await import('../src/publisher/minioStore.mjs');
 const calls = [];
 const client = createMinioClient({
 endpoint: 'https://minio.example.com', bucket: 'docs', accessKey: 'AK', secretKey: 'SK', prefix: 'wp-media',
 requestImpl: async (method, key, opts) => {
 calls.push({ method, key, range: opts?.extraHeaders?.range });
 if (key.endsWith('missing.png')) return { status:404, headers: {} };
 if (key.endsWith('short.png')) return { status:206, headers: { 'content-range': 'bytes0-0/10' } };
 if (key.endsWith('boom.png')) throw new Error('conn reset');
 if (key.endsWith('nohead.png')) return { status:200, headers: { 'content-length': '777' } };
 return { status:206, headers: { 'content-range': 'bytes0-0/1234' } };
 },
 });
 const rep = await client.archiveCheck([
 { key: 'wp-media/ok.png', size:1234 },
 { key: 'wp-media/missing.png', size:5 },
 { key: 'wp-media/short.png', size:99 },
 { key: 'wp-media/boom.png', size:1 },
 { key: 'wp-media/nohead.png', size:777 },
 { key: '../etc/passwd', size:1 },
 { key: '', size:1 },
 ]);
 eq(rep.checked,5, '有效键全部检查');
 eq(rep.matched,2, '尺寸一致/200退化 Content-Length均判 matched');
 eq(rep.missing,1, '404 → missing-on-dst');
 eq(rep.differ,1, '尺寸不一致 → differ');
 eq(rep.error,1, '传输异常 → error');
 eq(rep.skipped,2, '空键/穿越键跳过且不发请求');
 eq(rep.ok, false, '存在缺失/差异/错误时 ok=false');
 ok(calls.every(c => c.method === 'GET' && c.range === 'bytes=0-0'), '只发 Range GET（绝不 HEAD）');
 ok(rep.results.every(r => !/Signature|X-Amz-Credential|AK\//.test(JSON.stringify(r))), '报告不含凭据/签名');
 const clean = await client.archiveCheck([{ key: 'wp-media/ok.png', size:1234 }]);
 eq(clean.ok, true, '全部一致时 ok=true');
 eq((await client.archiveCheck(null)).checked,0, '非数组输入安全返回空报告');
 client.close();
}

// ============结果 ============
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
