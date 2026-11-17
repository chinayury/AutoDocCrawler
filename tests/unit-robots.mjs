// robots.txt 单测（离线零网络、零 DB、零依赖）：RFC 9309 纯解析 + 评估语义 + 防御性输入
//   A parseRobots —— 空/非法文本、组结构、连续 UA 合组、规则后开新组、UA 前规则丢弃、sitemaps 提取、
//     crawl-delay、畸形行、超长行截断、CRLF/CR/LF 混用、指令大小写、UA 多 token、# 注释、BOM
//   B evaluate   —— 组选择（精确 token 大小写不敏感/无命中不前缀扩散/*回退/无组放行/缺省 agent/文档序/
//     畸形 parsed 不抛）、规则匹配（最长匹配/等长 Allow 优先/*通配/$ 锚/空 Disallow/query 参与/
//     hash 剔除/非法 URL）
//   D A-01       —— run 作用域并发隔离：本机 127.0.0.1 夹具按 Host 返回不同 robots.txt，并发两 run
//     （enforce/log 不同 mode）各自命中各自缓存与 mode；先结束者不影响后到者的 robots 评估；
//     同 host 跨 run 不复用缓存（各 run 各抓一次）
// 运行：node tests/unit-robots.mjs；全部通过退出码 0，任一失败非零退出（汇总行见末尾）。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { parseRobots, evaluate } from '../src/crawler/robotsTxt.mjs';
import { withRobotsScope, robotsEnforceGuard, activeRobotsScopeCount } from '../src/crawler/robotsGate.mjs';
import { parseDdgLite } from '../src/crawler/webSearch.mjs';
import { execTool, withLlmTimeout } from '../src/crawler/llmAgent.mjs';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

// ============ A. parseRobots ============
console.log('== parseRobots ==');

await test('parse: null/undefined/非字符串/空串 → 空解析（不抛异常）', () => {
  for (const bad of [null, undefined, 42, {}, [], true, '']) {
    assert.deepEqual(parseRobots(bad), { groups: [], sitemaps: [] }, `非法文本 ${String(bad)} 应得空解析`);
  }
});

await test('parse: 基本组结构（agents/allow/disallow/crawlDelay 字段齐全）', () => {
  const p = parseRobots('user-agent: FooBot\ndisallow: /a\nallow: /a/b\ncrawl-delay: 5');
  assert.deepEqual(p, {
    groups: [{ agents: ['FooBot'], allow: ['/a/b'], disallow: ['/a'], crawlDelay: 5 }],
    sitemaps: [],
  }, '组结构与值不符');
});

await test('parse: 连续 user-agent 行并入同一组', () => {
  const p = parseRobots('user-agent: a\nuser-agent: b\nuser-agent: c\ndisallow: /');
  assert.equal(p.groups.length, 1, '应只有一个组');
  assert.deepEqual(p.groups[0].agents, ['a', 'b', 'c'], '三个 UA 应在同一组');
  assert.deepEqual(p.groups[0].disallow, ['/'], '规则应归属该组');
});

await test('parse: 规则之后出现 user-agent 行 → 开新组', () => {
  const p = parseRobots('user-agent: a\ndisallow: /1\nuser-agent: b\nallow: /2');
  assert.equal(p.groups.length, 2, '应有两组');
  assert.deepEqual(p.groups[0], { agents: ['a'], allow: [], disallow: ['/1'], crawlDelay: null }, '组 0 不符');
  assert.deepEqual(p.groups[1], { agents: ['b'], allow: ['/2'], disallow: [], crawlDelay: null }, '组 1 不符');
});

await test('parse: 规则先于任何 UA 行 → 丢弃（不抛、不计组）', () => {
  const p = parseRobots('disallow: /\nallow: /x\nuser-agent: bot\ndisallow: /y');
  assert.equal(p.groups.length, 1, 'UA 前的规则不应建组');
  assert.deepEqual(p.groups[0].disallow, ['/y'], '只应保留 UA 行后的规则');
  assert.deepEqual(p.groups[0].allow, [], 'UA 前的 allow 应被丢弃');
});

