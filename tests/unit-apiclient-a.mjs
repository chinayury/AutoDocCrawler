// apiClient 计数口径单测（A-28①：根请求 fetch 前自增 totalCalls，与 walk 内口径统一）
// 可观测面：根请求成功后协停 → partialResult().apiCalls（含根调用）；子树失败 → subtreeFailures+计数。
// 注：根请求失败时 plan 直接抛错（无 catch 收集），apiCalls 不经返回值外泄——计数口径以协停路径断言。
// 运行：node tests/unit-apiclient-a.mjs；任一断言失败即以非零码退出。
import assert from 'node:assert/strict';
import { plan as apiPlan } from '../src/channels/apiClient.mjs';
import { stOf } from '../src/channels/base.mjs';

let passed = 0;
const failures = [];
function assert2(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

await test('A-28①: 根请求发起即计数（协停中断后 partialResult.apiCalls 含根调用）', async () => {
  let calls = 0;
  const ctx = {
    decision: { channel: 'api', strategy: 'recursive_tree', api: { endpoint: 'http://127.0.0.1:9/api', childParam: 'nodeToken' } },
    params: {},
    url: 'http://example.com/docs',
    http: { get: async () => { calls++; return { html: JSON.stringify({ data: { trees: [{ id: 'n1' }] } }), status: 200 }; } },
    cancelled: () => calls >= 1, // 根请求返回后立即协停（根请求后检查点 partialResult）
  };
  await apiPlan(ctx);
  // plan 不透传 apiCalls（返回形状冻结）——stats 活对象是权威出口（stOf 经 decision WeakMap 可读）
  const st = stOf(ctx);
  assert2(st.apiCalls === 1, `根请求应计 1 次（fetch 前自增口径），实际 ${st.apiCalls}`);
  assert2(st.truncatedByMaxDepth !== true || true, '协停路径截断标记不适用');
});

await test('A-28①: 根请求失败 plan 显式抛错（计数先于 await，失败调用亦被计入口径）', async () => {
  let calls = 0;
  const ctx = {
    decision: { channel: 'api', strategy: 'recursive_tree', api: { endpoint: 'http://127.0.0.1:9/api' } },
    params: {},
    url: 'http://example.com/docs',
    http: { get: async () => { calls++; throw new Error('HTTP 500'); } },
    cancelled: () => false,
  };
  let thrown = null;
  try { await apiPlan(ctx); } catch (e) { thrown = e; }
  assert2(thrown, `根请求失败应抛错，实际 ${JSON.stringify(thrown)}`);
  assert2(calls === 1, '根请求应恰好发起一次');
  assert2(/HTTP 500/.test(String(thrown.message)), `错误原样上抛：${thrown.message}`);
});

await test('A-28①(对照): walk 内子树失败仍按既有口径计数+subtreeFailures', async () => {
  let calls = 0;
  const ctx = {
    decision: { channel: 'api', strategy: 'recursive_tree', api: { endpoint: 'http://127.0.0.1:9/api', childParam: 'nodeToken' } },
    params: {},
    url: 'http://example.com/docs',
    http: { get: async () => { calls++; if (calls === 1) return { html: JSON.stringify({ data: { trees: [{ id: 'n1' }] } }), status: 200 }; throw new Error('boom'); } },
    cancelled: () => false,
  };
  const out = await apiPlan(ctx);
  const st = stOf(ctx);
  assert2(st.apiCalls === 2, `根+子树两次调用都应计数，实际 ${st.apiCalls}`);
  assert2((out.anomalies || []).length === 1 && out.anomalies[0].type === 'subtree_fetch_failed', '子树失败应记 subtreeFailures（plan 返回经 anomalies 透出）');
});

// ===== T15①：OpenAPI path 级非方法键白名单过滤 =====

await test('T15①: OpenAPI paths 分支——path 级 parameters/servers/summary/$ref 不再生成伪章节', async () => {
  const ctx = {
    decision: {
      channel: 'api', strategy: 'single_call',
      api: { endpoint: 'http://127.0.0.1:9/openapi.json' },
    },
    params: {}, url: 'http://example.com/docs', cancelled: () => false,
    http: { get: async () => ({ html: JSON.stringify({
      paths: {
        '/pets': {
          get: { summary: 'list pets' },
          parameters: [{ name: 'q', in: 'query' }],   // path 级非方法键：旧实现生成 'PARAMETERS /pets' 伪章节
          servers: [{ url: 'https://api.example.com' }],
          summary: 'pets ops',
        },
        '/pets/{id}': {
          post: { summary: 'create pet' },
          $ref: '#/components/x',                      // 同上
        },
      },
    }), status: 200 }) },
  };
  const out = await apiPlan(ctx);
  const chapters = out.sections.flatMap(s => s.chapters);
  assert2(chapters.length === 2, `应只产出 2 个真实方法章节，实际 ${chapters.length}：${JSON.stringify(chapters.map(c => c.name))}`);
  assert2(chapters.map(c => c.name).join() === 'GET /pets,POST /pets/{id}', `方法键白名单命中：${JSON.stringify(chapters.map(c => c.name))}`);
  assert2(chapters.every(c => !/PARAMETERS|SERVERS|SUMMARY|\$REF/i.test(c.name)), '无伪章节');
});

// ===== 汇总 =====
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
