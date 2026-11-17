// 页面元数据抽取（borrow:A4，A-18）：纯函数，cheerio DOM → { author, date, categories, tags }。
// 容错纪律（与 sitemap.mjs 同源）：JSON-LD try/catch 全容错（坏 JSON/非对象/数组包装逐层吞掉），
// 任何分支不抛错——元数据是 additive 增强，抽取失败绝不影响正文转换主链路。
// 消费方：siteCrawl.convert（写章节 front-matter 的 author/date/categories/tags 四键；B2 发布透传链自动带出）。
import * as cheerio from 'cheerio';

// meta 选择器词表（文章页常见形态；citation_ 系为学术出版惯例）
const AUTHOR_META = ['meta[name="author"]', 'meta[name="citation_author"]', 'meta[name="dc.creator"]', 'meta[property="og:article:author"]', 'meta[property="article:author"]'];
const DATE_META = ['meta[property="article:published_time"]', 'meta[name="citation_publication_date"]', 'meta[name="date"]', 'meta[itemprop="datePublished"]'];
const SECTION_META = ['meta[property="article:section"]'];
const KEYWORDS_META = ['meta[name="keywords"]', 'meta[property="article:tag"]', 'meta[name="citation_keywords"]'];

const firstAttr = ($, sels, attr = 'content') => {
  for (const sel of sels) {
    try {
      const v = $(sel).first().attr(attr);
      if (v && String(v).trim()) return String(v).trim();
    } catch { /* 非法选择器：跳过 */ }
  }
  return '';
};

// 字符串列表清洗：数组取字符串项；标量拆分；去重去空、限长（front-matter 可读性）
function toList(v, { max = 20, itemMax = 80 } = {}) {
  const raw = Array.isArray(v) ? v : (v == null ? [] : [v]);
  const out = [];
  for (const it of raw) {
    for (const piece of String(it ?? '').split(/[,;，；|]/)) {
      const s = piece.trim().slice(0, itemMax);
      if (s && !out.includes(s)) out.push(s);
      if (out.length >= max) return out;
    }
  }
  return out;
}

// JSON-LD 抽取（script[type=application/ld+json]，可能多块/数组包装/@graph 链）
function fromJsonLd($) {
  const out = { author: '', date: '', categories: [], tags: [] };
  const nodes = [];
  $('script[type="application/ld+json"]').each((_, s) => {
    try {
      const parsed = JSON.parse($(s).contents().text() || '');
      const push = (n) => { if (n && typeof n === 'object') nodes.push(n); };
      if (Array.isArray(parsed)) parsed.forEach(push);
      else push(parsed);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed['@graph'])) parsed['@graph'].forEach(push);
    } catch { /* 坏 JSON：该块放弃（其余块照常） */ }
  });
  const authorName = (a) => {
    if (!a) return '';
    if (typeof a === 'string') return a.trim();
    if (Array.isArray(a)) return a.map(authorName).filter(Boolean)[0] || '';
    return String(a.name ?? '').trim();
  };
  for (const n of nodes) {
    const type = String(Array.isArray(n['@type']) ? n['@type'][0] : n['@type'] || '').toLowerCase();
    const isArticle = /article|blogposting|newsarticle|webpage/.test(type) || n.headline || n.datePublished;
    if (!isArticle) continue;
    if (!out.author) out.author = authorName(n.author) || authorName(n.creator) || '';
    if (!out.author && n.publisher && typeof n.publisher === 'object' && n.publisher?.name) out.author = String(n.publisher.name).trim();
    if (!out.date && n.datePublished) out.date = String(n.datePublished).trim();
    if (!out.categories.length) out.categories = toList(n.articleSection);
    if (!out.tags.length) out.tags = toList(n.keywords);
    if (out.author && out.date && (out.categories.length || out.tags.length)) break;
  }
  return out;
}

/**
 * 抽取页面元数据。@param {*} $ cheerio 实例（已 load 页面 HTML） @param {string} url 页面 URL（当前未参与判定，保留签名位）
 * @returns {{ author: string, date: string, categories: string[], tags: string[] }} 全字段容错，失败为空值
 */
export function extractPageMeta($, url) {
  void url;
  const out = { author: '', date: '', categories: [], tags: [] };
  try {
    if (!$) return out;
    out.author = firstAttr($, AUTHOR_META);
    out.date = firstAttr($, DATE_META) || $('time[datetime]').first().attr('datetime') || '';
    const sections = toList(firstAttr($, SECTION_META));
    const keywords = toList(firstAttr($, KEYWORDS_META));
    // 正文 h1 / byline 兜底（meta 缺席时）
    if (!out.author) {
      const byline = $('.byline, .author, [rel="author"], [itemprop="author"]').first().text().trim();
      out.author = byline.replace(/^by\s+/i, '').split(/[,\n|]/)[0].trim().slice(0, 80);
    }
    if (!out.date) {
      const t = $('time').first().attr('datetime') || '';
      if (t) out.date = t.trim();
    }
    const ld = fromJsonLd($);
    out.author = out.author || ld.author;
    out.date = out.date || ld.date;
    out.categories = sections.length ? sections : ld.categories;
    out.tags = keywords.length ? keywords : ld.tags;
    // date 归一：仅保留 ISO 形态可解析值（front-matter 可读性；不可解析原样保留，由消费方容忍）
    if (out.date) out.date = String(out.date).trim().slice(0, 40);
    if (out.author) out.author = String(out.author).trim().slice(0, 120);
  } catch { /* 任何异常返回已收集部分（元数据为 additive，绝不掀翻转换） */ }
  return out;
}