await test('parse: sitemaps 全局提取（组前/组后/大小写/去重保序）', () => {
  const p = parseRobots([
    'sitemap: https://x/s1.xml',
    'user-agent: *',
    'disallow: /',
    'SITEMAP: https://x/s2.xml',
    'sitemap: https://x/s1.xml',
  ].join('\n'));
  assert.deepEqual(p.sitemaps, ['https://x/s1.xml', 'https://x/s2.xml'], 'sitemap 提取/去重/保序不符');
  assert.equal(p.groups.length, 1, 'sitemap 行不影响组结构');
});

await test('parse: crawl-delay 合法值（整数/小数/后值覆盖）与非法值（null）', () => {
  const p = parseRobots([
    'user-agent: a', 'crawl-delay: 2.5',
    'user-agent: b', 'crawl-delay: 3', 'crawl-delay: abc', 'crawl-delay: -1', 'crawl-delay:',
    'user-agent: c', 'crawl-delay: 1', 'crawl-delay: 9',
  ].join('\n'));
  assert.equal(p.groups.length, 3, '应为三组');
  assert.equal(p.groups[0].crawlDelay, 2.5, '小数应可解析');
  assert.equal(p.groups[1].crawlDelay, 3, '非法值（abc/负数/空）应视为畸形行保留原值');
  assert.equal(p.groups[2].crawlDelay, 9, '多条合法 crawl-delay 后值覆盖');
});

await test('parse: 畸形行跳过（无冒号/空 UA 值/未知指令/纯冒号）', () => {
  const p = parseRobots('无冒号行\n::::\nuser-agent:\nuser-agent: ok\ndisallow: /a\nnoindex: whatever\n: value');
  assert.equal(p.groups.length, 1, '畸形行不应建组');
  assert.deepEqual(p.groups[0].agents, ['ok'], '只有合法 UA 行生效');
  assert.deepEqual(p.groups[0].disallow, ['/a'], '合法规则生效');
});

await test('parse: 超长行（>8KB）截断', () => {
  const over = 'a'.repeat(9000);
  const p = parseRobots(`user-agent: bot\ndisallow: ${over}`);
  assert.equal(p.groups.length, 1, '不抛异常且组正常');
  assert.equal(p.groups[0].disallow[0].length, 8192 - 'disallow: '.length, '整行应截断到 8192 字符');
});

await test('parse: CRLF/LF/CR 混用', () => {
  const p = parseRobots('user-agent: a\r\ndisallow: /x\nuser-agent: b\rdisallow: /y');
  assert.equal(p.groups.length, 2, '三种换行都应切行');
  assert.deepEqual(p.groups[0].disallow, ['/x'], 'CRLF 段规则');
  assert.deepEqual(p.groups[1].disallow, ['/y'], 'CR 段规则');
});

await test('parse: 指令大小写混用、路径大小写保留', () => {
  const p = parseRobots('USER-AGENT: Bot\nDISALLOW: /Private\nAllow: /Private/Public');
  assert.deepEqual(p.groups[0].agents, ['Bot'], '大写指令应识别');
  assert.deepEqual(p.groups[0].disallow, ['/Private'], '路径值大小写应原样保留');
  assert.deepEqual(p.groups[0].allow, ['/Private/Public'], 'allow 路径大小写保留');
});

await test('parse: UA 行多 token 取第一个并截 product-token（版本/备注剥除）', () => {
  const p = parseRobots('user-agent: Googlebot/2.1 (+http://www.google.com/bot.html)\ndisallow: /');
  assert.deepEqual(p.groups[0].agents, ['Googlebot'], '首个 token 且截到 product-token 字符');
  const q = parseRobots('user-agent: Foo Bar\ndisallow: /');
  assert.deepEqual(q.groups[0].agents, ['Foo'], '多 token 只取第一个');
});

