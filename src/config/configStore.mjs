// 配置持久化层：所有配置仅通过管理员前端写入，落盘到 data/config.json
// - 白名单 + 类型校验 + outputDir 工作区约束（F-60）
// - 敏感字段（llmApiKey）只写不读，读回返回脱敏占位符（唯一字面量 MASK，F-48）；adminPasswordHash 同样脱敏
// - F-10：llmApiKey 空串视同未修改（前端「留空表示不修改」承诺的服务侧加固；清空走数据维护 resetConfig）
// - F-53：设置 CONFIG_CRYPTO_KEY 后 llmApiKey/feishuCookies 以 AES-256-GCM 加密落盘（密钥派生 sha256）；
//   未设置时保持明文（T1-03 冻结断言「落盘明文」兼容；部署面配置密钥即获得静态加密）
// - 管理员密码哈希存储，永不明文（登录唯一真源，单管理员模型）。
//   B-02（audit 域3#3+域4#2）：出厂 sha256 无盐（admin123 哈希可被彩虹表直接反查）且比较用 ===
//   （时序侧信道）。现迁移 scrypt 加盐（node:crypto 内置，零新增依赖），存储形态
//   `scrypt$<saltHex>$<hashHex>`；比较走 timingSafeEqual；存量 sha256 哈希在首次成功登录后
//   自动重哈希升级为 scrypt（平滑迁移，旧 config.json 无缝升级）。
import { createHash, createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { CONFIG_PATH, ROOT } from '../core/paths.mjs';
import { log } from '../core/log.mjs';

export const DEFAULTS = {
  llmBaseUrl: '',
  llmApiKey: '',
  llmModel: 'gpt-4o-mini',
  outputDir: './output',
  concurrency: 4,
  requestTimeout: 20000,
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36',
  feishuCookies: '',
  adminPasswordHash: createHash('sha256').update('admin123').digest('hex'),
  adminPort: 8787,
  trustedProxy: '',         // B-04（audit 域3#2）：受信反向代理 IP 白名单（逗号分隔，如 127.0.0.1,::1）。
                            // 默认空=严格保持现行为（一切 XFF 头被忽略，客户端 IP=TCP 直连地址）。
                            // 仅当直连方命中该列表时才按 X-Forwarded-For 右起第一个非受信跳取真实客户端 IP
                            //（T23①：右起口径使伪造首跳失效，详见 src/server/auth.mjs resolveClientIp），
                            // 供登录限流键与首登门回环判定使用。
  // —— v2 引擎 tunables（新增白名单项；全局默认值，供任务引擎/限流/autoTune 经 getConfigRaw 读取）——
  retryMax: 2,           // 单元级重试次数（对应 Params.retries）
  rateLimitPerMin: 120,  // 每 host 令牌桶速率（对应 Params.ratePerMinute）
  rateBurst: 5,          // 令牌桶容量（对应 Params.rateBurst）
  browserPoolSize: 1,    // 浏览器渲染并发上限（SPA 页面并行数）
  batchSize: 100,        // 事件/清单批量缓冲条数（对应 Params.batchSize）
  flushIntervalMs: 500,  // 缓冲冲刷间隔 ms（对应 Params.flushIntervalMs）
  autoTuneEnabled: true, // LLM autoTune 总开关（§11.3；无 key 时本就静默降级）
  // —— robots/sitemap/翻页接线（仅站点抓取链路生效；api/kb/repo 三通道不受 robots 约束）——
  robotsMode: 'log',     // robots.txt 遵循模式：log 仅记事件不改变行为（默认，零回归）| enforce 禁止即跳过 | off 完全不请求
  paginationBudget: 100, // 目录抽取后列表页分页自动展开预算（页数上限；0=关闭；任务参数 paginationBudget 可覆盖）
  nativeMarkdown: false, // P50：站点抓取章节请求带 Accept: text/markdown 协商，命中原生 MD 免转换直采（默认关=零漂移；任务参数 nativeMarkdown 可覆盖）
  // —— 发布渠道（WordPress + MinIO 图床；详见 src/publisher/）——
  wpSiteUrl: '',             // WordPress 站点根 URL（如 http://blog.example.com），空=未启用
  wpUsername: '',            // WP 登录名（建议专用账号）
  wpAppPassword: '',         // WP 应用密码（Users→Profile→Application Passwords 生成；WP_ENVIRONMENT_TYPE=local 站点支持纯 HTTP）
  wpDefaultStatus: 'draft',  // 新文章默认状态：draft | publish | private | pending
  wpScheduleStart: '',       // 递增排程起始日期（YYYY-MM-DD）：仅 status=publish 生效；空=立即发布（首篇取当前时刻），
                             // 有值=首篇用该日期 + 起始时刻（wpScheduleStartTime，留空 00:00），之后每篇顺延一天（助手与各任务独立计数，重启不归零）
  // —— 定时发布策略（任务发布链路与发布助手链路全局共用同一份策略；详见 src/publisher/schedule.mjs）——
  wpScheduleMode: 'off',     // 定时发布策略：off=每日一篇（现状，逐字节兼容）| fixed=定点时刻 | random=随机时段
  wpScheduleStartTime: '',   // 起始时刻（HH:MM）：仅 off（每日一篇）模式消费——首篇=起始日期+该时刻，之后每日同刻顺延；
                             // 留空=00:00（与现状一致）。必须与起始日期配套（起始日期留空=立即发布，时刻无意义，保存时拒绝）
  wpSchedulePerDay: 1,       // 每天篇数 N（正整数，1-100）：fixed 循环取用定点列表，random 在时段内取 N 个不重复分钟点
  wpScheduleFixedTimes: '',  // 定点时刻列表（逗号分隔 HH:MM，如 09:00,15:00）：mode=fixed 时必填，保留用户顺序，篇数多于时刻数时循环复用
  wpScheduleRandomFrom: '',  // 随机时段起（HH:MM，闭区间）：mode=random 时与 wpScheduleRandomTo 一同必填
  wpScheduleRandomTo: '',    // 随机时段止（HH:MM，闭区间）：容量=止-起+1 分钟，不足每天篇数时截断并告警
  wpCategoryEnabled: true,   // 按站点名自动建/用分类
  wpAutoPublish: false,      // 采集任务完成后自动发布到 WordPress（默认关；任务级参数 autoPublish 可强制开/关）
  wpConflictPolicy: 'skip',  // P04 发布冲突策略：更新路径发现「远端内容相对上次发布基准已被人工修改、且本地
                             // 内容亦有变更」时的处置——skip 跳过写入并出 warn 事件（默认，防覆盖人工编辑）
                             // | overwrite 覆盖远端继续更新。admin 面板控件随 T25 落地。
  minioEndpoint: '',           // MinIO/S3 兼容端点（path-style 访问），空=未配置
  minioBucket: '',             // 图床桶，空=未配置
  minioAccessKey: '',
  minioSecretKey: '',
  minioPrefix: 'wp-media',   // 对象键前缀（发布图片落在 <prefix>/<yyyyMM>/<sha1>.<ext>）
  // —— 单篇发布编排 tunables（wpPublishFlow / wp.routes / minioStore 共用）——
  wpDedupeMode: 'both',      // 单篇发布去重依据：off|title|slug|both（both=先 slug 后 title）
  wpImageTarget: 'minio',    // 内联 data:image 转存目标：minio 图床 | media WordPress 媒体库 | none 不转存
  wpTimeoutMs: 60000,        // WP 客户端请求超时（毫秒）
  minioConflictPolicy: 'rename', // 对象重名处置：rename 追加后缀 | overwrite 覆盖 | skip 直接复用
  minioUrlMode: 'public',    // 图床外链形态：public 公网直链 | presign 预签名（会过期）
  minioPresignTtlSec: 3600,  // 预签名有效期（秒）
  minioKeyTemplate: '{prefix}/{yyyy}{mm}/{sha1}.{ext}', // 对象键模板；空=等价老行为 <prefix>/<yyyyMM>/<sha1前24>.<ext>
  // —— LLM 多供应商多模型（供应商预设 + 生图模型；详见 src/publisher/imageGen.mjs）——
  // 零回归口径：llmBaseUrl/llmApiKey/llmModel 三键语义完全不变（文本模型仍走 settings.llmModel 消费），
  // 这里只新增「选哪家供应商 / 用哪个生图模型」两个维度；llmVideoModel 本期仅占位（外部实测未给视频端点契约）。
  llmProvider: 'custom',        // LLM 供应商：sensenova | minimax | custom（自定义 OpenAI 兼容）。
                                // 选 sensenova/minimax 时前端自动填 Base URL 预设（用户可改），不强制改写已保存值。
                                // 默认选中项口径（复核 NICE-TO-HAVE #5 的裁定）：需求 D「默认供应商 SenseNova + MiniMax，
                                // 另有自定义供应商」指的是【内置预设集合】（三家都在 imageGen.LLM_PROVIDERS 里齐备，
                                // 前端下拉三选一），不是「出厂默认选中哪一家」。默认选中项保持 'custom'：
                                // ① 本仓出厂状态下 llmBaseUrl 为空，custom 的 Base URL 预设同样为空 → 无论默认选中哪家，
                                //    用户都必须自己填地址才能用；② 存量配置（data/config.json 已有 llmProvider 键的用户）
                                //    不该被默认值改动语义；③ 「默认供应商」若要改，须先确定 SenseNova 的 Key 由谁提供。
                                // 详见 docs/功能使用说明-[V0.1.0]-[20261117].md 的 LLM 供应商一节。
  llmImageModel: '',            // 生图模型 id（留空=不生图；与 llmModel 相互独立——生图端点与 chat 端点不兼容，故不复用文本模型）
  llmVideoModel: '',            // 视频生成模型 id【占位】：本期不实现调用链（外部实测未给视频端点契约），仅保存与下拉回填
  llmImageAspectRatio: '1:1',   // 生图画面比例（仅 MiniMax 请求体的 aspect_ratio；其余供应商忽略该值）
  wpAutoFeaturedImage: false,   // 发布时无特色图则生图一张当特色图（总开关，默认关=零回归）
};

// 可配置字段白名单 + 类型校验规则
// 定时发布策略的时刻形态（HH:MM / 逗号分隔 HH:MM 列表，24 小时制；跨字段范围校验见 setConfig 的策略块）
const RE_SCHEDULE_TIME = /^\d{2}:\d{2}$/;
const RE_SCHEDULE_TIMES = /^(\d{2}:\d{2})(\s*,\s*\d{2}:\d{2})*$/;
// 'HH:MM' → 当日分钟数（跨字段块比较 from<to 用）
const hmToMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const SCHEMA = {
  llmBaseUrl:       { type: 'string',  allowEmpty: true,  mask: false },
  llmApiKey:        { type: 'string',  allowEmpty: true,  mask: true  },
  llmModel:         { type: 'string',  allowEmpty: false, mask: false },
  outputDir:        { type: 'string',  allowEmpty: false, mask: false },
  concurrency:      { type: 'int',     min: 1, max: 64,   mask: false },
  requestTimeout:   { type: 'int',     min: 1000,         mask: false },
  userAgent:        { type: 'string',  allowEmpty: false, mask: false },
  feishuCookies:    { type: 'string',  allowEmpty: true,  mask: true  },
  adminPort:        { type: 'int',     min: 1024, max: 65535, mask: false },
  trustedProxy:     { type: 'string',  allowEmpty: true,  mask: false }, // B-04：受信代理 IP 白名单（逗号分隔 IP；空=不信任任何 XFF）
  // v2 引擎 tunables（新增白名单项）
  retryMax:         { type: 'int',     min: 0, max: 10,       mask: false },
  // B-16①（audit 域2#7）：min 1→0——0=不限流（A-24 isUnlimitedRate 语义：非有限值或 <=0 恒放行）。
  // 原 min:1 使「全局关限流」无法经配置表达（400 不能小于 1），而引擎层 globalParams（queue.mjs:60
  // n>=0 接收）与任务级白名单（paramsWhitelist ZERO_IS_VALID 含 ratePerMinute）都已放行 0——
  // 三层口径在此收敛：配置层不再单独拒绝合法语义值。
  rateLimitPerMin:  { type: 'int',     min: 0, max: 100000,   mask: false },
  rateBurst:        { type: 'int',     min: 1, max: 1000,     mask: false },
  browserPoolSize:  { type: 'int',     min: 1, max: 8,        mask: false },
  batchSize:        { type: 'int',     min: 1, max: 10000,    mask: false },
  flushIntervalMs:  { type: 'int',     min: 50, max: 60000,   mask: false },
  autoTuneEnabled:  { type: 'bool',    mask: false },
  // robots/sitemap/翻页接线（values 枚举由 setConfig 的 string 分支校验）
  robotsMode:       { type: 'string',  allowEmpty: false, mask: false, values: ['log', 'enforce', 'off'] },
  paginationBudget: { type: 'int',     min: 0, max: 10000,    mask: false },
  nativeMarkdown:   { type: 'bool',    mask: false },
  // 发布渠道（WordPress + MinIO 图床）；wpAppPassword/minioSecretKey 随 MASK_KEYS 自动加密落盘+脱敏回显
  wpSiteUrl:        { type: 'string',  allowEmpty: true,  mask: false },
  wpUsername:       { type: 'string',  allowEmpty: true,  mask: false },
  wpAppPassword:    { type: 'string',  allowEmpty: true,  mask: true  },
  wpDefaultStatus:  { type: 'string',  allowEmpty: false, mask: false },
  wpScheduleStart:  { type: 'string',  allowEmpty: true,  mask: false, pattern: /^\d{4}-\d{2}-\d{2}$/ }, // 递增排程起始日期；空=立即发布
  // 定时发布策略（additive：未配置时 mode=off，逐字节保持现状）
  wpScheduleMode:       { type: 'string', allowEmpty: false, mask: false, values: ['off', 'fixed', 'random'] },
  wpScheduleStartTime:  { type: 'string', allowEmpty: true,  mask: false, pattern: RE_SCHEDULE_TIME, patternMsg: '必须是 HH:MM 起始时刻（24 小时制，留空表示 00:00）' },
  wpSchedulePerDay:     { type: 'int',    min: 1, max: 100,  mask: false },
  wpScheduleFixedTimes: { type: 'string', allowEmpty: true,  mask: false, pattern: RE_SCHEDULE_TIMES, patternMsg: '必须是逗号分隔的 HH:MM 时刻列表（如 09:00,15:00）' },
  wpScheduleRandomFrom: { type: 'string', allowEmpty: true,  mask: false, pattern: RE_SCHEDULE_TIME, patternMsg: '必须是 HH:MM 时刻（24 小时制，如 09:00）' },
  wpScheduleRandomTo:   { type: 'string', allowEmpty: true,  mask: false, pattern: RE_SCHEDULE_TIME, patternMsg: '必须是 HH:MM 时刻（24 小时制，如 18:00）' },
  wpCategoryEnabled:{ type: 'bool',    mask: false },
  wpAutoPublish:    { type: 'bool',    mask: false },
  wpConflictPolicy: { type: 'string',  allowEmpty: false, mask: false, values: ['overwrite', 'skip'] }, // P04（枚举走 setConfig string 分支校验，仿 minioConflictPolicy 先例）
  minioEndpoint:    { type: 'string',  allowEmpty: true,  mask: false },
  minioBucket:      { type: 'string',  allowEmpty: true,  mask: false },
  minioAccessKey:   { type: 'string',  allowEmpty: true,  mask: false },
  minioSecretKey:   { type: 'string',  allowEmpty: true,  mask: true  },
  minioPrefix:      { type: 'string',  allowEmpty: true,  mask: false },
  // 单篇发布编排 tunables（字符串枚举走 values 校验，见 setConfig string 分支）
  wpDedupeMode:        { type: 'string',  allowEmpty: false, mask: false, values: ['off', 'title', 'slug', 'both'] },
  wpImageTarget:       { type: 'string',  allowEmpty: false, mask: false, values: ['minio', 'media', 'none'] },
  wpTimeoutMs:         { type: 'int',     min: 5000, max: 300000, mask: false },
  minioConflictPolicy: { type: 'string',  allowEmpty: false, mask: false, values: ['rename', 'overwrite', 'skip'] },
  minioUrlMode:        { type: 'string',  allowEmpty: false, mask: false, values: ['public', 'presign'] },
  minioPresignTtlSec:  { type: 'int',     min: 60, max: 604800, mask: false },
  minioKeyTemplate:    { type: 'string',  allowEmpty: true,  mask: false },
  // LLM 多供应商多模型（values 枚举由 setConfig 的 string 分支校验；mask 一律 false——
  //  API Key 仍只复用 llmApiKey 一把，不新增第二个密钥键）
  llmProvider:         { type: 'string',  allowEmpty: false, mask: false, values: ['sensenova', 'minimax', 'custom'] },
  llmImageModel:       { type: 'string',  allowEmpty: true,  mask: false },
  llmVideoModel:       { type: 'string',  allowEmpty: true,  mask: false }, // 占位键：仅保存，无调用链
  llmImageAspectRatio: { type: 'string',  allowEmpty: true,  mask: false },
  wpAutoFeaturedImage: { type: 'bool',    mask: false },
};
// 脱敏字段清单（persist 加密与 getConfig 掩码共用）
const MASK_KEYS = Object.keys(SCHEMA).filter(k => SCHEMA[k].mask);

let cache = null;

// F-48：掩码占位符唯一字面量（原 adminServer GET 8 圆点 / POST 8 问号两种并存收敛于此）
export const MASK = '••••••••';

function sha256(s) { return createHash('sha256').update(String(s)).digest('hex'); }

// ===== B-02：口令哈希（scrypt 加盐，零新增依赖）=====
// 存储形态 `scrypt$<saltHex>$<hashHex>`；存量 sha256 hex（出厂默认与历史 config.json）继续可验，
// 成功登录后由 checkAdminPassword 自动重哈希升级（平滑迁移）。出厂默认 DEFAULTS.adminPasswordHash
// 维持 sha256('admin123') 形态：isDefaultAdminPassword 按验密口径判断（verify 密码而非字符串等值），
// 新装/旧库两种形态都能命中「首登强制改密门」。
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 }; // ~16MB 内存、约几十 ms——登录路径可接受，且天然抬高在线爆破成本
const SCRYPT_KEYLEN = 64;
export function hashPassword(pwd) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(pwd), salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
// 定长十六进制串常数时间比较（长度不等仍执行一次等长比较抹平时序差，长度本身非秘密）
function safeHexEqual(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) { timingSafeEqual(ba, ba); return false; }
  return timingSafeEqual(ba, bb);
}
// 验密：scrypt 形态走加盐验证；sha256 hex 形态（存量）走原口径摘要比较
export function verifyPassword(pwd, stored) {
  const s = String(stored || '');
  if (s.startsWith('scrypt$')) {
    const [, saltHex, hashHex] = s.split('$');
    if (!saltHex || !hashHex) return false;
    try {
      const salt = Buffer.from(saltHex, 'hex');
      const expect = Buffer.from(hashHex, 'hex');
      const got = scryptSync(String(pwd ?? ''), salt, expect.length || SCRYPT_KEYLEN, SCRYPT_PARAMS);
      return timingSafeEqual(got, expect);
    } catch { return false; }
  }
  if (!/^[0-9a-f]{64}$/i.test(s)) return false; // 未知形态/空哈希：一律拒绝（不因坏数据放行）
  return safeHexEqual(sha256(String(pwd ?? '')), s);
}

