// sitemap.xml 纯解析层（只做「文本 → 结构」，不做网络请求；响应体大小截断由调用方负责——
//   建议先经 httpInfra.readCapped 读出文本再传入，本模块不重复做字节上限）。
// 契约（勿改）：
//   parseSitemapXml(text, opts?) → { urls, children, isIndex, truncated }
//     urls      [{ loc, lastmod }] —— <urlset> 的 <url><loc>；lastmod 缺省 null；
//                                  数量上限 maxUrls（默认 500），超出只置 truncated=true 不再收录
//     children  [string]           —— <sitemapindex> 的 <sitemap><loc>（本模块不递归抓取，children 不设上限）
//     isIndex   boolean            —— 文本中出现 <sitemapindex> 即 true
//     truncated boolean            —— 仅表达 maxUrls 上限截断；输入物理截断以「空结构」表达（一词一义，
//                                    避免与调用方自行做的响应体大小截断语义混淆）
//   opts 可选 { maxUrls = 500, base = '' }：base 仅在 loc 为相对地址时生效，解析为绝对 URL
//   （已含 scheme 的 loc 原样保留；base 缺省/非法或解析失败一律原样保留，绝不抛错）。
// 容错（一律不抛异常，HTML 错误页/非 XML/垃圾/截断文本 → 空结构）：
//   命名空间前缀（<ns:url>）/ 标签大小写 / CDATA / 属性顺序 / BOM / XML 声明 / DOCTYPE / 注释 / 首尾空白；
//   条目必须在 <url>|<sitemap> 正常闭合且 <loc> 正常闭合时才收录——错配嵌套的残缺条目直接作废；
//   物理截断（标记/CDATA/注释/PI 未闭合、根容器未闭合）→ 整份作废返回空结构。
// 实现纪律：手写单趟扫描器（indexOf 定界 + 逐字符找标签边界，引号感知），全程线性复杂度；
//   正则仅一处且为锚定单字符类（scheme 前缀判定），无嵌套量词——对恶意/超长输入不存在灾难性回溯。

// XML 五种预定义命名实体（大小写敏感，与 XML 规范一致）
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

// XML 空白（space/tab/LF/CR）——热路径逐字符判定，避免正则
function isXmlSpace(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

// 实体解码：命名实体 + 十进制/十六进制字符引用。单趟扫描（indexOf + 切片），线性无回溯；
// 非法/未知/无分号实体原样保留 '&'，绝不抛错。CDATA 文本不走此函数（字面直取）。
function decodeXmlEntities(s) {
  if (!s.includes('&')) return s; // 快速路径：无实体零拷贝
  let out = '';
  let i = 0;
  for (;;) {
    const amp = s.indexOf('&', i);
    if (amp < 0) { out += s.slice(i); return out; }
    out += s.slice(i, amp);
    const semi = s.indexOf(';', amp + 1);
    // 实体体最长 &apos;(6)+&#=10 位数字留余量；超长或残缺者按普通文本处理
    const body = (semi >= 0 && semi - amp <= 12) ? s.slice(amp + 1, semi) : '';
    let ch = '';
    if (body.charCodeAt(0) === 0x23) { // '#'
      const code = (body[1] === 'x' || body[1] === 'X')
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
        try { ch = String.fromCodePoint(code); } catch { ch = ''; }
      }
    } else if (body) {
      ch = NAMED_ENTITIES[body] || '';
    }
    if (ch) { out += ch; i = semi + 1; }
    else { out += '&'; i = amp + 1; } // 非法实体：'&' 原样保留，从下一字符继续扫
  }
}

