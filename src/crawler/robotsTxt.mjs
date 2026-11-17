// robots.txt 纯解析与评估（RFC 9309）：零网络、零依赖、零 IO——调用方自行取回文本后喂给本模块。
// 职责边界：本模块只回答「给定 robots 文本 + URL + agent，放不放行」（纯函数），
// 不做「何时取 / 取哪个站 / 缓存多久」的决策（取回与缓存留给 recon/pipeline 接线，见 §13.1 收口思路）。
// 语义要点（RFC 9309 + Google 生产姿态）：
//   · 组：连续 user-agent 行合成一组；组内规则归属其后直至下一 UA 行；先于任何 UA 行的规则丢弃（§2.1）
//   · 组选择：UA token 精确匹配（大小写不敏感）；多组命中取最具体（token 最长，精确匹配下等长、
//     退化为文档序先者，实现仍按最长优先书写以兼容未来的前缀匹配扩展）；无命中回退 '*' 组；
//     连 '*' 组都没有 → 无可用组：groupMatched=false 且放行
//   · 规则匹配：路径取 URL 的 pathname+search（hash 不参与，query 参与）；按匹配长度最长优先，
//     等长 Allow 优先；'*' 通配任意序列（含空串）、'$' 锚定路径末尾；空 Disallow:（空串）视为放行全部
//   · 尾斜杠意图补判（borrow:R2-2，firecrawl robots-txt.ts 实践移植的窄口径版）：站点写 `Disallow: /path/`
//     的意图通常覆盖无斜杠入口，RFC 字面语义二者独立。仅在同时满足以下三条时把无斜杠路径改判为禁：
//     (a) 字面评估放行；(b) 无任何 Allow 规则字面命中该路径（放行来自「无规则命中」而非显式 Allow
//     例外）；(c) 带斜杠变体被禁，且禁用规则是非锚定的目录型 Disallow（去尾斜杠后恰为本路径前缀）。
//     只收紧不放宽；显式 Allow 例外（如 Allow: /only$ + Disallow: /）不被本检查推翻。
//   · 防御性（畸形输入一律跳过/兜底，绝不抛异常）：单行 >8KB 截断、CRLF/LF/CR 混用、指令大小写混用、
//     UA 行多 token 取第一个（并截到 RFC product-token 字符）、'#' 注释剥离、UTF-8 BOM、
//     crawl-delay 非法值 → null、未知指令静默忽略（§4）
const MAX_LINE_CHARS = 8192;  // 单行长度上限（8KB 按字符计）：超长行截断，防故障/恶意响应拖垮解析
const PRODUCT_TOKEN_RE = /^[A-Za-z0-9_*.\-]+/; // RFC 9309 product-token 字符集：字母/数字/_/-/./*
const CRAWL_DELAY_RE = /^\d+(?:\.\d+)?$/;      // crawl-delay 合法形态：非负整数/小数（秒）；空/负/乱码 → null

// UA token 提取：取首个空白分隔 token，再截到 product-token 字符——「Googlebot/2.1 (+http://…)」
// 这类带版本/备注的写法收敛为裸 token「Googlebot」。解析端（user-agent 行）与评估端（evaluate 的
// agent 实参）共用，保证两侧口径一致。
function firstAgentToken(s) {
  const first = String(s ?? '').trim().split(/\s+/)[0] || '';
  return (first.match(PRODUCT_TOKEN_RE) || [''])[0];
}

