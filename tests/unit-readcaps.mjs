// 读取上限单测（A-25：recon.resolveDefaultBranch + webSearch.readSearchHtml 截断降级）
// mock 超大响应断言「截断降级而非全量读入」：本机夹具按需返回超大/正常 info/refs 与搜索响应体。
// 运行：node tests/unit-readcaps.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolveDefaultBranch } from '../src/crawler/recon.mjs';
import { readSearchHtml } from '../src/crawler/webSearch.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

const PORT = 18951;
let mode = 'ok';
let servedBytes = 0;
const server = createServer((req, res) => {
  if (req.url.startsWith('/refs-huge-symref-late')) {
    // 5MB 垃圾在前、symref 在后（4MB 上限截断点之后）→ 降级 null
    const junk = Buffer.alloc(5 * 1024 * 1024, 0x78);
    servedBytes = junk.length;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(Buffer.concat([junk, Buffer.from('symref=HEAD:refs/heads/late-branch\n')]));
    return;
  }
  if (req.url.startsWith('/refs-ok')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('001e# service=git-upload-pack\nsymref=HEAD:refs/heads/main\n');
    return;
  }
  if (req.url.startsWith('/search-huge')) {
    const junk = Buffer.alloc(3 * 1024 * 1024, 0x61); // 3MB > 2MB 搜索上限
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(Buffer.concat([junk, Buffer.from('<html>tail</html>')]));
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

await test('A-25: info/refs 正常响应解析默认分支（回归）', async () => {
  const branch = await resolveDefaultBranch(`http://127.0.0.1:${PORT}/refs-ok`);
  assert2(branch === 'main', `应解析出 main，实际 ${branch}`);
});

await test('A-25: info/refs 超大响应截断降级（返回 null 而非全量读入）', async () => {
  const branch = await resolveDefaultBranch(`http://127.0.0.1:${PORT}/refs-huge-symref-late`);
  assert2(branch === null, `截断应降级 null（回落默认分支），实际 ${branch}`);
  // 全量读入对照：原实现 r.text() 会读满 5MB+；现实现 readCapped 在 4MB 处截断取消流
  assert2(servedBytes === 5 * 1024 * 1024, '夹具自检：响应确为 5MB');
});

await test('A-25: webSearch readSearchHtml 超大响应截断降级（truncated 标记+部分内容）', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/search-huge`);
  const { html, truncated } = await readSearchHtml(r);
  assert2(truncated === true, `3MB 响应应标记截断，实际 ${truncated}`);
  assert2(html.length <= 2 * 1024 * 1024, `html 长度应 ≤ 上限（2MB），实际 ${html.length}`);
  assert2(!html.includes('tail'), '截断点之后的内容不应读入（而非全量读入后丢弃）');
  // 正常小响应：恒等
  const r2 = await fetch(`http://127.0.0.1:${PORT}/refs-ok`);
  const small = await readSearchHtml(r2);
  assert2(small.truncated === false && small.html.includes('symref'), '正常响应不截断');
});

server.close();

console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
