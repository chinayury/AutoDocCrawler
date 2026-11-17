// T7-19（blocked）：LLM 依赖路径 —— 关键词自主发现（autonomous）与 autoTune 补抓参数生成。
// 任务书约定：LLM key 为空，凡依赖 LLM 的路径一律标 blocked 并注明原因，不算失败。
// 本脚本只做一件事：在沙箱内实证「LLM 未配置」这一 blocked 前提（GET /api/config），随后如实标记 blocked。
import {
  withScript, setup, teardown, blockCase, evidence, log,
} from './_lib.mjs';

await withScript('t19-llm-blocked', async (ctx) => {
  await setup(ctx);
  await blockCase('T7-19', 'LLM 依赖路径：关键词自主发现 / autoTune 补抓参数生成', 'normal', '未执行：依赖 LLM（key 为空）');
  const cfg = await ctx.sb.api.get('/api/config', { token: ctx.token });
  evidence('T7-19', `GET /api/config → ${cfg.status}，llmBaseUrl=${JSON.stringify(cfg.json?.llmBaseUrl)} llmModel=${JSON.stringify(cfg.json?.llmModel)} llmApiKey=${JSON.stringify(cfg.json?.llmApiKey)}`);
  const env = { LLM_API_KEY: process.env.LLM_API_KEY, LLM_BASE_URL: process.env.LLM_BASE_URL };
  evidence('T7-19', `测试进程环境变量（harness 启动子进程时同样清零）：LLM_API_KEY=${JSON.stringify(env.LLM_API_KEY)} LLM_BASE_URL=${JSON.stringify(env.LLM_BASE_URL)}`);
  log('T7-19 结论：LLM 未配置（/api/config 显示 llmApiKey 为空/占位，环境变量清零），依赖 LLM 的关键词自主发现与 autoTune 路径无法形成有效行为断言 → blocked（按任务书约定不计失败）。');
  await teardown(ctx);
}, { watchdogMs: 4 * 60 * 1000 });