await test('parse: # 注释（整行/行内/UA 值后/无空格）', () => {
  const p = parseRobots('# 整行注释\nuser-agent: bot # 行内注释\ndisallow: /a # 尾注释\nallow: /a/b#无空格注释');
  assert.deepEqual(p.groups[0].agents, ['bot'], 'UA 值后注释应剥除');
  assert.deepEqual(p.groups[0].disallow, ['/a'], '规则行尾注释应剥除');
  assert.deepEqual(p.groups[0].allow, ['/a/b'], '无空格注释也应剥除');
});

await test('parse: UTF-8 BOM 容错', () => {
  const p = parseRobots('\uFEFFuser-agent: bot\ndisallow: /');
  assert.equal(p.groups.length, 1, 'BOM 不应吞掉首行指令');
  assert.deepEqual(p.groups[0].agents, ['bot'], 'BOM 后 UA 应正常识别');
});

await test('parse: 全畸形输入不抛异常（数字对象/无换行长串/乱码）', () => {
  assert.deepEqual(parseRobots('x'.repeat(100000)), { groups: [], sitemaps: [] }, '无冒号长串应全跳过');
  assert.deepEqual(parseRobots('\0\x01\x02乱码\r\r\n\n'), { groups: [], sitemaps: [] }, '乱码行应全跳过');
});

// ============ B. evaluate 组选择 ============
console.log('== evaluate 组选择 ==');
// 断言预期值同步说明（有意行为变更，非删断言）：evaluate 返回对象补透 crawlDelay（R3-2 crawl-delay
// 节律钟的消费凭据，robotsGate.enforce 模式读取）——下列 evaluate 断言的期望对象统一追加
// crawlDelay: null（本节各组均未声明 crawl-delay），断言语义与条数不变。

await test('evaluate: null/undefined 解析结果 → 放行且 groupMatched=false', () => {
  for (const bad of [null, undefined]) {
    const r = evaluate(bad, 'https://h/x', 'bot');
    assert.deepEqual(r, { allowed: true, rule: null, groupMatched: false, crawlDelay: null }, `parsed=${String(bad)} 应放行`);
  }
  assert.deepEqual(evaluate(parseRobots(null), 'https://h/x', 'bot'),
    { allowed: true, rule: null, groupMatched: false, crawlDelay: null }, '空解析同样放行');
});

await test('evaluate: 精确 token 匹配大小写不敏感；无前缀扩散', () => {
  const p = parseRobots('user-agent: GoogleBot\ndisallow: /x\n\nuser-agent: *\ndisallow: /y');
  assert.deepEqual(evaluate(p, 'https://h/x', 'googlebot'), { allowed: false, rule: '/x', groupMatched: true, crawlDelay: null }, '小写请求应命中大写 token 组');
  assert.deepEqual(evaluate(p, 'https://h/x', 'GOOGLEBOT'), { allowed: false, rule: '/x', groupMatched: true, crawlDelay: null }, '大写请求应命中');
  assert.deepEqual(evaluate(p, 'https://h/y', 'googlebot2'), { allowed: false, rule: '/y', groupMatched: true, crawlDelay: null }, 'googlebot2 不应前缀命中 googlebot 组，应回退 * 组');
});

await test('evaluate: 无命中回退 "*" 组', () => {
  const p = parseRobots('user-agent: specificbot\ndisallow: /s\n\nuser-agent: *\ndisallow: /');
  assert.deepEqual(evaluate(p, 'https://h/other', 'otherbot'), { allowed: false, rule: '/', groupMatched: true, crawlDelay: null }, '未命中 UA 应回退 * 组');
  assert.deepEqual(evaluate(p, 'https://h/other', 'specificbot'), { allowed: true, rule: null, groupMatched: true, crawlDelay: null }, 'specificbot 组无此规则应放行');
});

await test('evaluate: 无命中且无 "*" 组 → groupMatched=false 且 allowed=true', () => {
  const p = parseRobots('user-agent: specificbot\ndisallow: /s');
  assert.deepEqual(evaluate(p, 'https://h/s', 'other'), { allowed: true, rule: null, groupMatched: false, crawlDelay: null }, '无可用组应放行');
});

