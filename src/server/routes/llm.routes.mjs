// /api/llm/* 路由：LLM 多供应商多模型接入的管理员 API 面
//   POST /api/llm/models {baseUrl, apiKey?} → 拉取供应商可用模型列表（前端「获取模型」按钮）
// 全部挂在管理员鉴权下（add 默认 auth:'admin'）；错误一律 {ok:false,error}（中文安全文案），
// 不回显密钥、不回显堆栈（收口风格对齐 wp.routes 的 fail/safeError）。
// API Key 只复用 llmApiKey 一把：请求体省略 / 空串 / 等于脱敏占位符时回退已保存值——
// 与 wpAppPassword「留空=不修改」同模式（前端 saveConfig 对密钥字段同样只在非空时提交）。
import { getConfigRaw, MASK } from '../../config/configStore.mjs';
import { readBody, send } from '../httpKit.mjs';
import { ValidationError } from '../errors.mjs';
import { listModels } from '../../publisher/imageGen.mjs';

// 统一失败回执（{ok:false,error}）；extra 供将来附加 stage 等诊断字段
function fail(res, status, error, extra = {}) {
  send(res, status, { ok: false, error: String(error || '操作失败'), ...extra });
}

// 异常 → 中文安全文案：只回显「显式声明可暴露」的信息，其余给静态文案。
// 这里额外做一次密钥抹除兜底（供应商偶有把 Authorization 值回显进错误体的情况）。
// 匹配口径按 openai SDK 的真实异常文案写：APIConnectionTimeoutError='Request timed out.'、
// APIConnectionError='Connection error.'，都不是中文也不是 ECONNREFUSED 字面量。
function safeModelError(e, apiKey) {
  const raw = String(e?.message || '');
  const k = String(apiKey || '');
  if (k.length >= 6 && raw.includes(k)) return '模型列表获取失败（供应商错误信息含敏感内容，已隐藏）';
  if (/超时|timed out|timeout/i.test(raw)) return '获取模型列表超时：请检查 Base URL 是否可达（需含 /v1），或稍后重试';
  if (/connect|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|certificate|network|socket|unreachable/i.test(raw)) {
    return '无法连接供应商：请检查 Base URL 是否正确、网络是否可达';
  }
  if (/Authentication|401|403|apiKey/i.test(raw)) return '认证失败：请检查 API Key 是否有效';
  if (/Base URL/.test(raw)) return raw; // 本地校验文案，已安全
  return `获取模型列表失败：${raw.slice(0, 200)}`;
}

export function register(add) {
  // 拉取模型列表：用当前输入框的值（非已保存配置）发请求，便于改完 Key 立即验证
  add('POST', '/api/llm/models', async ctx => {
    const body = await readBody(ctx.req);
    const baseUrl = String(body.baseUrl ?? '').trim();
    if (!/^https?:\/\//i.test(baseUrl)) {
      throw new ValidationError('API Base URL 必须以 http(s):// 开头（如 https://api.minimax.cn/v1）');
    }
    // 留空 / 占位符 → 回退已保存 Key（前端不回显明文，只回传掩码）
    let apiKey = String(body.apiKey ?? '').trim();
    if (!apiKey || apiKey === MASK) apiKey = String(getConfigRaw().llmApiKey || '');
    if (!apiKey) { fail(ctx.res, 400, 'API Key 未配置：请先填写 LLM API Key（或先保存配置后再获取模型）'); return; }
    let models;
    try {
      models = await listModels({ baseUrl, apiKey });
    } catch (e) {
      return fail(ctx.res, 502, safeModelError(e, apiKey));
    }
    send(ctx.res, 200, { ok: true, models });
  });
}
