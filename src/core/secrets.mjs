// 凭据形态扫描（core 层；安全加固项）：产物落盘前检测已知凭据格式，命中即拒收该单元
// 设计纪律（三条，缺一不可）：
//   ① 只报形态（pattern id + 行号），绝不回传匹配到的原文——命中信息会经通道异常进入
//      task_events 与日志，回传原文等于把凭据从一个位置复制到另一个位置（与安全复审 S-02
//      「API 面脱敏」同源：脱敏必须在所有出口一致，漏一个口子则前面全部白做）；
//   ② 高置信形态（固定前缀 / 私钥块）一律命中；通用赋值形态要求值具备足够长度与字符混合度
//      并排除占位符，压低文档示例（`api_key: your-key-here`）的误报——误报会把正常文档件
//      判成失败单元，是真实可用性代价；
//   ③ 纯函数、零依赖、零 I/O（core 层纪律）：本模块只判定，拒收策略（跳过/记事件/计数）由调用方决定。
// 覆盖范围说明：本模块面向「仓库镜像/知识库解包」这类把原始文件内容搬进产物的通道；站点抓取
// 通道（siteCrawl）产出来自公开网页正文，误报面更大且泄露面不同，未接入（如实记录，不谎称全覆盖）。

// 高置信形态：固定前缀或结构唯一，误报率极低，出现即视为凭据
// 注意 openai 模式的负向前查：`sk-ant-` 是 Anthropic 键，不加排除会被两个模式同时命中、
// 同一条秘密报两行（错误信息翻倍且误导排查方向）
const HIGH_CONFIDENCE = [
  ['openai_key', /sk-(?!ant-)[A-Za-z0-9_-]{20,}/],
  ['anthropic_key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['aws_access_key_id', /\bAKIA[0-9A-Z]{16}\b/],
  ['google_api_key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['github_pat_classic', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['github_pat_fine', /\bgithub_pat_[A-Za-z0-9_]{22,}\b/],
  ['slack_token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ['aliyun_access_key_id', /\bLTAI[A-Za-z0-9]{12,}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['private_key_block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

// 通用赋值形态：`key: value` / `key=value`。值必须同时满足长度、非占位符才算命中
const ASSIGNMENT = /(?:^|[^A-Za-z0-9_])(?:api[_-]?key|api[_-]?secret|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|admin[_-]?token|private[_-]?token|password|passwd)\s*[:=]\s*["']?([^\s"'`,;)\]}]{16,})["']?/gi;

// 占位符与模板标记：文档示例的典型形态，出现即排除（大小写不敏感）
const PLACEHOLDER = /(your|here|example|sample|placeholder|changeme|change-me|redacted|dummy|fake|<|>|\$\{|\{\{|\.\.\.|xxxx|\*{3})/i;

// 值的可信度：长度达标、非占位符、且含数字。要求含数字是因为真实密钥/令牌几乎总是字母数字
// 混合（base64/hex/带分隔符），而纯字母串更可能是普通英文词——这一条把 `api_key: abcdefghijklmnop`
// 这类正常文本放过，同时不漏 16 位纯数字口令。误报可经任务参数 secretsScan=false 关闭。
function looksLikeSecret(value) {
  if (value.length < 16) return false;
  if (PLACEHOLDER.test(value)) return false;
  if (!/[0-9]/.test(value)) return false;
  return true;
}

/**
 * 扫描文本中的凭据形态。
 * @param {string} text 待扫描文本
 * @returns {Array<{id:string,line:number}>} 命中列表（仅形态 id 与行号，绝不含匹配原文）。
 *   同一行已被高置信形态命中时，不再追加 assignment_secret——避免一条秘密报两种形态、
 *   错误信息翻倍且误导排查方向。
 */
export function scanSecrets(text) {
  if (typeof text !== 'string' || !text) return [];
  const hits = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let hiHit = false;
    for (const [id, re] of HIGH_CONFIDENCE) {
      if (re.test(line)) { hits.push({ id, line: i + 1 }); hiHit = true; }
    }
    if (hiHit) continue; // 高置信已覆盖本行，通用形态不再重复计
    ASSIGNMENT.lastIndex = 0; // g 标志：每次扫描前复位，避免跨调用残留 lastIndex
    let m;
    while ((m = ASSIGNMENT.exec(line)) !== null) {
      if (looksLikeSecret(m[1])) { hits.push({ id: 'assignment_secret', line: i + 1 }); break; }
    }
  }
  return hits;
}

/**
 * 命中的可读摘要（供日志/事件；只含形态 id 与行号，安全纪律同 ①）。
 * @param {Array<{id:string,line:number}>} hits
 * @returns {string} 如 `openai_key@L12, assignment_secret@L40`；无命中返回空串
 */
export function describeHits(hits) {
  if (!Array.isArray(hits) || !hits.length) return '';
  return hits.map(h => `${h.id}@L${h.line}`).join(', ');
}