await test('evaluate: agent 省略/null/空串/空白 → 按 "*" 处理', () => {
  const p = parseRobots('user-agent: *\ndisallow: /x');
  const blocked = { allowed: false, rule: '/x', groupMatched: true, crawlDelay: null };
  assert.deepEqual(evaluate(p, 'https://h/x'), blocked, '省略 agent 默认 *');
  assert.deepEqual(evaluate(p, 'https://h/x', undefined), blocked, 'undefined 同 *');
  assert.deepEqual(evaluate(p, 'https://h/x', null), blocked, 'null 同 *');
  assert.deepEqual(evaluate(p, 'https://h/x', ''), blocked, '空串同 *');
  assert.deepEqual(evaluate(p, 'https://h/x', '   '), blocked, '空白同 *');
});

await test('evaluate: 同 token 多组命中 → 取文档序先者（最具体退化语义）', () => {
  const p = parseRobots('user-agent: bot\nallow: /a\nuser-agent: bot\ndisallow: /');
  assert.deepEqual(evaluate(p, 'https://x/a', 'bot'), { allowed: true, rule: '/a', groupMatched: true, crawlDelay: null }, '等长命中应取先出现的组');
  assert.deepEqual(evaluate(p, 'https://x/b', 'bot'), { allowed: true, rule: null, groupMatched: true, crawlDelay: null }, '先出现组未覆盖的路径应放行');
});

await test('evaluate: parsed 形态畸形不抛（{} / groups 非数组 / 组内字段缺失）', () => {
  assert.deepEqual(evaluate({}, 'https://h/x'), { allowed: true, rule: null, groupMatched: false, crawlDelay: null }, '空对象应放行');
  assert.deepEqual(evaluate({ groups: 'x' }, 'https://h/x'), { allowed: true, rule: null, groupMatched: false, crawlDelay: null }, 'groups 非数组应放行');
  assert.deepEqual(evaluate({ groups: [null, { agents: ['bot'] }] }, 'https://h/x', 'bot'),
    { allowed: true, rule: null, groupMatched: true, crawlDelay: null }, '组内 allow/disallow 缺失应视为无规则放行');
});

// ============ C. evaluate 规则匹配 ============
console.log('== evaluate 规则匹配 ==');

await test('evaluate: 最长匹配优先（allow /a/b 胜 disallow /a）', () => {
  const p = parseRobots('user-agent: *\ndisallow: /a\nallow: /a/b');
  assert.deepEqual(evaluate(p, 'https://x/a/b/c'), { allowed: true, rule: '/a/b', groupMatched: true, crawlDelay: null }, '更长 allow 应胜出');
  assert.deepEqual(evaluate(p, 'https://x/a/x'), { allowed: false, rule: '/a', groupMatched: true, crawlDelay: null }, '无更长 allow 时 disallow 生效');
});

await test('evaluate: 长度相同 Allow 优先', () => {
  const p = parseRobots('user-agent: *\ndisallow: /a\nallow: /a');
  assert.deepEqual(evaluate(p, 'https://x/a/c'), { allowed: true, rule: '/a', groupMatched: true, crawlDelay: null }, '等长应 Allow 优先');
  const q = parseRobots('user-agent: *\nallow: /a\ndisallow: /a'); // 文件顺序颠倒结果一致
  assert.deepEqual(evaluate(q, 'https://x/a/c'), { allowed: true, rule: '/a', groupMatched: true, crawlDelay: null }, 'Allow 优先与文件顺序无关');
});

await test('evaluate: * 通配（中缀/空序列/无命中）', () => {
  const p = parseRobots('user-agent: *\ndisallow: /a*b');
  assert.deepEqual(evaluate(p, 'https://x/aXXbY'), { allowed: false, rule: '/a*b', groupMatched: true, crawlDelay: null }, '中缀 * 应命中');
  assert.deepEqual(evaluate(p, 'https://x/ab'), { allowed: false, rule: '/a*b', groupMatched: true, crawlDelay: null }, '* 可匹配空序列');
  assert.deepEqual(evaluate(p, 'https://x/aXc'), { allowed: true, rule: null, groupMatched: true, crawlDelay: null }, '无 b 段不应命中');
  const q = parseRobots('user-agent: *\ndisallow: /*.pdf');
  assert.deepEqual(evaluate(q, 'https://x/f.pdfx'), { allowed: false, rule: '/*.pdf', groupMatched: true, crawlDelay: null }, '无 $ 时按前缀匹配应命中');
});