// 取局部标签名：剥前导空白与命名空间前缀（<ns:url> → url）、统一小写；
// 属性串整体忽略（ 属性顺序天然无关）。非标签首的残片返回 ''，由调用方忽略。
function localName(raw) {
  const n = raw.length;
  let i = 0;
  while (i < n && isXmlSpace(raw.charCodeAt(i))) i++;
  let j = i;
  while (j < n) {
    const c = raw.charCodeAt(j);
    if (isXmlSpace(c) || c === 0x2f) break; // '/'：自闭合或属性边界
    j++;
  }
  if (j === i) return '';
  let name = raw.slice(i, j).toLowerCase();
  const colon = name.lastIndexOf(':');
  return colon >= 0 ? name.slice(colon + 1) : name;
}

// 自 '<' 起找标签结束 '>'（引号感知：属性值可合法包含 '>'）；未找到 → -1（输入被物理截断）
function findTagEnd(s, from) {
  let quote = 0;
  for (let j = from + 1; j < s.length; j++) {
    const c = s.charCodeAt(j);
    if (quote) {
      if (c === quote) quote = 0;
    } else if (c === 0x22 || c === 0x27) { // " '
      quote = c;
    } else if (c === 0x3e) { // '>'
      return j;
    }
  }
  return -1;
}

