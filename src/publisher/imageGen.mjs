// 生图供应商抽象（LLM 多供应商多模型接入的「生图」半边）
// 背景：同一套系统要同时接 SenseNova（OpenAI 兼容）与 MiniMax（自有 image_generation 端点），
// 两者的 URL/请求体/响应结构都不同。差异全部封在本模块的适配器内，对外只暴露统一接口：
//   createImageGenerator(...) → { generateImage({model,prompt,n,aspectRatio}) }
// 统一返回 [{buffer:Buffer|null, url:string|null, contentType:string}]（恰好一个为真）。
// 供应商端点事实（外部实测，非本仓代码）：
//   SenseNova  https://token.sensenova.cn/v1  POST /v1/images/generations {model,prompt,n} → {data:[{b64_json}|{url}]}
//   MiniMax    https://api.minimax.cn/v1      POST /v1/image_generation {model,prompt,aspect_ratio,response_format,n,seed,prompt_optimizer}
//                                              → {data:{image_base64:[…]}} 或 {data:{image_urls:[…]}}
// 设计约束：
//   - 零新增依赖：HTTP 走 node:http(s)（与 wpClient/minioStore 同风格）；模型列表走 openai SDK（llmAgent 同款）。
//   - 显式超时（默认 60s）：生图是慢接口，无超时会挂住发布链路。
//   - 错误文案绝不回显 API Key（密钥只进请求头，异常信息统一经 scrub 抹除后抛出）。
//   - n 固定 1：WP 特色图只需要一张，多图只会放大外部请求与计费。
import http from 'node:http';
import https from 'node:https';
import OpenAI from 'openai';
import { log } from '../core/log.mjs';
// T24①（security/medium）：生图供应商回调外链抓取的 SSRF 闸——复用 crawler/httpInfra 的安全闸纯函数
//（assertPublicUrl：协议白名单 + DNS 全地址解析复检 + 内网/保留段拒绝，环境开关与采集层同源；
// stripUrlCredentials 剥 userinfo）。publisher 此前不 import crawler：本处按任务规格引入两个纯函数，
// 依赖方向 publisher→crawler 单向、无环（httpInfra 不反向依赖 publisher）；分层纪律见文件头注释。
import { assertPublicUrl, stripUrlCredentials } from '../crawler/httpInfra.mjs';

// 供应商定义（前端下拉与后端 preset 同源；新增供应商只需在此追加一行 + 一个适配器分支）
export const LLM_PROVIDERS = [
  { id: 'sensenova', label: 'SenseNova（商汤）', baseUrl: 'https://token.sensenova.cn/v1', imagePath: '/images/generations', aspectRatio: false },
  { id: 'minimax', label: 'MiniMax', baseUrl: 'https://api.minimax.cn/v1', imagePath: '/image_generation', aspectRatio: true },
  { id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', imagePath: '/images/generations', aspectRatio: false },
];
// 默认选中的供应商：'custom'（自定义 OpenAI 兼容）。口径说明（复核 NICE-TO-HAVE #5）：
// 需求 D 的「默认供应商 SenseNova + MiniMax，另有自定义供应商」指【内置预设集合】——三家供应商
// 适配器已齐备（见上方 LLM_PROVIDERS），用户在前端下拉里三选一；出厂「默认选中哪一家」是另一件事。
// 保持 'custom' 的理由：① 出厂 llmBaseUrl 为空，custom 的预设同样为空，选哪家都要用户自己填地址；
// ② 不改动存量配置语义；③ 若产品确要「默认选中 SenseNova」，需先确定其 Key 的提供方式。
export const DEFAULT_LLM_PROVIDER = 'custom';
// MiniMax 画面比例枚举（仅 MiniMax 请求体携带 aspect_ratio；其余供应商忽略该值）
export const IMAGE_ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9'];
export const DEFAULT_IMAGE_ASPECT_RATIO = '1:1';
// 生图默认超时：生图普遍 10~40s，60s 留足余量又不至于把发布链路挂死
export const DEFAULT_IMAGE_TIMEOUT_MS = 60000;
// 模型列表探测超时（前端「获取模型」按钮的等待上限）
const MODELS_TIMEOUT_MS = 15000;
// 供应商返回外链时的抓取上限（与 wpClient.MAX_UPLOAD_BYTES 同口径）
export const MAX_IMAGE_DOWNLOAD_BYTES = 20 * 1024 * 1024;

// 供应商 id 归一：未知值回落 custom（OpenAI 兼容是最通用的假设，绝不因脏配置抛错）
export function normalizeProvider(id) {
  const s = String(id ?? '').trim();
  return LLM_PROVIDERS.some(p => p.id === s) ? s : DEFAULT_LLM_PROVIDER;
}
export function providerPreset(id) {
  return LLM_PROVIDERS.find(p => p.id === normalizeProvider(id)) || LLM_PROVIDERS[LLM_PROVIDERS.length - 1];
}

// MIME → 扩展名（特色图文件名用）。与 wpPublishFlow.EXT_BY_MIME 同口径的子集。
const EXT_BY_MIME = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/bmp': 'bmp', 'image/x-icon': 'ico', 'image/avif': 'avif', 'image/tiff': 'tiff',
};
// 二进制魔数 sniff：供应商的 base64 不告诉你是 png 还是 jpeg，WP 上传却需要正确的 contentType。
// 只认表内几种常见格式，认不出回落 image/png（绝大多数生图模型的默认输出）。
function sniffContentType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return 'image/png';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  return 'image/png';
}
export function extOfContentType(ct) { return EXT_BY_MIME[String(ct || '').toLowerCase()] || 'png'; }

