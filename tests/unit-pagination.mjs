// pagination 单测（纯函数，零网络、零 DB、零落盘）：
//   ① matchPageUrl —— 查询串型（?page/?p/?pg）与路径型（/page/N[/]）识别、页码提取、模板规范化
//   ② pageUrl      —— 模板代换往返、RangeError、外来模板拒绝
//   ③ findRelNext  —— rel=next 精确分词（大小写不敏感）、缺 rel/空 href/畸形项防御
//   ④ sameTemplate —— 模板相等判同（任一 null 即 false）
//   ⑤ userinfo 剥离 / 非分页 URL / 非法输入防御
// 运行：node tests/unit-pagination.mjs；退出码 0=全过，非 0=有失败。
import assert from 'node:assert/strict';
import { matchPageUrl, pageUrl, findRelNext, sameTemplate } from '../src/crawler/pagination.mjs';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

// ===== ① matchPageUrl：查询串型 =====
await test('query: ?page=N 基础识别', () => {
  assert.deepEqual(matchPageUrl('https://example.com/list?page=3'),
    { kind: 'query', page: 3, template: 'https://example.com/list?page={n}' });
});
await test('query: ?p=N 与 ?pg=N 识别', () => {
  assert.deepEqual(matchPageUrl('https://example.com/list?p=7'),
    { kind: 'query', page: 7, template: 'https://example.com/list?p={n}' });
  assert.deepEqual(matchPageUrl('https://example.com/a/b?pg=12'),
    { kind: 'query', page: 12, template: 'https://example.com/a/b?pg={n}' });
});
await test('query: 其余参数按规范顺序重排', () => {
  assert.deepEqual(matchPageUrl('https://example.com/list?size=20&page=2&tag=a'),
    { kind: 'query', page: 2, template: 'https://example.com/list?page={n}&size=20&tag=a' });
});
await test('query: 多页码键并存按 page > p > pg 取值', () => {
  const m = matchPageUrl('https://example.com/list?p=5&page=2');
  assert.equal(m.page, 2, '未按 page 优先取值');
  assert.equal(m.template, 'https://example.com/list?p=5&page={n}', '模板排序/占位不符');
});
await test('query: 同名页码键多次出现仅首个代换', () => {
  const m = matchPageUrl('https://example.com/list?page=2&page=5');
  assert.equal(m.page, 2, '未取首个页码值');
  assert.equal(m.template, 'https://example.com/list?page={n}&page=5', '应只代换首个同名键');
});
await test('query: 页码值非法（0/负/非数字/巨数）不识别', () => {
  for (const v of ['0', '-1', 'abc', '2x', '2.5', '', '00', '99999999999999999999']) {
    assert.equal(matchPageUrl(`https://example.com/list?page=${v}`), null, `?page=${v} 不应识别`);
  }
});

// ===== ① matchPageUrl：路径型 =====
await test('path: /page/N/ 结尾识别', () => {
  assert.deepEqual(matchPageUrl('https://example.com/blog/page/2/'),
    { kind: 'path', page: 2, template: 'https://example.com/blog/page/{n}/' });
});
await test('path: /page/N 无尾斜杠识别', () => {
  assert.deepEqual(matchPageUrl('https://example.com/blog/page/5'),
    { kind: 'path', page: 5, template: 'https://example.com/blog/page/{n}' });
});
await test('path: 深路径 + 查询串保留', () => {
  assert.deepEqual(matchPageUrl('https://example.com/docs/zh/page/12/?lang=zh'),
    { kind: 'path', page: 12, template: 'https://example.com/docs/zh/page/{n}/?lang=zh' });
});
await test('path: 非结尾 /page/N 不匹配', () => {
  for (const u of ['https://example.com/page/2/other', 'https://example.com/pagination/3',
    'https://example.com/page/', 'https://example.com/paged/2']) {
    assert.equal(matchPageUrl(u), null, `${u} 不应识别`);
  }
});
await test('通用: hash 从模板剥离', () => {
  assert.deepEqual(matchPageUrl('https://example.com/blog/page/2/#top'),
    { kind: 'path', page: 2, template: 'https://example.com/blog/page/{n}/' });
});

// ===== ② pageUrl：往返 =====
await test('往返: query 模板代换 + 回代再识别', () => {
  const m = matchPageUrl('https://example.com/list?tag=x&page=9&size=2');
  assert.equal(pageUrl(m.template, 9), 'https://example.com/list?page=9&size=2&tag=x', '第 9 页还原不符');
  assert.equal(matchPageUrl(pageUrl(m.template, 42)).page, 42, '代换产物应可回代识别');
});
await test('往返: path 模板代换 + 回代再识别', () => {
  const t = 'https://example.com/blog/page/{n}/';
  assert.equal(pageUrl(t, 3), 'https://example.com/blog/page/3/', '第 3 页还原不符');
  for (const n of [1, 2, 10, 999]) {
    assert.equal(matchPageUrl(pageUrl(t, n)).page, n, `n=${n} 回代页码不符`);
  }
});
await test('往返: path 模板含查询串时代换不影响参数', () => {
  assert.equal(pageUrl('https://example.com/docs/zh/page/{n}/?lang=zh', 2),
    'https://example.com/docs/zh/page/2/?lang=zh');
});