// 通配模式匹配：返回模式匹配到的 path 最深前缀长度（最长匹配规则的「长度」输入）；不匹配返回 -1。
// 语义：'*' 匹配任意序列（含空）；'$' 结尾锚要求整条 path 被恰好消耗；无 '$' 时匹配 path 前缀即可。
// 实现按 '*' 切段逐段回溯并取「最深可达前缀」——与最长匹配语义一致；budget 封顶防畸形模式
//（大量 '*'）指数回溯。刻意不用正则实现：模式来自远端文本，逐段字面匹配无转义/ReDoS 面积。
function patternMatchLen(pattern, path) {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const segs = body.split('*'); // 按 '*' 切段；段与段之间可夹任意序列
  let budget = 10000;           // 回溯步数上限：超限按不匹配收口（保守放行，由上层最长匹配语义兜底）
  // tail(i, pos)：从 path 的 pos 起匹配 segs[i..]，返回最深终点；i>0 时段前有 '*'，起点可右移
  const tail = (i, pos) => {
    if (--budget < 0) return -1;
    const seg = segs[i];
    if (i === segs.length - 1) { // 末段
      if (i === 0) return path.startsWith(seg, pos) ? pos + seg.length : -1; // 无 '*'：必须前缀接续
      for (let p = path.length; p >= pos; p--) { // 有 '*' 前导：从最深位置反向找（最长匹配）
        if (path.startsWith(seg, p)) return p + seg.length;
      }
      return -1;
    }
    for (let p = pos; p <= path.length; p++) { // 非末段：取最早出现位置——给后段留最大搜索空间，
      if (i === 0 && p > pos) break;           // 首段必须精确接续 pos（前面没有 '*'），其余只试首个
      if (!path.startsWith(seg, p)) continue;
      const r = tail(i + 1, p + seg.length);
      if (r !== -1) return r;
    }
    return -1;
  };
  const end = tail(0, 0);
  if (end < 0) return -1;
  return anchored && end !== path.length ? -1 : end; // '$' 锚：必须恰好消耗整条 path
}

// 解析 robots.txt 文本（RFC 9309）。text 为 null/undefined/非字符串/空时返回空解析；
// 畸形行一律跳过；解析绝不抛异常（兜底 try/catch 保险）。
export function parseRobots(text) {
  const out = { groups: [], sitemaps: [] };
  if (typeof text !== 'string' || text.length === 0) return out;
  try {
    // 统一换行（CRLF/LF/CR 混用）+ 剥 UTF-8 BOM，再逐行处理
    const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    let current = null; // 当前组：UA 行开启/并入，规则行填充
    for (let raw of lines) {
      if (raw.length > MAX_LINE_CHARS) raw = raw.slice(0, MAX_LINE_CHARS); // 超长行先截断（再剥注释）
      const hash = raw.indexOf('#');
      if (hash !== -1) raw = raw.slice(0, hash); // '#' 起为注释；路径内的 '#' 按规范应写作 %23，不受影响
      const line = raw.trim();
      if (!line) continue;
      const colon = line.indexOf(':');
      if (colon === -1) continue; // 无冒号：畸形行跳过
      const field = line.slice(0, colon).trim().toLowerCase(); // 指令大小写混用归一
      const value = line.slice(colon + 1).trim();              // 路径值保留原始大小写（匹配大小写敏感）
      if (field === 'user-agent') {
        const token = firstAgentToken(value); // 多 token 取第一个；版本/备注截断
        if (!token) continue;                 // 空 UA 值：畸形行跳过
        // 还没有任何规则的组可继续并入 UA（连续 UA 行同组，RFC 9309 §2.1）；
        // 已有规则后再见 UA 行 → 开新组
        const mergeable = current && current.allow.length === 0
          && current.disallow.length === 0 && current.crawlDelay === null;
        if (!mergeable) {
          current = { agents: [], allow: [], disallow: [], crawlDelay: null };
          out.groups.push(current);
        }
        if (!current.agents.some(a => a.toLowerCase() === token.toLowerCase())) current.agents.push(token);
      } else if (field === 'allow' || field === 'disallow') {
        if (!current) continue; // 规则先于任何 UA 行：丢弃（不抛、不计组）
        if (value === '') {
          // 空 Disallow = 匹配一切但放行（保留空串规则，evaluate 给放行语义）；空 Allow 无语义：忽略
          if (field === 'disallow') current.disallow.push('');
          continue;
        }
        (field === 'allow' ? current.allow : current.disallow).push(value);
      } else if (field === 'crawl-delay') {
        if (!current) continue;
        if (CRAWL_DELAY_RE.test(value)) current.crawlDelay = Number(value); // 非法值视为畸形行，保留原值
      } else if (field === 'sitemap') {
        // 全局指令：与组无关，文件任意位置（含组外）收集，去重保序
        if (value && !out.sitemaps.includes(value)) out.sitemaps.push(value);
      }
      // 未知指令：静默忽略（RFC 9309 §4：解析器必须忽略不认识的行）
    }
  } catch { return { groups: [], sitemaps: [] }; } // 兜底保证：解析绝不抛异常
  return out;
}

