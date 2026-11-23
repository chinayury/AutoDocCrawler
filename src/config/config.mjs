// 配置：主源为 data/config.json（由管理员前端写入），.env 仅作可选回退。
// settings 为运行时快照；管理后台保存配置后需 reload() 重新加载。
try { process.loadEnvFile(); } catch { /* 无 .env 属正常 */ }

import { getConfigRaw } from './configStore.mjs';
import { log } from '../core/log.mjs';

// B-22（audit 域4#8）：env 数值解析校验。原 parseInt 后无 Number.isFinite 校验（CONCURRENCY=abc
// 得 NaN 直入 settings，调度/并发计算全线失真），且 `||` 把显式 0 当缺省。现口径：空值回默认；
// Number 严格解析（parseInt 的 '20abc' 前缀宽松解析一并收紧），非整数/越界回默认并 log.warn
// （原值只进服务端日志，不回显进任何响应/事件）。
function intFromEnv(name, def, { min = 1 } = {}) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < min) {
    log.warn(`环境变量 ${name}="${String(raw).slice(0, 40)}" 不是合法整数（需 ≥${min}），回退默认值 ${def}`);
    return def;
  }
  return n;
}

function buildSettings() {
  const c = getConfigRaw();
  return {
    // T01（--no-llm 修复，audit config.mjs:26）：CLI 显式空串 env 优先于 config.json 已存键——
    // 原 `c.llmApiKey || env` 顺序下 configStore DEFAULTS 使 c.llmApiKey 恒非空（config 配过 key 的
    // 正常部署形态），run.mjs:18 --no-llm 写入的空串 env 恒死在回退分支，LLM 调用照常发生。
    // 判定用 `=== ''` 而非评审字面 `!== undefined` 的偏离说明：对 LLM 键若任何非 undefined env 都优先，
    // 系统 .env 注入的 LLM key 会恒压过管理台 config.json（『config 优先、env 回退』部署语义反转回归）；
    // 显式空串判定只捕获 run.mjs:18 的 CLI --no-llm 意图（.env 显式空串同形态，属可接受边缘）。
    llmBaseUrl: process.env.LLM_BASE_URL === '' ? '' : (c.llmBaseUrl || process.env.LLM_BASE_URL || ''),
    llmApiKey: process.env.LLM_API_KEY === '' ? '' : (c.llmApiKey || process.env.LLM_API_KEY || ''),
    llmModel: c.llmModel || process.env.LLM_MODEL || 'gpt-4o-mini',
    // LLM 多供应商多模型（settings 快照新增 4 键；wpAutoFeaturedImage 按 wp*/minio* 惯例不走 settings，
    // 由发布消费方读 getConfigRaw()）。env 回退可省：这些键都有合理默认值，且只在管理员前端配置。
    llmProvider: c.llmProvider || 'custom',
    llmImageModel: c.llmImageModel || '',
    llmVideoModel: c.llmVideoModel || '', // 占位：本期无视频调用链，仅保持快照可见
    llmImageAspectRatio: c.llmImageAspectRatio || '1:1',
    // T01（--output 修复，audit config.mjs:35）：OUTPUT_DIR 显式设置（run.mjs:19 解析 --output 写入）
    // 恒优先——原 `c.outputDir || env` 顺序下 configStore DEFAULTS 使 c.outputDir 恒非空（'./output'），
    // env 回退分支不可达，--output 指定目录被静默忽略。OUTPUT_DIR 无 .env 部署惯例冲突，按评审原样用
    // `!== undefined`（显式空串同样生效，语义即「CLI 给了什么用什么」）。
    outputDir: process.env.OUTPUT_DIR !== undefined ? process.env.OUTPUT_DIR : (c.outputDir || './output'),
    // B-22：config 值（SCHEMA min≥1 校验后落盘）恒合法；env 侧经 intFromEnv 严格校验，NaN/0/负数不再直入 settings
    concurrency: c.concurrency || intFromEnv('CONCURRENCY', 4),
    requestTimeout: c.requestTimeout || intFromEnv('REQUEST_TIMEOUT', 20000, { min: 1000 }),
    // P50：站点抓取原生 MD 内容协商总开关（bool 无 env 回退；任务参数 nativeMarkdown 可覆盖）
    nativeMarkdown: c.nativeMarkdown === true,
    userAgent: c.userAgent || process.env.USER_AGENT ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36',
    feishuCookies: c.feishuCookies || process.env.FEISHU_COOKIES || '',
  };
}

export let settings = buildSettings();

// 管理后台保存配置后调用，刷新内存快照
// （reload 广播订阅通道 subscribeReload 已随 F-43 死代码清理删除：全仓零调用方——
//   EventBuffer 的 batchSize/flushIntervalMs 热更新由 queue.mjs #tune() 现读全局参数实现，不经本函数；
//   采集层 UA/超时现读亦由各调用方直接读 settings，无需订阅。）
export function reload() {
  settings = buildSettings();
  return settings;
}

export function hasLlm() {
  return Boolean(settings.llmApiKey && settings.llmBaseUrl);
}