await test('evaluate: $ 结尾锚（含 query 参与路径的语义）', () => {
  const p = parseRobots('user-agent: *\ndisallow: /a$');
  assert.deepEqual(evaluate(p, 'https://x/a'), { allowed: false, rule: '/a$', groupMatched: true, crawlDelay: null }, '精确路径应被 $ 规则拦截');
  assert.deepEqual(evaluate(p, 'https://x/a/b'), { allowed: true, rule: null, groupMatched: true, crawlDelay: null }, '$ 锚不匹配更长路径');
  const q = parseRobots('user-agent: *\ndisallow: /*.pdf$');
  assert.deepEqual(evaluate(q, 'https://x/f.pdf'), { allowed: false, rule: '/*.pdf$', groupMatched: true, crawlDelay: null }, '*.pdf$ 应拦 .pdf');
  assert.deepEqual(evaluate(q, 'https://x/f.pdf?x=1'), { allowed: true, rule: null, groupMatched: true, crawlDelay: null }, 'query 在 $ 锚语义下不命中');
});

await test('evaluate: 空 Disallow 放行全部；与具体 Disallow 并存时长者优先', () => {
  const only = parseRobots('user-agent: *\ndisallow:');
  assert.deepEqual(evaluate(only, 'https://x/anything'), { allowed: true, rule: '', groupMatched: true, crawlDelay: null }, '空 Disallow 应放行全部');
  const mixed = parseRobots('user-agent: *\ndisallow:\ndisallow: /x');
  assert.deepEqual(evaluate(mixed, 'https://x/y'), { allowed: true, rule: '', groupMatched: true, crawlDelay: null }, '无更长者时按空 Disallow 放行');
  assert.deepEqual(evaluate(mixed, 'https://x/x'), { allowed: false, rule: '/x', groupMatched: true, crawlDelay: null }, '具体 Disallow 应以长度胜出');
});

await test('evaluate: 路径取 pathname+search（query 参与匹配、hash 剔除）', () => {
  const p = parseRobots('user-agent: *\ndisallow: /s\ndisallow: /s?q');
  assert.deepEqual(evaluate(p, 'https://h/s?q=1#frag'), { allowed: false, rule: '/s?q', groupMatched: true, crawlDelay: null }, 'query 应参与匹配');
  assert.deepEqual(evaluate(p, 'https://h/s#frag'), { allowed: false, rule: '/s', groupMatched: true, crawlDelay: null }, 'hash 应被剔除，pathname 前缀匹配');
});

await test('evaluate: 非法 URL → 放行且 rule=null（组仍算命中）', () => {
  assert.deepEqual(evaluate(parseRobots('user-agent: *\ndisallow: /'), 'not-a-url'),
    { allowed: true, rule: null, groupMatched: true, crawlDelay: null }, '非法 URL 应放行');
});

// ============ D. run 作用域并发隔离（A-01）============
console.log('== run 作用域并发隔离 ==');