// 评估 URL 是否放行。parsed 为 parseRobots 的产物；agent 可省略（默认 '*'，空/空白同 '*'）。
// 返回 { allowed, rule, groupMatched }：rule 为命中的模式原文（无命中 null）；groupMatched 仅反映
// 组选择是否命中（精确或 '*' 回退），与规则是否命中无关。
// 任何畸形输入（parsed 形态不对、URL 非法）都不抛异常：评估不出结果一律放行（fail-open，由调用方记账）。
export function evaluate(parsed, url, agent = '*') {
  try {
    const groups = parsed && Array.isArray(parsed.groups) ? parsed.groups : [];
    // 请求侧 agent 规范化：与解析端同口径（多 token 取第一 + product-token 截断），空/缺省一律按 '*'
    const req = firstAgentToken(agent).toLowerCase() || '*';
    // —— 组选择：精确 token 匹配（大小写不敏感）；多组命中取最具体（token 最长，等长回落文档序先者）；
    //    无命中回退 '*' 组（多个 '*' 组取先出现）；连 '*' 组都没有 → 无可用组
    let best = null, bestLen = -1, exactHit = false, star = null;
    for (const g of groups) {
      if (!g || !Array.isArray(g.agents)) continue;
      for (const a of g.agents) {
        const t = String(a ?? '').trim().toLowerCase();
        if (!t) continue;
        if (t === '*') { if (!star) star = g; continue; }
        if (t === req) {
          exactHit = true;
          if (t.length > bestLen) { best = g; bestLen = t.length; } // 精确匹配下等长，最具体即文档序先者
          break;
        }
      }
    }
    const group = exactHit ? best : star;
    if (!group) return { allowed: true, rule: null, groupMatched: false, crawlDelay: null };
    // —— 规则匹配：路径取 pathname+search（hash 不参与）；URL 非法 → 无法评估，放行（组仍算命中）
    let path;
    try {
      const u = new URL(String(url));
      path = u.pathname + u.search;
    } catch { return { allowed: true, rule: null, groupMatched: true, crawlDelay: group.crawlDelay ?? null }; }
    const allows = Array.isArray(group.allow) ? group.allow : [];
    const disallows = Array.isArray(group.disallow) ? group.disallow : [];
    // 单条路径的最长匹配评估（borrow:R2-2 重构为内联函数，供尾斜杠变体复用）
    const evalPath = (p) => {
      let winLen = -1, winAllowed = true, winRule = null;
      const consider = (pat, isAllow) => {
        const len = patternMatchLen(pat, p);
        if (len < 0) return;
        const ok = isAllow || pat === ''; // 空 Disallow：匹配一切（长度 0）但放行
        // 最长匹配优先；等长 Allow 优先（Google 姿态）：先处理 Allow，Disallow 等长不可覆盖
        if (len > winLen || (len === winLen && ok && !winAllowed)) {
          winLen = len; winAllowed = ok; winRule = pat;
        }
      };
      for (const pat of allows) consider(String(pat ?? ''), true);
      for (const pat of disallows) consider(String(pat ?? ''), false);
      return { allowed: winRule === null ? true : winAllowed, rule: winRule };
    };
    let res = evalPath(path);
    // 尾斜杠意图补判（borrow:R2-2，窄口径）：字面放行 + 无显式 Allow 命中 + 变体被「目录型
    // 非锚定 Disallow」禁用，三者同时成立才改判禁。见文件头语义要点。
    if (res.allowed) {
      const explicitAllow = allows.some((p) => {
        const pat = String(p ?? '');
        return pat !== '' && patternMatchLen(pat, path) >= 0;
      });
      if (!explicitAllow) {
        try {
          const u2 = new URL(String(url));
          if (u2.pathname !== '/' && !u2.pathname.endsWith('/')) {
            const alt = evalPath(u2.pathname + '/' + u2.search);
            if (!alt.allowed && alt.rule && !alt.rule.endsWith('$')
              && path.startsWith(String(alt.rule).replace(/\/$/, ''))) {
              res = { allowed: false, rule: alt.rule };
            }
          }
        } catch { /* 变体构造失败：维持字面评估结论 */ }
      }
    }
    return { allowed: res.allowed, rule: res.rule, groupMatched: true, crawlDelay: group.crawlDelay ?? null };
  } catch { return { allowed: true, rule: null, groupMatched: false, crawlDelay: null }; } // 兜底保证：评估绝不抛异常
}