// base64 归一：剥掉 data:image/...;base64, 前缀与所有空白（部分供应商会折行返回）
function decodeBase64(v) {
  let s = String(v ?? '').trim();
  const comma = s.indexOf(',');
  if (s.startsWith('data:') && comma > 0) s = s.slice(comma + 1);
  s = s.replace(/\s+/g, '');
  return Buffer.from(s, 'base64');
}

// 错误文案安全化：抹除密钥 + 截断（供应商错误页常是大段 HTML，且偶有把 Authorization 值回显的情况）
function scrub(text, secret) {
  let s = String(text ?? '');
  const k = String(secret || '');
  if (k.length >= 6) s = s.split(k).join('***');
  return s.replace(/\s+/g, ' ').trim().slice(0, 300);
}

// 通用 JSON POST（node:http(s)，一次性连接不 keep-alive：生图/模型列表都是低频调用）。
// 非 2xx 一律抛错，文案只含状态码与供应商 message，绝不含密钥。
function postJson({ baseUrl, path, apiKey, body, timeoutMs, extraHeaders = {} }) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(`${String(baseUrl).replace(/\/+$/, '')}${path}`); } catch { return reject(new Error('Base URL 不是合法地址')); }
    const isHttps = u.protocol === 'https:';
    const payload = JSON.stringify(body);
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); fn(v); };
    const timer = setTimeout(() => { req.destroy(new Error(`请求超时（>${timeoutMs}ms）`)); }, timeoutMs);
    timer.unref?.();
    const req = (isHttps ? https : http).request({
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      method: 'POST',
      path: `${u.pathname}${u.search}`,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        'User-Agent': 'doc-crawler-imagegen/0.1',
        ...extraHeaders,
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('aborted', () => done(reject, new Error('响应中断（响应体未完整接收）')));
      res.on('error', e => done(reject, new Error(e?.message || '响应流错误')));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON（HTML 错误页） */ }
        const status = res.statusCode || 0;
        if (status >= 200 && status < 300) return done(resolve, { status, json, headers: res.headers });
        // 供应商错误体取 message/error.message；无 JSON 时只给状态码（不回显原始响应体，防泄漏）
        const msg = json?.error?.message || json?.message || json?.error_msg
          || (status === 401 ? '认证失败（检查 API Key）' : status === 403 ? '权限不足（检查 API Key 权限）' : `HTTP ${status}`);
        done(reject, new Error(`生图接口返回 ${status}：${scrub(msg, apiKey)}`));
      });
    });
    req.on('timeout', () => req.destroy(new Error(`请求超时（>${timeoutMs}ms）`)));
    req.on('error', e => done(reject, new Error(`生图请求失败：${scrub(e?.message || e, apiKey)}`)));
    req.write(payload);
    req.end();
  });
}

