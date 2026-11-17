// 目录学（方法论 1.4 / 沉淀规则 1-3）：扁平链接表 → 层级树
// 三条互不相关的层级线索并行计算，自动选策略，min 归零归一化。
//   liDepth   : 祖先后代 <li> 数（嵌套 <ul> 树）
//   combDepth : 祖先含 nav/section/[class*=toc]/aside/.menu/.sidebar 容器数（结构嵌套）
//   numDepth  : 标题编号 "1" / "1.2.3" 点号数（MySQL 扁平表救星）
// 自动选策略：编号层级种类数 > 1 → 用编号法；否则结构嵌套法；结构法降级 li→comb。
import * as cheerio from 'cheerio';
import { log } from '../core/log.mjs';
import { stripUrlCredentials } from './httpInfra.mjs';

const TOC_CANDIDATES = [
  'nav.toc', '.toc', '#toc', '#docs-toc', '.docs-toc',
  '.sidebar', '.menu', '.nav-left', 'nav[role=navigation]', 'nav', 'body',
];

// 标题编号：取开头的 1 / 1.2 / 1.2.3
const NUM_RE = /^(\d+(?:\.\d+)*)[\.\s\)、]?\s*/;
function numDepth(text) {
  const m = text.match(NUM_RE);
  return m ? m[1].split('.').filter(Boolean).length : 0;
}

// 结构嵌套容器选择器（不计 ul/ol/li 本身）
const COMB_SEL = 'nav, section, [class*=toc], aside, .menu, .sidebar, .nav';

export function pickTocContainer($) {
  let best = 'body', bestCount = 0;
  for (const sel of TOC_CANDIDATES) {
    const el = $(sel);
    if (el.length) {
      const n = el.find('a').length;
      // 偏好 a 多且非 body 的容器
      if (n > bestCount && sel !== 'body') { best = sel; bestCount = n; }
      else if (n > bestCount) { bestCount = n; }
    }
  }
  return best;
}

// 多入口支持（DM8 案例）：已无消费方，extractTocMulti 死导出随 F-43 删除（历史实现见 git/backup）。