// ===== ② pageUrl：防御 =====
await test('pageUrl: n<1 或非整数抛 RangeError', () => {
  for (const bad of [0, -3, 1.5, NaN, Infinity, '2', null]) {
    assert.throws(() => pageUrl('https://example.com/list?page={n}', bad), RangeError, `n=${String(bad)} 应抛 RangeError`);
  }
});
await test('pageUrl: 外来模板返回 null', () => {
  for (const t of ['https://example.com/list',            // 无占位
    'https://example.com/?foo={n}',        // 占位在非页码键上
    'https://example.com/a/{n}/b',         // 占位不在路径尾
    'page/{n}',                            // 非 http(s) 头
    'https://example.com/page/{n}?x={n}',  // 双占位
    'https://example.com/page/{n}/more',   // 占位后还有路径段
    'https://example.com/list?page={n} x', // 含空白
    'https://example.com/list?page={n}#f', // 含 hash
    null, undefined, '', 42]) {
    assert.equal(pageUrl(t, 1), null, `模板 ${String(t)} 应拒绝`);
  }
});

// ===== ③ findRelNext =====
await test('rel: 精确分词命中 + 大小写不敏感 + href 去空白', () => {
  assert.equal(findRelNext([{ href: '  /next.html  ', rel: 'next' }]), '/next.html', 'href 未去空白');
  assert.equal(findRelNext([{ href: '/n', rel: 'Next' }]), '/n', '大小写应不敏感');
  assert.equal(findRelNext([{ href: '/n', rel: 'PREV NEXT' }]), '/n', '多词分词应命中');
  assert.equal(findRelNext([{ href: '/n', rel: 'first next last' }]), '/n', '中间分词应命中');
});
await test('rel: 分词不误伤（nexts/next-page/nextPage 均不命中）', () => {
  const links = [{ href: '/1', rel: 'nexts' }, { href: '/2', rel: 'next-page' }, { href: '/3', rel: 'nextPage' }];
  assert.equal(findRelNext(links), null, '非 next 分词不应命中');
});
await test('rel: 取第一个命中者', () => {
  assert.equal(findRelNext([{ href: '/a', rel: 'prev next' }, { href: '/b', rel: 'next' }]), '/a');
});
await test('rel: 缺 rel / 空 href 跳过继续向后找', () => {
  const links = [{ href: '/x', rel: 'prev' }, { rel: 'next' }, { href: '', rel: 'next' },
    { href: '   ', rel: 'next' }, { href: '/y', rel: 'NEXT' }];
  assert.equal(findRelNext(links), '/y', '应跳过无 rel/空 href 项命中 /y');
});
await test('rel: 非数组 / 畸形项防御', () => {
  assert.equal(findRelNext(null), null);
  assert.equal(findRelNext(undefined), null);
  assert.equal(findRelNext('next'), null, '字符串不是数组');
  assert.equal(findRelNext({ href: '/a', rel: 'next' }), null, '裸对象不是数组');
  assert.equal(findRelNext([]), null, '空数组');
  assert.equal(findRelNext([null, 42, ['href', 'rel'], { href: 7, rel: 'next' }, { href: '/ok', rel: 'next' }]),
    '/ok', '畸形项应跳过并命中后续合法项');
});

// ===== ④ sameTemplate =====
await test('sameTemplate: 同模板判定 true（页码不同/参数序不同）', () => {
  assert.equal(sameTemplate('https://e.com/list?page=2&size=5', 'https://e.com/list?size=5&page=2'), true, '参数序应被规范化抹平');
  assert.equal(sameTemplate('https://e.com/blog/page/3/', 'https://e.com/blog/page/99/'), true, '页码不同应同模板');
});
await test('sameTemplate: 不同模板或任一 null 即 false', () => {
  assert.equal(sameTemplate('https://e.com/list?page=1', 'https://e.com/blog/page/1'), false, 'query 与 path 模板不同');
  assert.equal(sameTemplate('https://e.com/blog/page/1/', 'https://e.com/blog/page/1'), false, '尾斜杠差异应如实区分');
  assert.equal(sameTemplate('https://e.com/about', 'https://e.com/list?page=1'), false, '非分页 URL');
  assert.equal(sameTemplate('https://e.com/about', 'https://e.com/contact'), false, '双非分页');
  assert.equal(sameTemplate(null, null), false, '非法输入');
});

// ===== ⑤ userinfo 剥离 =====
await test('userinfo: path 型 URL 剥离 user:pass@', () => {
  const m = matchPageUrl('https://user:pass@example.com/blog/page/2/');
  assert.equal(m.template, 'https://example.com/blog/page/{n}/', '模板不应含凭据');
  assert.ok(!m.template.includes('@'), '模板残留 @');
  assert.equal(m.page, 2);
});
await test('userinfo: query 型 URL 剥离 token@ 且可往返', () => {
  const m = matchPageUrl('https://token@example.com/list?page=4&x=1');
  assert.equal(m.kind, 'query');
  assert.equal(m.template, 'https://example.com/list?page={n}&x=1', '剥离后模板不符');
  assert.equal(pageUrl(m.template, 4), 'https://example.com/list?page=4&x=1', '还原后不应含凭据');
});

// ===== ⑤ 非分页 / 非法输入 =====
await test('matchPageUrl: 非法输入防御', () => {
  for (const bad of [null, undefined, 42, {}, '', 'not a url', '/page/2']) {
    assert.equal(matchPageUrl(bad), null, `输入 ${String(bad)} 应返回 null`);
  }
});
await test('matchPageUrl: 非 http(s) 协议不识别', () => {
  assert.equal(matchPageUrl('ftp://example.com/list?page=2'), null);
  assert.equal(matchPageUrl('file:///list?page=2'), null);
});
await test('matchPageUrl: 非分页 URL 返回 null', () => {
  for (const u of ['https://example.com/about', 'https://example.com/?q=hello',
    'https://example.com/list?page', 'https://example.com/list?paged=2']) {
    assert.equal(matchPageUrl(u), null, `${u} 不应识别`);
  }
});

console.log(`\n${passed} 通过 / ${failures.length} 失败`);
if (failures.length) {
  console.log('失败明细：');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