// ===== OpenAI 兼容适配器（provider='sensenova' 与 'custom'）=====
// POST ${baseUrl}/images/generations  body {model,prompt,n} → {created,data:[{b64_json}|{url}]}
async function genOpenAiCompat({ baseUrl, apiKey, model, prompt, timeoutMs }) {
  const r = await postJson({ baseUrl, path: '/images/generations', apiKey, body: { model, prompt, n: 1 }, timeoutMs });
  const data = r.json?.data;
  if (!Array.isArray(data) || !data.length) throw new Error('生图响应缺少 data 数组（供应商未返回任何图片）');
  return data.slice(0, 1).map(item => {
    if (item?.b64_json) {
      const buffer = decodeBase64(item.b64_json);
      return { buffer, url: null, contentType: sniffContentType(buffer) };
    }
    if (item?.url) return { buffer: null, url: String(item.url), contentType: '' };
    throw new Error('生图响应条目既无 b64_json 也无 url');
  });
}

// ===== MiniMax 适配器 =====
// POST ${baseUrl}/image_generation，body 见下方注释；响应 {data:{image_base64:[…]} | image_urls:[…]}。
// 默认 response_format='base64'：省掉「再抓一次外链」的往返与失败面（MiniMax 外链有效期有限）。
async function genMiniMax({ baseUrl, apiKey, model, prompt, aspectRatio, timeoutMs }) {
  const r = await postJson({
    baseUrl,
    path: '/image_generation',
    apiKey,
    body: {
      model,
      prompt,
      aspect_ratio: String(aspectRatio || DEFAULT_IMAGE_ASPECT_RATIO),
      response_format: 'base64', // 默认拿 base64，免去再抓 URL
      n: 1,
      seed: 0,             // 0=不固定随机种子（MiniMax 语义）
      prompt_optimizer: false, // 不让供应商改写提示词：标题即提示词，改写会偏离文章主题
    },
    timeoutMs,
  });
  const d = r.json?.data;
  const b64List = Array.isArray(d?.image_base64) ? d.image_base64 : [];
  const urlList = Array.isArray(d?.image_urls) ? d.image_urls : [];
  if (b64List.length) {
    return b64List.slice(0, 1).map(item => {
      const buffer = decodeBase64(typeof item === 'string' ? item : item?.image_base64);
      return { buffer, url: null, contentType: sniffContentType(buffer) };
    });
  }
  if (urlList.length) {
    return urlList.slice(0, 1).map(item => ({ buffer: null, url: String(typeof item === 'string' ? item : item?.image_url || ''), contentType: '' }));
  }
  // MiniMax 的业务错误有时在 base_resp 里（status_code!=0 时 data 为空）
  const br = r.json?.base_resp;
  if (br && Number(br.status_code) !== 0) throw new Error(`MiniMax 生图失败（${scrub(br.status_code, apiKey)}）：${scrub(br.status_msg, apiKey)}`);
  throw new Error('MiniMax 生图响应缺少 image_base64 / image_urls');
}

/**
 * 抓取供应商返回的外链图片（response_format='url' 或 OpenAI 兼容 url 形态时用）。
 * 上限 20MB / 最多 3 次跳转，超限即抛错（调用方按「特色图生成失败」降级，不影响文章发布）。
 * T24①（security/medium）：SSRF 闸——每跳（含首跳与每次重定向落点）先过 assertPublicUrl
 *（协议白名单 + DNS 全地址复检 + 内网/保留段拒绝），堵死恶意供应商 302 指向
 * 169.254.169.254 / 10.x 等内网目标的链路；URL 先经 stripUrlCredentials 剥 userinfo。
 * T24②（bug/low）：跨跳总时长受控——外层记录 deadline，每跳超时=剩余配额（原实现每跳独立
 * timeoutMs，重定向链路可等满 4×timeoutMs）；重定向跟进前先 clearTimeout 本跳计时器
 *（陈旧计时器不再 destroy 已完成的请求、不再提前拒绝外层 Promise）。
 */
