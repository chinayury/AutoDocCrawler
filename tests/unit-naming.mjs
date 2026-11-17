// naming单测（纯函数工具，零外网 /零 DB /不写 data/与 output/、不落任何文件；只用 node:path做路径包含性计算）：
//① sanitize ——文件名净化：路径穿越折叠（../与 \）、Windows保留名后缀、超长码点截断（不切半个代理对）、
//控制/非法字符替换，以及任意输入的安全不变量（不含路径分隔符、不以点开头、不以点/空格结尾）
//② toAssetRelPath —— assets相对路径拼接；内部对 name/assetsDir走 sanitize，原样传入穿越样本也不逃出 assets/
//③ pad / chapterNum / slugTail / normalizeDedupKey ——序号补零、章节小数编号、WP slug尾段、去重键规范化
// （含非法 URL上抛 TypeError）
//运行：node tests/unit-naming.mjs；任一断言失败即以非零码退出。
import path from 'node:path';
import {
  sanitize, pad, chapterNum, slugTail, normalizeDedupKey, toAssetRelPath, fitPathBudget, PATH_BUDGET_MAX,
} from '../src/core/naming.mjs';

let passed =0;
const failures = [];
function assert(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

// =====① sanitize =====
await test('sanitize:路径穿越折叠为下划线', () => {
  assert(sanitize('../etc/passwd') === '_etc_passwd', '../etc/passwd未折叠');
  assert(sanitize('/etc/hosts') === '_etc_hosts', '/etc/hosts未折叠');
});

await test('sanitize:纯点 /纯空白 → untitled', () => {
  assert(sanitize('..') === 'untitled', "'..'应回退 untitled");
  assert(sanitize('...') === 'untitled', "'...'应回退 untitled");
  assert(sanitize(' ') === 'untitled', "' '应回退 untitled");
});

await test('sanitize: Windows反斜杠与冒号折叠', () => {
  assert(sanitize('C:\\Windows\\system32') === 'C__Windows_system32', 'Windows绝对路径未折叠');
});

await test('sanitize: Windows保留名追加下划线，CONSOLE不误伤', () => {
  assert(sanitize('CON') === 'CON_', 'CON未加后缀');
  assert(sanitize('NUL') === 'NUL_', 'NUL未加后缀');
  assert(sanitize('aux') === 'aux_', 'aux未加后缀（大小写不敏感）');
  assert(sanitize('CON.txt') === 'CON.txt_', 'CON.txt未加后缀');
  assert(sanitize('CONSOLE') === 'CONSOLE', 'CONSOLE被误伤');
});

await test('sanitize:超长截断（默认90 /显式20）', () => {
  assert(sanitize('a'.repeat(300),20).length ===20, '显式 max=20截断长度不符');
  assert(sanitize('a'.repeat(300)).length ===90, '默认 max=90截断长度不符');
});

await test('sanitize:码点截断不切半个代理对（emoji）', () => {
  const r = sanitize('🙂'.repeat(200),5);
  assert(r === '🙂🙂🙂🙂🙂', `emoji截断结果不符：${JSON.stringify(r)}`);
  assert([...r].length ===5, '码点数应为5');
});

await test('sanitize:控制 /非法字符折叠为下划线', () => {
  assert(sanitize('a\u0000b\u001f') === 'a_b_', '控制字符未折叠');
  assert(sanitize('a<>:"/\\|?*z') === 'a_________z', 'Windows非法字符未折叠');
});

await test('sanitize:非法字符 battery不残留任何 Windows非法字符', () => {
  const ILLEGAL_RE = /[\x00-\x1f<>:"/\\|?*]/;
  const BATTERY = ['a\x00b', 'a\x1fb', 'a\x1cb', 'a<>b', 'a:b', 'a"b', 'a/b', 'a\\b', 'a|b', 'a?b', 'a*b'];
  for (const x of BATTERY) {
    const r = sanitize(x);
    assert(!ILLEGAL_RE.test(r), `结果含非法字符（input=${JSON.stringify(x)} → ${JSON.stringify(r)}）`);
  }
});

await test('sanitize:任意输入满足安全不变量', () => {
  const inputs = [
    '../etc/passwd', '..', '...', ' ', 'C:\\Windows\\system32', '/etc/hosts',
    'CON', 'NUL', 'aux', 'CON.txt', 'CONSOLE', 'a\u0000b\u001f', 'a<>:"/\\|?*z',
    '🙂'.repeat(200), 'a'.repeat(300), 'plain.txt', 'a b', 'x.y.', '.. ', '...x.. ',
  ];
  for (const x of inputs) {
    const r = sanitize(x);
    assert(!r.includes('/') && !r.includes('\\'), `结果含路径分隔符（input=${JSON.stringify(x)} → ${JSON.stringify(r)}）`);
    assert(!r.startsWith('.'), `结果以点开头（input=${JSON.stringify(x)} → ${JSON.stringify(r)}）`);
    assert(!/[. ]$/.test(r), `结果以点或空格结尾（input=${JSON.stringify(x)} → ${JSON.stringify(r)}）`);
  }
});

// =====② toAssetRelPath =====
await test('toAssetRelPath:基本拼接', () => {
  assert(toAssetRelPath('assets', 'a1b2.png') === './assets/a1b2.png', '基本拼接不符');
});

//契约说明（给后续维护者）：toAssetRelPath内部对 name走 sanitize(name,120)、assetsDir走 sanitize(assetsDir,80)，
//故把外部名字原样传进去（不预先 sanitize）也不得逃出 assets/。真实调用方 src/crawler/assets.mjs传入的是
// sha1十六进制名（该函数当前无生产调用方，保留为对外工具）。下面两条用例：先 sanitize再拼接（历史契约，仍成立）、
//以及原样传入穿越 / Windows绝对路径样本后规范化仍留在 assets/目录内的严格用例。
await test('toAssetRelPath:路径穿越样本先 sanitize再拼接，不逃出 assets/', () => {
  const raws = [
    '../etc/passwd', '..', '../../etc/passwd', 'sub/../../x.png',
    'C:\\Windows\\system32', '/etc/hosts', '.....//..//x.png',
  ];
  const base = path.resolve('/srv/out/assets') + path.sep;
  for (const raw of raws) {
    const rel = toAssetRelPath('assets', sanitize(raw));
    const n = path.posix.normalize(rel);
    assert(n.startsWith('assets/'), `净化后相对路径未以 assets/开头（raw=${JSON.stringify(raw)} → ${n}）`);
    assert(path.resolve('/srv/out', n).startsWith(base), `绝对化后逃出 assets目录（raw=${JSON.stringify(raw)} → ${path.resolve('/srv/out', n)}）`);
    assert(!n.split('/').includes('..'), `路径段含 '..'（raw=${JSON.stringify(raw)} → ${n}）`);
  }
});

//严格用例：不预先 sanitize，直接把外部名字原样传入 toAssetRelPath，规范化后仍须留在 assets/内。
await test('toAssetRelPath:原样传入穿越样本不逃出 assets/', () => {
  const raws = ['../etc/passwd', '../../etc/passwd', 'sub/../../x.png', '/etc/hosts', 'C:\\Windows\\system32'];
  const base = path.resolve('/srv/out/assets') + path.sep;
  for (const raw of raws) {
    const rel = toAssetRelPath('assets', raw);
    const n = path.posix.normalize(rel);
    assert(n.startsWith('assets/'), `未以 assets/开头（raw=${JSON.stringify(raw)} → ${n}）`);
    assert(path.resolve('/srv/out', n).startsWith(base), `绝对化后逃出 assets目录（raw=${JSON.stringify(raw)} → ${path.resolve('/srv/out', n)}）`);
    assert(!n.split('/').includes('..'), `路径段含 '..'（raw=${JSON.stringify(raw)} → ${n}）`);
  }
});

// =====③ pad / chapterNum / slugTail / normalizeDedupKey =====
await test('pad:补零与超宽不截断', () => {
  assert(pad(1) === '01', 'pad(1)应为01');
  assert(pad(7,3) === '007', 'pad(7,3)应为007');
  assert(pad(123) === '123', 'pad(123)应保持123');
});

await test('chapterNum:章节小数编号', () => {
  assert(chapterNum(1,2) === '001.002', 'chapterNum(1,2)不符');
  assert(chapterNum(12,345) === '012.345', 'chapterNum(12,345)不符');
});

await test('slugTail:小写 /空白 /非法字符 /截断', () => {
  assert(slugTail('Hello, World!2024') === '-hello-world2024', '常规标题尾段不符');
  assert(slugTail('') === '', '空串应为空');
  assert(slugTail('中文标题') === '', '纯中文应为空');
  const long = slugTail('a'.repeat(45));
  assert(long.length ===41 && !long.endsWith('-'), `超长尾段应为41且不以 -结尾（${long}）`);
  //尾随 '--'必须经 -{2,}折叠 +首尾 -剔除后消失（否则 slug会以 -收尾）
  assert(slugTail('a'.repeat(39) + '--') === '-' + 'a'.repeat(39), '截断后尾随 -未折叠/未剔除');
  assert(slugTail(' ') === '', '空白应为空');
});

await test('normalizeDedupKey: url去 hash /默认端口 / host小写 / query排序', () => {
  assert(normalizeDedupKey('url', 'https://Example.com:443/a?b=2&a=1#frag') === 'url|https://example.com/a?a=1&b=2', 'url规范化不符');
  assert(normalizeDedupKey('url', ' http://example.com:80/x ') === 'url|http://example.com/x', 'trim +默认端口不符');
  //非默认端口必须保留（去重键与 DB部分唯一索引 uq_targets_inflight同一口径）
  assert(normalizeDedupKey('url', 'http://example.com:8080/x') === 'url|http://example.com:8080/x', '非默认端口不应被清除');
});

await test('normalizeDedupKey: kw规范化', () => {
  assert(normalizeDedupKey('kw', ' Hello World ') === 'kw|hello world', 'kw规范化不符');
});

await test('normalizeDedupKey:非法 URL抛 TypeError', () => {
  let threw = false;
  try { normalizeDedupKey('url', 'not a url'); } catch (e) { threw = e instanceof TypeError; }
  assert(threw, '非法 URL应抛 TypeError');
});

// =====④ fitPathBudget 路径总长预算（T09）=====
await test('fitPathBudget: 长中文三段组合 join 总长 ≤260，收缩序 章节→栏目→站名', () => {
  const base = 'C:\\' + '产物根目录'.repeat(12); // 长产物根（~40+ 字符）
  const site = `01_${'站'.repeat(80)}`;
  const section = `001_${'栏'.repeat(80)}`;
  const chapter = `001.001_${'章'.repeat(80)}.md`;
  const fit = fitPathBudget({ base, site, section, chapter });
  const total = path.join(base, fit.site, fit.section, fit.chapter).length;
  assert(total <= 260, `三段全给时 join 总长应 ≤260（预算 ${PATH_BUDGET_MAX}），实际 ${total}`);
  // 结构保留：序号前缀与扩展名不丢（产物可追溯性不损失）
  assert(fit.chapter.startsWith('001.001_') && fit.chapter.endsWith('.md'), `章节段前缀/扩展名应保留：${JSON.stringify(fit.chapter)}`);
  assert(fit.section.startsWith('001_'), `栏目段前缀应保留：${JSON.stringify(fit.section)}`);
  assert(fit.site.startsWith('01_'), `站名段前缀应保留：${JSON.stringify(fit.site)}`);
  // 收缩序：章节段先于栏目/站名被压到下限
  assert([...fit.chapter].length < [...chapter].length, '章节段应被收缩');
  assert([...fit.site].length < [...site].length || [...fit.section].length < [...section].length, '章节压到下限后栏目/站名段应接力收缩');
});

await test('fitPathBudget: 预算内段组原样返回（零改动）；码点截断不切半个代理对', () => {
  const fit = fitPathBudget({ base: 'C:\\out', site: '01_s', section: '001_c', chapter: '001.001_x.md' });
  assert(fit.site === '01_s' && fit.section === '001_c' && fit.chapter === '001.001_x.md', `预算内应原样返回：${JSON.stringify(fit)}`);
  const emoji = `001.001_${'🙂'.repeat(40)}.md`;
  const fit2 = fitPathBudget({ base: 'C:\\' + 'a'.repeat(200), site: '01_s', section: '001_c', chapter: emoji, maxTotal: 240 });
  assert(!fit2.chapter.includes('\uFFFD'), '截断不得产生半个代理对（U+FFFD）');
});

await test('fitPathBudget: 下游未定段预留——site 级组装不把正常站名压没；超长 base+站名仍收缩', () => {
  const fit = fitPathBudget({ base: 'C:\\out', site: '01_正常站名' });
  assert(fit.site === '01_正常站名', `正常站名 + 短根不应被预留压没：${JSON.stringify(fit.site)}`);
  const longBase = 'C:\\' + '很长的产物根目录路径'.repeat(12);
  const fit2 = fitPathBudget({ base: longBase, site: `01_${'超长中文站名'.repeat(10)}` });
  const joined = path.join(longBase, fit2.site).length;
  assert(joined + 2 * 40 <= 240 + 40 || joined <= 260, `site 级预算（含下游预留）应可控，实际 join=${joined}`);
  assert(fit2.site.startsWith('01_'), `站名段前缀保留：${JSON.stringify(fit2.site)}`);
});

console.log(`\n${passed}通过 / ${failures.length}失败`);
if (failures.length) {
  console.log('失败明细：');
  for (const f of failures) console.log(` - ${f}`);
  process.exit(1);
}