const delay = (ms) => new Promise(r => { const t = setTimeout(r, ms); if (typeof t.unref === 'function') t.unref(); });
// 本机夹具：按 Host 头返回不同 robots.txt——127.0.0.1 与 localhost 是两个 hostname（robotsGate 按
// u.hostname 分桶），天然形成两份独立缓存；其余路径 200 html。robots.txt 抓取走 robotsBypass（不过闸）。
const RPORT = 18931;
const robotsHits = { v4: 0, local: 0 };
const robotsServer = createServer((req, res) => {
  const host = String(req.headers.host || '').split(':')[0];
  if (req.url === '/robots.txt') {
    if (host === '127.0.0.1') { robotsHits.v4++; res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('user-agent: *\ndisallow: /a'); return; }
    if (host === 'localhost') { robotsHits.local++; res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('user-agent: *\ndisallow: /b'); return; }
    res.writeHead(200); res.end('user-agent: *'); return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html><body>ok</body></html>');
});
await new Promise(r => robotsServer.listen(RPORT, '127.0.0.1', r));
const BASE_V4 = `http://127.0.0.1:${RPORT}`;
const BASE_LOCAL = `http://localhost:${RPORT}`;

await test('scope: 并发两 run（enforce/log 不同 mode）各自命中各自缓存与 mode', async () => {
  const results = await Promise.all([
    // run A：enforce 模式，host=127.0.0.1（disallow: /a）→ 命中禁止必须抛 RobotsBlockedError
    withRobotsScope({ mode: 'enforce', runId: 'A' }, async () => {
      await delay(15); // 等 B 先挂载，验证互不串扰
      try { await robotsEnforceGuard(`${BASE_V4}/a`, 'test'); return 'not-blocked'; }
      catch (e) { return e.name === 'RobotsBlockedError' ? 'blocked' : `err:${e.message}`; }
    }),
    // run B：log 模式，host=localhost（disallow: /b）→ 仅记事件不拦截
    withRobotsScope({ mode: 'log', runId: 'B' }, async () => {
      await delay(5);
      try { await robotsEnforceGuard(`${BASE_LOCAL}/b`, 'test'); return 'not-blocked'; }
      catch (e) { return e.name === 'RobotsBlockedError' ? 'blocked' : `err:${e.message}`; }
    }),
  ]);
  assert(results[0] === 'blocked', `run A（enforce，127.0.0.1 /a）应被拦截，实际 ${results[0]}（并发 run 串扰则不会）`);
  assert(results[1] === 'not-blocked', `run B（log，localhost /b）应仅记录不拦截，实际 ${results[1]}`);
});

await test('scope: 先结束者不影响后到者（A 结束后 B 的 enforce 评估仍生效）', async () => {
  let releaseA;
  const gateA = new Promise(r => { releaseA = r; });
  const results = await Promise.all([
    withRobotsScope({ mode: 'log', runId: 'first-end' }, async () => { await gateA; return 'A-done'; }),
    withRobotsScope({ mode: 'enforce', runId: 'survivor' }, async () => {
      await delay(10);
      releaseA();      // 让 A 先结束（旧实现单槽：A 的 end 会清掉整个 active）
      await delay(10); // A 已结束后 B 再评估
      try { await robotsEnforceGuard(`${BASE_LOCAL}/b`, 'test'); return 'not-blocked'; }
      catch (e) { return e.name === 'RobotsBlockedError' ? 'blocked' : `err:${e.message}`; }
    }),
  ]);
  assert(results[1] === 'blocked', `A 先结束后 B 的 enforce 评估应仍生效，实际 ${results[1]}`);
  assert(results[0] === 'A-done', `run A 应正常结束，实际 ${results[0]}`);
});

await test('scope: 同 host 跨 run 不复用缓存（各 run 各抓一次 robots.txt）', async () => {
  const before = robotsHits.v4;
  await withRobotsScope({ mode: 'log', runId: 'C1' }, async () => { await robotsEnforceGuard(`${BASE_V4}/x`, 'test'); });
  await withRobotsScope({ mode: 'log', runId: 'C2' }, async () => { await robotsEnforceGuard(`${BASE_V4}/x`, 'test'); });
  assert(robotsHits.v4 === before + 2, `两次独立 run 应各抓一次 robots.txt，实际增量 ${robotsHits.v4 - before}（跨 run 复用缓存则增量 1）`);
  // 同 run 内二次评估命中缓存：不再触发抓取
  await withRobotsScope({ mode: 'log', runId: 'C3' }, async () => {
    await robotsEnforceGuard(`${BASE_V4}/x`, 'test');
    await robotsEnforceGuard(`${BASE_V4}/y`, 'test');
  });
  assert(robotsHits.v4 === before + 3, `同 run 二次评估应命中缓存，实际增量 ${robotsHits.v4 - before}`);
});

await test('scope: 无作用域评估为 no-op（api/kb/repo 通道语义不变）', async () => {
  const before = robotsHits.v4;
  const r = await robotsEnforceGuard(`${BASE_V4}/a`, 'test'); // 当前链无作用域：不请求不拦截
  assert(r === undefined, '无作用域评估应 no-op');
  assert(robotsHits.v4 === before, '无作用域不应触发 robots.txt 请求');
});

robotsServer.closeAllConnections();
await new Promise(r => robotsServer.close(r));

// ============ E. T16 crawler 小修（离线）============
console.log('== T16 crawler 小修 ==');

await test('T16①: withRobotsScope fn 同步抛错 → 登记摘除后 rethrow（RUN_SCOPES 无残留）', async () => {
  const before = activeRobotsScopeCount();
  assert.throws(
    () => withRobotsScope({ mode: 'log', runId: 'sync-throw' }, () => { throw new Error('sync boom'); }),
    /sync boom/,
    '同步异常应原样 rethrow',
  );
  assert(activeRobotsScopeCount() === before, `同步抛错后 RUN_SCOPES 应无残留：${activeRobotsScopeCount()}（期望 ${before}）`);
  // 对照：正常完成同样无残留（回归保护）
  await withRobotsScope({ mode: 'log', runId: 'ok-1' }, async () => {});
  assert(activeRobotsScopeCount() === before, `正常完成后登记应摘除：${activeRobotsScopeCount()}（期望 ${before}）`);
  // off 模式/未挂载路径不登记
  await withRobotsScope({ mode: 'off', runId: 'off-1' }, async () => {});
  assert(activeRobotsScopeCount() === before, `off 模式不建作用域：${activeRobotsScopeCount()}（期望 ${before}）`);
});

await test('T16③: parseDdgLite 畸形 uddg 编码容错——单条跳过、其余结果不受影响', () => {
  const html = [
    '<a href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fok.example%2Fa">好链接一</a>',
    '<a href="https://duckduckgo.com/l/?uddg=%E0%A4%A">坏编码（裸 URIError 源）</a>',
    '<a href="https://ok.example/direct">直链</a>',
  ].join('\n');
  const r = parseDdgLite(html, 10);
  assert(r.length === 2, `畸形条目应被跳过、其余 2 条保留，实际 ${JSON.stringify(r)}`);
  assert(r.some(x => x.url === 'https://ok.example/a'), '正常 uddg 解码不受影响');
  assert(r.some(x => x.url === 'https://ok.example/direct'), '直链不受影响');
});

await test('T16⑤: execTool 未知工具名返回显式 error（模型当轮纠错信号，非 "null"）', async () => {
  const r = await execTool('definitely_not_a_tool', {});
  assert(r && typeof r === 'object' && /未知工具 definitely_not_a_tool/.test(r.error),
    `未知工具应返回 {error: 未知工具…}，实际 ${JSON.stringify(r)}`);
});

await test('T16④: withLlmTimeout——挂起调用按时 resolve null，正常调用透传', async () => {
  const keep = setInterval(() => {}, 1000); // 保活事件循环：超时定时器 unref，测试末段无其他句柄会先退出（exit 13）
  try {
    const t0 = Date.now();
    const hung = await withLlmTimeout(new Promise(() => {}), { timeoutMs: 40 });
    const dt = Date.now() - t0;
    assert(hung === null, '挂起 Promise 应在超时后 resolve null');
    assert(dt >= 30 && dt < 2000, `超时应按 timeoutMs 触发，实际 ${dt}ms`);
    assert(await withLlmTimeout(Promise.resolve('ok'), { timeoutMs: 1000 }) === 'ok', '正常结果透传');
  } finally { clearInterval(keep); }
});


// ===== 汇总 =====
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
// A-01 段引入网络夹具与 AsyncLocalStorage 作用域后，Windows 上 process.exit 会与句柄收殓竞态触发
// libuv uv_async 断言（实测 exit=127 且发生在汇总之后）——改为置 exitCode 自然退出，结果口径不变。
process.exitCode = failures.length ? 1 : 0;