export function parseSitemapXml(text, opts = {}) {
  // 恒等空结构：垃圾/截断/异常输入的统一出口（契约第 3 条）
  const empty = () => ({ urls: [], children: [], isIndex: false, truncated: false });
  try {
    const { maxUrls = 500, base = '' } = opts || {};
    const max = Number.isFinite(maxUrls) ? Math.max(0, Math.floor(maxUrls)) : 500; // 非法值回落默认
    const baseUrl = base == null ? '' : String(base);

    let s = text == null ? '' : String(text);
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1); // utf-8 BOM
    s = s.trim(); // 首尾空白
    if (!s) return empty();

    let mode = null;        // 首个容器标签定模式：'index' | 'urls'（先到先得，其后容器不改写）
    let modeSet = false;
    let isIndex = false;    // 出现 <sitemapindex> 即真（与容器出现顺序无关）
    let rootDepth = 0;      // 容器开/闭配平：开 +1 闭 -1，结束时非 0 → 截断或错配，整份作废
    let cur = null;         // 当前条目 { kind: 'sitemap' | 'url', loc, lastmod }
    let target = null;      // 正在收集文本的字段：'loc' | 'lastmod' | null
    let buf = '';
    const seenUrl = new Set();
    const seenChild = new Set();
    const urls = [];
    const children = [];
    let truncated = false;

    // loc 收口：相对地址经 base 解析为绝对 URL；已含 scheme（绝对）/base 缺省 → 原样保留；
    // 解析失败（非法 base/非法 loc）同样原样保留，绝不抛错。
    const resolveLoc = (raw) => {
      if (!raw || !baseUrl || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return raw;
      try { return new URL(raw, baseUrl).href; } catch { return raw; }
    };

    const pushUrl = (loc, lastmod) => {
      if (seenUrl.has(loc)) return; // 去重保序：重复 loc 不消耗上限容量
      seenUrl.add(loc);
      if (urls.length >= max) { truncated = true; return; } // 超上限：只置标志不再收录
      urls.push({ loc, lastmod });
    };
    const pushChild = (loc) => {
      if (seenChild.has(loc)) return;
      seenChild.add(loc);
      children.push(loc);
    };

    const onOpen = (raw) => {
      const local = localName(raw);
      if (local === 'sitemapindex' || local === 'urlset') {
        if (!modeSet) { mode = local === 'sitemapindex' ? 'index' : 'urls'; modeSet = true; }
        rootDepth++;
        if (local === 'sitemapindex') isIndex = true;
      } else if (local === 'sitemap') {
        if (mode === 'index') cur = { kind: 'sitemap', loc: '' };
      } else if (local === 'url') {
        if (mode === 'urls') cur = { kind: 'url', loc: '', lastmod: null };
      } else if (local === 'loc') {
        if (cur) { target = 'loc'; buf = ''; }
      } else if (local === 'lastmod') {
        if (cur && cur.kind === 'url') { target = 'lastmod'; buf = ''; } // children 只收 loc，不收 lastmod
      }
      // 其余标签一律忽略；未知元素不影响正在收集的字段（注释/CDATA 由扫描器直接处理）
    };

    const onClose = (raw) => {
      const local = localName(raw);
      if (local === 'urlset' || local === 'sitemapindex') {
        rootDepth--; // 容器闭合：配平计数（多于开的杂散闭合同样算错配）
      } else if (local === 'loc') {
        if (target === 'loc' && cur) { cur.loc = buf.trim(); target = null; buf = ''; }
      } else if (local === 'lastmod') {
        if (target === 'lastmod' && cur) { cur.lastmod = buf.trim() || null; target = null; buf = ''; }
      } else if (local === 'url') {
        if (cur && cur.kind === 'url') {
          const loc = resolveLoc(cur.loc);
          if (loc) pushUrl(loc, cur.lastmod); // 无 loc 的残缺条目直接丢弃
          cur = null; target = null; buf = ''; // loc/lastmod 未正常闭合 → 一并作废（严格收口）
        }
      } else if (local === 'sitemap') {
        if (cur && cur.kind === 'sitemap') {
          const loc = resolveLoc(cur.loc);
          if (loc) pushChild(loc);
          cur = null; target = null; buf = '';
        }
      }
    };

    const feedText = (chunk, isCdata) => {
      if (!target) return; // 只在收集字段时处理文本（其余文本零开销）
      buf += isCdata ? chunk : decodeXmlEntities(chunk); // CDATA 字面直取；普通文本解实体
    };

    let i = 0;
    let broken = false; // 物理截断标志：任一构造未闭合即整份作废
    const len = s.length;
    while (i < len) {
      const lt = s.indexOf('<', i);
      if (lt < 0) { feedText(s.slice(i), false); break; } // 余下纯文本
      if (lt > i) feedText(s.slice(i, lt), false);
      i = lt;
      if (s.startsWith('<!--', i)) { // 注释
        const end = s.indexOf('-->', i + 4);
        if (end < 0) { broken = true; break; }
        i = end + 3;
      } else if (s.startsWith('<![CDATA[', i)) { // CDATA
        const end = s.indexOf(']]>', i + 9);
        if (end < 0) { broken = true; break; }
        feedText(s.slice(i + 9, end), true);
        i = end + 3;
      } else if (s.startsWith('<?', i)) { // XML 声明 / 处理指令
        const end = s.indexOf('?>', i + 2);
        if (end < 0) { broken = true; break; }
        i = end + 2;
      } else if (s.startsWith('<!', i)) { // DOCTYPE 等声明
        const end = s.indexOf('>', i + 2);
        if (end < 0) { broken = true; break; }
        i = end + 1;
      } else {
        const end = findTagEnd(s, i);
        if (end < 0) { broken = true; break; } // 标签未闭合：物理截断
        const isClose = s.charCodeAt(i + 1) === 0x2f; // '/'
        if (isClose) {
          onClose(s.slice(i + 2, end));
        } else {
          // 开标签：剥尾随空白并识别自闭合 '/'（<loc/>、自闭合根 <urlset/>）
          let t = end;
          while (t > i + 1 && isXmlSpace(s.charCodeAt(t - 1))) t--;
          let selfClose = false;
          if (t > i + 1 && s.charCodeAt(t - 1) === 0x2f) { selfClose = true; t--; }
          const raw = s.slice(i + 1, t);
          onOpen(raw);
          if (selfClose) onClose(raw); // 自闭合视同「开 + 立即闭」
        }
        i = end + 1;
      }
    }

    // 物理截断（标记/CDATA/注释/PI 未闭合）或根容器开闭不配平 → 一律空结构（契约第 3 条）
    if (broken || rootDepth !== 0) return empty();
    return { urls, children, isIndex, truncated };
  } catch {
    // 任何未预期异常都不得外抛（契约第 3 条：一律返回空结构）
    return empty();
  }
}