// ===== F-53：敏感字段加密落盘（可选，密钥走环境变量 CONFIG_CRYPTO_KEY）=====
const ENC_PREFIX = 'enc:v1:';
function cryptoKey() {
  const s = process.env.CONFIG_CRYPTO_KEY;
  return s ? createHash('sha256').update(String(s)).digest() : null;
}
// 未设密钥时敏感字段以明文落盘（T1-03 冻结断言兼容）。原实现完全静默——部署面极易漏配而无人知晓。
// 现在每个进程只警告一次（提示键名，绝不打印值）：既保留明文落盘行为，又让「未加密」可被观测。
let plaintextWarned = false;
function warnPlaintextSecrets() {
  if (plaintextWarned) return;
  plaintextWarned = true;
  // T08：文案与 store 侧凭据明文告警对齐（统一『data/ 属凭据级资产』口径，见 db/store.mjs warnPlaintextCredentialAtRest）
  log.warn('CONFIG_CRYPTO_KEY 未设置：llmApiKey/feishuCookies 等敏感字段将以明文写入 data/config.json（建议设置该环境变量启用 AES-256-GCM 静态加密；data/ 目录属凭据级资产，请按凭据资产管理——权限收紧、不进版本库/备份外发）');
}
function encryptValue(v) {
  const key = cryptoKey();
  if (!key || v == null || v === '') return v;
  try {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([c.update(String(v), 'utf8'), c.final()]);
    return `${ENC_PREFIX}${iv.toString('base64')}.${enc.toString('base64')}.${c.getAuthTag().toString('base64')}`;
  } catch (e) { log.warn(`配置加密失败（按明文落盘）：${e.message}`); return v; }
}
// 解密失败的处理（P2 修复 2026-10-15 收口三轮）：原实现返回 Symbol 作哨兵，但所有消费点
// （config.mjs 构建 settings、llmAgent.hasLlm、feishuAuth 探测）都用 truthiness 判空——
// 而 Boolean(Symbol()) === true，注释声称的「空串与哨兵同为 falsy」并不成立。结果是密钥漂移场景
// （CONFIG_CRYPTO_KEY 缺失/轮换/不匹配）下 settings.llmApiKey 变成 Symbol：hasLlm() 返回 true、
// getAgent() 构造不抛，首次请求才抛 `Cannot convert a Symbol value to a string`，整条 LLM 链路 500
// 而非按设计静默降级到方法论决策树——「宁缺勿假」（F-53）被自己的哨兵打破。
// 现改为：解密失败统一归一为 ''（falsy，降级路径立即生效），另以 decryptFailures 集合记录
// 「哪些字段解不开」供诊断（只记键名，绝记值），需要时可查、不影响取用语义。
export const DECRYPT_FAILED = null; // 兼容导出：保留符号位，值改为 falsy（旧调用方判空语义不变）
const decryptFailures = new Set();
export function decryptFailureKeys() { return [...decryptFailures]; }
function decryptValue(v, keyName = '') {
  if (typeof v !== 'string' || !v.startsWith(ENC_PREFIX)) return v;
  const key = cryptoKey();
  if (!key) {
    log.warn(`config.json 字段 ${keyName || '(敏感字段)'} 已加密但未设置 CONFIG_CRYPTO_KEY，无法解密（按空值处理）`);
    decryptFailures.add(keyName || '(敏感字段)');
    return '';
  }
  try {
    const [iv, data, tag] = v.slice(ENC_PREFIX.length).split('.').map(x => Buffer.from(x, 'base64'));
    const d = createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch (e) {
    log.warn(`config.json 字段 ${keyName || '(敏感字段)'} 解密失败（密钥不匹配或密文损坏）：${e.message}`);
    decryptFailures.add(keyName || '(敏感字段)');
    return '';
  }
}

function initialAdminPassword() {
  const pwd = String(process.env.ADMIN_PASSWORD || '').trim();
  if (pwd && pwd.length < 8) throw new Error('ADMIN_PASSWORD 至少需要 8 位字符');
  return pwd;
}

function applyInitialAdminPassword(data) {
  const pwd = initialAdminPassword();
  if (!pwd) return data;
  const stored = String(data.adminPasswordHash || '');
  if (stored && !verifyPassword('admin123', stored)) return data;
  if (decryptFailureKeys().length) {
    throw new Error('ADMIN_PASSWORD 初始化失败：config.json 存在无法解密的敏感字段，请先设置正确的 CONFIG_CRYPTO_KEY');
  }
  const next = { ...data, adminPasswordHash: hashPassword(pwd) };
  persist(next);
  log.info('已使用 ADMIN_PASSWORD 初始化管理员口令并保存哈希');
  return next;
}

function load() {
  let data;
  try {
    const raw = readFileSync(CONFIG_PATH, 'utf8');
    data = { ...DEFAULTS, ...JSON.parse(raw) };
    for (const k of MASK_KEYS) data[k] = decryptValue(data[k], k); // 缓存持明文（运行时 settings/登录链需要）
  } catch (e) {
    // P2 修复（2026-10-15 收口三轮）：解析失败原来静默回退 DEFAULTS——磁盘满/写入中断导致的截断
    // config.json 会让 llmApiKey/outputDir/飞书 Cookie 全部悄悄重置为出厂值且无迹可查。现在明确告警
    // 并把坏文件备份为 .corrupt-<ts>，管理员可据此恢复。
    if (e.code !== 'ENOENT') {
      log.err(`data/config.json 读取或解析失败（已回退默认配置）：${e.message}`);
      try { copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.corrupt-${Date.now()}`); } catch { /* 备份失败不阻断 */ }
    }
    data = { ...DEFAULTS };
  }
  return applyInitialAdminPassword(data);
}

function persist(data) {
  const out = { ...data };
  for (const k of MASK_KEYS) {
    // P2 修复（2026-10-15 收口三轮）：告警分支条件原来写反了——`else if (!cryptoKey())` 只在敏感字段
    // 为**空值**且无密钥时告警；真正写入非空 llmApiKey/feishuCookies 时 encryptValue 无 key 原样返回，
    // 于是「静默明文落盘」恰恰发生在最该告警的时刻，而注释写的意图（正要写非空敏感字段）没兑现。
    if (out[k]) {
      if (!cryptoKey()) warnPlaintextSecrets(); // 正要写非空敏感字段且无密钥：一次性明文告警
      out[k] = encryptValue(out[k]); // 静态加密仅触盘，缓存不回写
    }
  }
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  // P2 修复（2026-10-15 收口三轮）：裸 writeFileSync 非原子——写盘过程崩溃/磁盘满会留下截断的
  // config.json，重启后配置全丢。改为写临时文件后 rename 替换（同分区 rename 原子）。
  const tmp = `${CONFIG_PATH}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf8');
    renameSync(tmp, CONFIG_PATH);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* 清理失败不阻断 */ }
    throw e;
  }
}

function ensureCache() {
  if (cache === null) cache = load();
  return cache;
}

// 读取完整配置（敏感字段脱敏；adminPasswordHash 与 SCHEMA mask 字段统一 MASK）
export function getConfig() {
  const c = ensureCache();
  const out = {};
  for (const [k, v] of Object.entries(c)) {
    out[k] = (MASK_KEYS.includes(k) || k === 'adminPasswordHash') && v ? MASK : v;
  }
  return out;
}

// 读取实际值（内部使用，敏感字段明文）
export function getConfigRaw() {
  return ensureCache();
}

// F-60：outputDir 解析后必须位于工作区根内（ROOT，由 core/paths 按模块位置上溯唯一推导），拒绝任意系统目录
// 只认 ROOT 的并集改为单集：原来 [ROOT, process.cwd()] 取并集，从父目录启动进程时 CWD 落在项目之外，
// outputDir 便可指向项目外的任意目录（/api/output 借配置枚举任意目录树、任务打包读取目录内容）。
// 标准启动链（node run.mjs，CWD=ROOT）行为完全不变；子目录启动亦不变（ROOT 判定本就覆盖）。
function isInsideWorkspace(v) {
  const norm = p => (process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p).replace(/\/+$/, '');
  const t = norm(resolve(String(v)));
  const r = norm(resolve(ROOT));
  return t !== r && t.startsWith(r + '/');
}

// 校验并合并配置；input 中的敏感字段若为脱敏占位符则忽略（未修改）。
// B-07（audit 域3#9+域4#6/#7 合并）：读缓存-校验-合并整体移入模块级串行链内执行——原实现校验/合并在
// 链外同步跑，两次并发保存不相交字段时都基于同一旧快照计算 next，链只串行化了「落盘」，后写者仍会
// 静默覆盖先写者的字段（丢设置）。链内每次从最新 cache 读并合并，后写者天然包含先写者已提交的字段。
// persist 抛错（磁盘满/权限）时链内不提交缓存、不广播 reload，内存与磁盘始终一致。
export function setConfig(input) {
  setConfigChain = setConfigChain.then(async () => {
    const cur = ensureCache();
    const next = { ...cur };
    const errors = [];

    for (const [key, rule] of Object.entries(SCHEMA)) {
      if (!(key in input)) continue;
      let val = input[key];
      // 脱敏占位符表示未修改，跳过；空字符串表示清空
      if (rule.mask && val === MASK) continue;
      // F-10：llmApiKey 留空表示不修改（此前空串落盘清空已有 key，静默降级决策树）；
      // 显式清空走数据维护 resetConfig。feishuCookies 的空串清空语义被 T1-08 冻结，保持原行为。
      if (key === 'llmApiKey' && val === '' && cur.llmApiKey) continue;
      if (rule.type === 'int') {
        const n = Number(val);
        if (!Number.isInteger(n)) { errors.push(`${key} 必须是整数`); continue; }
        if (rule.min !== undefined && n < rule.min) { errors.push(`${key} 不能小于 ${rule.min}`); continue; }
        if (rule.max !== undefined && n > rule.max) { errors.push(`${key} 不能大于 ${rule.max}`); continue; }
        next[key] = n;
      } else if (rule.type === 'bool') {
        // 布尔类型（v2 tunables）：宽进严出，落盘统一为 boolean
        if (val === true || val === 'true' || val === 1 || val === '1') next[key] = true;
        else if (val === false || val === 'false' || val === 0 || val === '0') next[key] = false;
        else { errors.push(`${key} 必须是布尔值`); continue; }
      } else {
        if (!rule.allowEmpty && !String(val).trim()) { errors.push(`${key} 不能为空`); continue; }
        // 枚举校验（additive：仅带 values 规则的字段生效，如 robotsMode）
        if (Array.isArray(rule.values) && !rule.values.includes(String(val))) { errors.push(`${key} 必须是 ${rule.values.join(' / ')} 之一`); continue; }
        // 正则校验（additive：仅带 pattern 规则的字段生效，如 wpScheduleStart 的 YYYY-MM-DD）。
        // 空串是 allowEmpty 字段的合法值（此处表示「立即发布」），不参与正则判定。
        // patternMsg（additive 可选字段）：时刻类键的专属文案；未提供时保持原有默认文案
        // （wpScheduleStart 不提供 → 文案逐字节不变，既有冻结断言不破）。
        if (rule.pattern && String(val) && !rule.pattern.test(String(val))) {
          errors.push(`${key} ${rule.patternMsg ?? '必须是 YYYY-MM-DD 日期（留空表示立即发布）'}`);
          continue;
        }
        // F-60：产物目录必须位于工作区内——越界值（任意系统绝对路径）拒绝并回 400，
        // 防 /api/output 借配置枚举任意目录树、任务打包读取目录内容
        if (key === 'outputDir' && !isInsideWorkspace(val)) { errors.push('outputDir 必须位于项目工作区内（相对路径如 ./output）'); continue; }
        next[key] = String(val);
      }
    }

    // 管理员密码（单独处理，明文→scrypt 加盐哈希；B-02：原 sha256 无盐口径退役，verifyPassword 仍兼容存量）
    if (input.adminPassword !== undefined) {
      const pwd = String(input.adminPassword);
      if (pwd.length < 8) errors.push('管理员密码至少 8 位');
      else next.adminPasswordHash = hashPassword(pwd);
    }

    // —— 定时发布策略跨字段校验（SCHEMA 是逐键循环，单键无法表达「mode=fixed 才要求时刻非空」）——
    // 【取值来源】一律读「合并快照 next」——上面的逐键循环已把「key in input ? 本批写入值 : cur[key]（存量值）」
    // 写进 next（被逐键校验拒绝的键保持存量值），绝不直接读 input。否则「存量 mode=fixed + 已有合法时刻、
    // 本批仅改 perDay」会被误判为时刻为空而 400 误伤。本批已有逐键 errors 时块仍执行（可能追加冗余错误，
    // 可接受——同批 400 一次性报全优于静默半报）。合并后 mode==='off' 直接跳过（off 不强制清空其余键，
    // 用户临时关策略再开不必重填）。
    {
      const mode = String(next.wpScheduleMode ?? 'off');
      const hmOk = (t) => RE_SCHEDULE_TIME.test(t) && Number(t.slice(0, 2)) < 24 && Number(t.slice(3, 5)) < 60;
      if (mode === 'fixed') {
        const raw = String(next.wpScheduleFixedTimes ?? '').trim();
        if (!raw) {
          errors.push('定时发布策略为「定点时刻」时必须填写定点时刻列表（如 09:00,15:00）');
        } else {
          const items = raw.split(',').map(s => s.trim()).filter(Boolean);
          const bad = items.filter(t => !hmOk(t));
          if (bad.length) errors.push(`定点时刻列表含非法时刻（需 HH:MM 且 24 小时制）：${bad.join('、')}`);
          // 重复时刻直接拒绝（不做静默去重）：fixed 循环复用本身就会产生同日同时刻槽位，
          // 列表内重复会叠加成三连发，透明报错优于静默。
          const seen = new Set(), dup = [];
          for (const t of items) { if (seen.has(t)) dup.push(t); seen.add(t); }
          if (dup.length) errors.push(`定点时刻列表存在重复项：${[...new Set(dup)].join('、')}`);
        }
      } else if (mode === 'random') {
        const from = String(next.wpScheduleRandomFrom ?? '').trim();
        const to = String(next.wpScheduleRandomTo ?? '').trim();
        if (!from || !to) {
          errors.push('定时发布策略为「随机时段」时必须填写随机时段的起止时刻（如 09:00 与 18:00）');
        } else if (!hmOk(from) || !hmOk(to)) {
          errors.push('随机时段起止时刻格式不合法：需 HH:MM（24 小时制）');
        } else if (hmToMin(from) >= hmToMin(to)) {
          errors.push('随机时段起始时刻必须早于结束时刻（不支持跨零点窗口）');
        }
      }
      // 起始时刻与起始日期配套（任意 mode 都校验）：起始日期留空=立即发布，时刻无意义——宁响勿哑，
      // 不做静默忽略；该组合在正常配置面不可达，引擎侧另有防御（schedule.mjs initialNext 同形 throw）。
      const startTime = String(next.wpScheduleStartTime ?? '').trim();
      if (startTime) {
        if (!hmOk(startTime)) {
          errors.push('wpScheduleStartTime 必须是 HH:MM 起始时刻（24 小时制，留空表示 00:00）');
        } else if (!String(next.wpScheduleStart ?? '').trim()) {
          errors.push('起始时刻仅在已填写起始日期时生效（起始日期留空=立即发布，时刻无意义）：请填写起始日期，或清空起始时刻');
        }
      }
    }

    if (errors.length) return { ok: false, errors };
    persist(next);
    cache = next;
    // 热生效广播：config.mjs 的 reload() 重新构建 settings 快照（UA/超时等现读方立即看到新值）。
    // 放在 persist 成功之后——落盘失败就不广播，避免「广播了新值但磁盘是旧的」。
    try { const { reload } = await import('./config.mjs'); reload(); } catch (e) { log.dim(`配置热生效广播失败（下次重启生效）：${e.message}`); }
    return { ok: true };
  }).catch((e) => {
    log.err(`配置持久化失败（内存缓存未更新，磁盘保持原值）：${e?.message || e}`);
    return { ok: false, errors: ['配置保存失败：写入磁盘出错，内存配置未更改（请检查磁盘空间与 data/ 目录权限）'] };
  });
  return setConfigChain;
}
let setConfigChain = Promise.resolve();

// 校验管理员密码。B-02：scrypt 加盐验证（timingSafeEqual 常数时间），兼容存量 sha256 hex；
// 存量【自定义口令】的 sha256 哈希在首次成功登录时自动重哈希升级为 scrypt（平滑迁移：升级失败仅告警，
// 本次仍按原哈希放行，下次成功登录重试升级）。出厂默认哈希刻意不触发升级落盘——默认口令的防线是
// F-01 首登强制改密门（改密即落 scrypt），且升级不写盘可保持「未做任何配置改动时 config.json 不存在」
// 的既有语义（e2e config C-02 冻结断言）。
export function checkAdminPassword(pwd) {
  const c = ensureCache();
  const stored = String(c.adminPasswordHash || '');
  const ok = verifyPassword(pwd, stored);
  if (ok && !stored.startsWith('scrypt$') && stored !== DEFAULTS.adminPasswordHash) {
    try {
      const upgraded = hashPassword(pwd);
      const next = { ...c, adminPasswordHash: upgraded };
      persist(next);
      cache = next;
      log.info('管理员口令哈希已升级为 scrypt 加盐存储（存量 sha256 平滑迁移）');
    } catch (e) {
      log.warn(`口令哈希升级为 scrypt 失败（本次仍按原哈希放行，下次登录重试）：${e?.message || e}`);
    }
  }
  return ok;
}

// 是否仍是出厂默认口令（B-02：改按验密口径判断——verify('admin123', stored) 同时覆盖
// 新装 scrypt 形态与存量 sha256 形态；验证结果按哈希串缓存，避免每次请求都跑一次 scrypt）。
// auth.mjs 的 isDefaultPassword（首登门/启动告警）与 adminServer 启动检测共用本判定。
let defaultPwdCache = { hash: null, isDefault: false };
export function isDefaultAdminPassword() {
  try {
    const h = String(ensureCache().adminPasswordHash || '');
    if (defaultPwdCache.hash !== h) {
      defaultPwdCache = { hash: h, isDefault: verifyPassword('admin123', h) };
    }
    return defaultPwdCache.isDefault;
  } catch { return false; }
}

// 数据维护：恢复出厂配置（全部字段回 DEFAULTS）；keepAdminAccess=true 保留登录密码哈希与后台端口（防自锁）。
// B-07：纳入与 setConfig 同一条模块级串行链（防与并发保存互相覆盖），并按 persist→cache 顺序提交——
// 原实现先改 cache 再 persist，与 setConfig 修复后的顺序相反（persist 抛错时内存已被改写，出现
// 「内存是新值、磁盘是旧值」的分裂态）。成功提交后触发 config.mjs reload（settings 快照同步刷新）。
// 注意：本函数从同步返回值改为返回 Promise（原同步返回 next 的语义没有外部消费方——调用方
// maintenance.routes 已同步改为 await；返回值供测试注入/将来复用）。
export function resetConfig(keepAdminAccess = true) {
  setConfigChain = setConfigChain.then(async () => {
    const cur = ensureCache();
    const next = { ...DEFAULTS };
    if (keepAdminAccess) {
      next.adminPasswordHash = cur.adminPasswordHash;
      next.adminPort = cur.adminPort;
    }
    persist(next);
    cache = next;
    try { const { reload } = await import('./config.mjs'); reload(); } catch (e) { log.dim(`配置热生效广播失败（下次重启生效）：${e.message}`); }
    return next;
  }).catch((e) => {
    log.err(`恢复出厂配置失败（内存缓存未更新，磁盘保持原值）：${e?.message || e}`);
    throw e;
  });
  return setConfigChain;
}

// 配置路径（供管理后台端口读取等）
export const configPath = CONFIG_PATH;