export function downloadImage(url, { timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS } = {}) {
  const totalMs = Math.max(1000, Number(timeoutMs) || DEFAULT_IMAGE_TIMEOUT_MS);
  const deadline = Date.now() + totalMs;
  return new Promise((resolve, reject) => {
    let hops = 0;
    const get = async (target) => {
      if (Date.now() >= deadline) return reject(new Error(`图片下载超时（>${totalMs}ms，含跳转）`));
      const safe = stripUrlCredentials(String(target || ''));
      // SSRF 闸（每跳复检）：拒绝即终止整条下载链（UrlPolicyError 文案含已剥凭据的目标 URL）
      try { await assertPublicUrl(safe); } catch (e) {
        return reject(new Error(`图片外链命中安全策略（内网/保留地址段拒绝）：${e?.message || e}`));
      }
      let u;
      try { u = new URL(safe); } catch { return reject(new Error('图片外链不是合法地址')); }
      if (!/^https?:$/.test(u.protocol)) return reject(new Error('图片外链仅支持 http(s)'));
      const isHttps = u.protocol === 'https:';
      const hopTimeout = Math.max(1000, deadline - Date.now()); // T24②：本跳只用剩余配额
      let settled = false;
      let timer = null;
      const done = (fn, v) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); fn(v); };
      const req = (isHttps ? https : http).request({
        hostname: u.hostname, port: u.port || (isHttps ? 443 : 80), method: 'GET', path: `${u.pathname}${u.search}`,
        headers: { 'Accept': 'image/*,*/*', 'User-Agent': 'doc-crawler-imagegen/0.1' }, timeout: hopTimeout,
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume(); // 丢弃跳转响应体
          if (++hops > 3) return done(reject, new Error('图片外链跳转次数过多'));
          // T24②：本跳终结——先标记 settled（resume 后旧 res 的 'end' 仍会触发，不标记会以空 buffer
          // 抢先 resolve 外层 Promise）+ 清计时器（陈旧计时器不再 destroy 已完成的请求/提前拒绝）
          settled = true;
          if (timer) { clearTimeout(timer); timer = null; }
          return get(stripUrlCredentials(new URL(res.headers.location, u).href)).catch(e => reject(e));
        }
        if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
          res.resume();
          return done(reject, new Error(`图片下载失败（HTTP ${res.statusCode}）`));
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', c => {
          bytes += c.length;
          if (bytes > MAX_IMAGE_DOWNLOAD_BYTES) { req.destroy(new Error(`图片超过 ${MAX_IMAGE_DOWNLOAD_BYTES / 1048576}MB 上限`)); return; }
          chunks.push(c);
        });
        res.on('aborted', () => done(reject, new Error('图片下载中断')));
        res.on('error', e => done(reject, new Error(e?.message || '图片下载流错误')));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const contentType = sniffContentType(buffer);
          done(resolve, { buffer, contentType, bytes });
        });
      });
      timer = setTimeout(() => { if (!settled) req.destroy(new Error(`图片下载超时（>${hopTimeout}ms）`)); }, hopTimeout);
      timer.unref?.();
      req.on('timeout', () => { if (!settled) req.destroy(new Error(`图片下载超时（>${hopTimeout}ms）`)); });
      req.on('error', e => done(reject, new Error(e?.message || '图片下载失败')));
      req.end();
    };
    get(String(url || '')).catch(e => reject(e instanceof Error ? e : new Error(String(e))));
  });
}