// 单入口目录抽取（核心三线索逻辑）
export function extractToc({ html, url, rules = {} }) {
  const $ = cheerio.load(html);
  // 相对链接解析基准：优先文档内 <base href>（站点把静态资源/文档挂在 CDN 或子路径时必需），
  // 解析失败（非法绝对地址/协议不符）时静默回落页面 url；无 <base> 时即为 url。
  // 原来固定 const baseUrl = url，带 <base href="/docs/"> 的站点整棵目录树会指向错误的 origin 路径。
  let baseUrl = url;
  try {
    const href = $('base[href]').first().attr('href');
    if (href) {
      const abs = new URL(href, url);
      if (/^https?:/i.test(abs.href)) baseUrl = abs.href;
    }
  } catch { /* base 非法：按页面 url 解析（保持旧行为） */ }
  // P2 修复（2026-10-15 收口三轮）：rules.tocContainer 可来自 LLM 生成的自愈规则，非法 CSS 选择器
  // 会让 $(sel) 抛错；extractToc 无 try/catch，异常直接掀翻 siteCrawl 的 plan 阶段 → 整目标失败。
  // 正确行为是回落到启发式容器（pickTocContainer）继续抽——strip 那条路早有 try/catch
  // （converter.mjs），容器这条路漏了。
  let containerSel = rules.tocContainer || pickTocContainer($);
  if (rules.tocContainer) {
    try {
      $(containerSel);
    } catch (e) {
      log.dim(`rules.tocContainer 非法选择器（${String(rules.tocContainer).slice(0, 60)}），回落启发式容器：${e.message}`);
      containerSel = pickTocContainer($);
    }
  }

  const raw = [];
  $(containerSel).find('a').each((i, a) => {
    const $a = $(a);
    const href = $a.attr('href') || '';
    const text = $a.text().trim();
    if (!text || !href || href.startsWith('#') || href.startsWith('javascript:') || href.startsWith('mailto:')) return;
    let abs;
    try { abs = new URL(href, baseUrl).href; } catch { return; }
    if (!/^https?:/i.test(abs)) return;
    // 剥 URL 凭据：远端页面可能给出 https://user:pass@host/x，账本/00_栏目目录.md/日志都不该留下凭据
    // （fetch 侧的剥离在 httpInfra.timedFetch，此处是产物侧的同口径治理）
    abs = stripUrlCredentials(abs);
    raw.push({
      text, url: abs,
      liDepth: $a.parents('li').length,
      combDepth: $a.parents(COMB_SEL).length,
      numDepth: numDepth(text),
      rawIdx: i, // F-20：记录其在 find('a') 全量索引中的原始位置，classDepthMap 按此回填（过滤/去重后索引不再一一对应）
    });
  });

  // 去重（同 url 取首次出现）
  const seen = new Set(); const items = [];
  for (const it of raw) { if (!seen.has(it.url)) { seen.add(it.url); items.push(it); } }

  // 自动选策略（方法论沉淀 2）
  const numKinds = new Set(items.filter(i => i.numDepth > 0).map(i => i.numDepth)).size;
  const liKinds = new Set(items.filter(i => i.liDepth > 0).map(i => i.liDepth)).size;
  let depthKey;
  if (numKinds > 1) depthKey = 'numDepth';
  else if (liKinds > 1) depthKey = 'liDepth';
  else depthKey = 'combDepth';

  // classDepthMap 可选（PG 式站点：LLM/规则提供）
  // A-09 类型守卫：仅真值判断不够——LLM 自愈可产出字符串/数组形态，进入分支后 `c in classDepthMap`
  // 对字符串/数组做 in 检查不抛错但语义错乱（数组下标 in 恒 false，字符串 'length' in 恒 false →
  // depth 恒 0），而对象包装器形态则会让 116 行 TypeError 穿出 extractToc 使 siteCrawl.plan 整体失败。
  // 非普通对象一律回落 depthKey 策略并 log.dim，与 61-68 行 tocContainer 容错对称。
  const classDepthRaw = rules.classDepthMap;
  const classDepthMap = (classDepthRaw && typeof classDepthRaw === 'object' && !Array.isArray(classDepthRaw))
    ? classDepthRaw
    : null;
  if (classDepthRaw && !classDepthMap) {
    log.dim(`rules.classDepthMap 非法（${Array.isArray(classDepthRaw) ? 'array' : typeof classDepthRaw} 形态），回落 ${depthKey} 深度策略`);
  }
  if (classDepthMap) {
    // F-20：按收集时记录的原始索引回填 depth——原实现直接用回溯循环的全量索引 i 对位 items[i]，
    // 容器内一旦存在被过滤的锚（# 锚点/javascript:/无文本，真实页面几乎必有）即整体错位
    const byRawIdx = new Map(items.map(it => [it.rawIdx, it]));
    $(containerSel).find('a').each((i, a) => {
      const cls = ($(a).parents().toArray().map(e => {
        const at = $(e).attr('class') || '';
        return at.split(/\s+/);
      }).flat());
      // 找第一个匹配 classDepthMap 的 class，取其 depth
      let d = 0;
      for (const c of cls) { if (c in classDepthMap) { d = classDepthMap[c]; break; } }
      const it = byRawIdx.get(i);
      if (it) it.depth = d;
    });
  } else {
    items.forEach(it => {
      it.depth = depthKey === 'numDepth' ? it.numDepth
        : depthKey === 'liDepth' ? it.liDepth : it.combDepth;
    });
  }

  // 归一化：min 归零（方法论沉淀 3）
  const positive = items.map(i => i.depth).filter(d => d > 0);
  const minD = positive.length ? Math.min(...positive) : 0;
  items.forEach(it => { if (it.depth > 0) it.depth -= minD; });

  // 构建栏目→章节树：depth==0 为栏目，depth>=1 为其下属章节
  const sections = [];
  let cur = null;
  for (const it of items) {
    if (it.depth === 0) {
      cur = { name: it.text, url: it.url, chapters: [] };
      sections.push(cur);
    } else {
      if (!cur) { cur = { name: '未分类', url: '', chapters: [] }; sections.push(cur); }
      cur.chapters.push({ name: it.text, url: it.url, depth: it.depth });
    }
  }
  return { sections, strategy: classDepthMap ? 'class' : depthKey, containerSel, rawCount: items.length };
}