/**
 * 拉取供应商可用模型列表（前端「获取模型」按钮的服务侧实现）。
 * 走 openai SDK 的 models.list()（打 ${baseUrl}/models，故 baseUrl 需含 /v1）。
 * SDK 的 Page.data 保留响应里的原始 JSON 字段，SenseNova 的 input_modalities/output_modalities
 * 因此能被读到这里并归一为 camelCase（缺失置 []）。
 * @returns {Promise<Array<{id:string,inputModalities:string[],outputModalities:string[]}>>}
 */
export async function listModels({ baseUrl, apiKey }) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('API Base URL 必须以 http(s):// 开头');
  if (!String(apiKey ?? '').trim()) throw new Error('API Key 未配置：请先填写并保存 LLM API Key');
  const client = new OpenAI({ baseURL: base, apiKey, timeout: MODELS_TIMEOUT_MS, maxRetries: 0 });
  const page = await client.models.list();
  const rows = Array.isArray(page?.data) ? page.data : [];
  const mods = v => (Array.isArray(v) ? v.map(x => String(x || '').trim()).filter(Boolean) : []);
  return rows
    .map(m => ({
      id: String(m?.id ?? '').trim(),
      inputModalities: mods(m?.input_modalities ?? m?.inputModalities),
      outputModalities: mods(m?.output_modalities ?? m?.outputModalities),
    }))
    .filter(m => m.id);
}

/**
 * 构造生图器。入参两种形态都收（路由层直接传配置快照，测试/脚本传显式参数）：
 *   配置形态：{ llmProvider, llmBaseUrl, llmApiKey, llmImageModel, llmImageAspectRatio }
 *   显式形态：{ provider, baseUrl, apiKey, timeoutMs }
 * 配置形态下「生图模型或 API Key 缺失」返回 null——调用方据 null 不注入 deps.imageGen，
 * 生图链路整体静默跳过（默认关=零回归）。
 * @returns {{provider:string,generateImage:Function}|null}
 */
export function createImageGenerator(input = {}) {
  const cfgShape = ['llmProvider', 'llmBaseUrl', 'llmApiKey', 'llmImageModel'].some(k => k in input);
  const provider = normalizeProvider(input.provider ?? input.llmProvider);
  const preset = providerPreset(provider);
  // 取第一个非空值：配置里 llmBaseUrl 留空时回落供应商预设（用户只选了供应商、没手填地址）
  const pick = (...vals) => { for (const v of vals) { const s = String(v ?? '').trim(); if (s) return s; } return ''; };
  const baseUrl = pick(input.baseUrl, input.llmBaseUrl, preset.baseUrl).replace(/\/+$/, '');
  const apiKey = pick(input.apiKey, input.llmApiKey);
  const model = String(input.model ?? input.llmImageModel ?? '').trim();
  const aspectRatio = String(input.aspectRatio ?? input.llmImageAspectRatio ?? '') || DEFAULT_IMAGE_ASPECT_RATIO;
  const timeoutMs = Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : DEFAULT_IMAGE_TIMEOUT_MS;
  // 凭据/端点缺失一律返回 null（不抛错：这是「没配生图」的正常状态，不是异常）
  if (!apiKey || !baseUrl) return null;
  if (cfgShape && !model) return null; // 配置形态：没选生图模型 = 不生图

  async function generateImage({ model: m, prompt, n = 1, aspectRatio: ar } = {}) {
    const useModel = String(m ?? model ?? '').trim();
    if (!useModel) throw new Error('未指定生图模型（请在「配置中枢 · 模型与生成服务」选择生图模型）');
    const p = String(prompt ?? '').trim();
    if (!p) throw new Error('生图提示词为空');
    if (Number(n) !== 1) log.dim('  生图 n 固定为 1（WP 特色图只需一张），已忽略调用方传入的 n');
    const args = { baseUrl, apiKey, model: useModel, prompt: p, aspectRatio: String(ar || aspectRatio), timeoutMs };
    const out = provider === 'minimax' ? await genMiniMax(args) : await genOpenAiCompat(args);
    if (!out.length) throw new Error('生图未返回任何图片');
    return out;
  }

  return { provider, baseUrl, model, generateImage };
}
