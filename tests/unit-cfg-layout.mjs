// 参数中心单列排版（layout 单元）单元测试——纯静态文件断言，无 HTTP 依赖
// 运行：node tests/unit-cfg-layout.mjs；断言失败即非零退出。
// 为什么不起 mock server：本单元改的是 public/admin.html 的 CSS 选择器，不产生任何网络行为，
// 断言对象就是文件文本本身；沿用 tests/unit-wp-assistant.mjs 的 ok()/eq() + 末尾 process.exit 风格。
// 覆盖：
//   正常——.cfg-grid 单列基线、#cfgGrid .row 作用域单列、min-width:0 溢出防线仍在、
//           680px 断点里全局 .row 单列仍在、参数中心 6 张卡默认收起；
//   边界——全局 .row 仍是 display:grid+1fr 1fr+gap:14px（未被动，V3 基线）、gap:14px 基线/align-items:start 保留、
//           窄屏作用域规则数量、其它面板的 .row 数量不受影响；
//   异常——文件缺失/不可读时给出中文友好提示而非裸堆栈。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok - ${msg}`); }
  else { failed++; console.error(`  FAIL - ${msg}`); }
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(a === e, `${msg}${a === e ? '' : `（期望 ${e}，实际 ${a}）`}`);
}

const ADMIN_HTML = path.join(
  path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'admin.html'
);

// 读取 admin.html：失败时转成中文友好提示（不把 Node 原始 errno/堆栈抛给调用方）
function readAdminHtml(p = ADMIN_HTML) {
  try {
    const text = readFileSync(p, 'utf8');
    if (!text.trim()) throw new Error('EMPTY');
    return text;
  } catch (e) {
    const code = e && e.code;
    const reason = code === 'ENOENT' ? '文件不存在'
      : code === 'EACCES' ? '没有读取权限'
      : code === 'EISDIR' ? '路径是目录而不是文件'
      : code === 'EMPTY' ? '文件内容为空'
      : '读取失败';
    throw new Error(`无法读取管理后台页面 ${p}：${reason}。请确认文件存在且为 UTF-8 编码。`);
  }
}

const html = readAdminHtml();
const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
ok(!!styleMatch, 'admin.html 含 <style> 样式块');
const css = styleMatch ? styleMatch[1] : '';

// 取 <style> 内某个 @media 块体（按 max-width 值定位），找不到返回 null
function mediaBlock(maxWidth) {
  const re = new RegExp(`@media\\s*\\(max-width:${maxWidth}px\\)\\s*\\{([\\s\\S]*?)\\n\\s*\\}`);
  const m = css.match(re);
  return m ? m[1] : null;
}

// 取 #cfgGrid 容器在 HTML 中的内容（从 <div class="cfg-grid" id="cfgGrid"> 到下一个 .panel 之前）
const cfgStart = html.indexOf('id="cfgGrid"');
const cfgPanelStart = html.indexOf('<div class="panel" id="tab-crawl">');
ok(cfgStart > -1 && cfgPanelStart > cfgStart, '定位到 #cfgGrid 容器与后续面板边界');
const cfgHtml = cfgStart > -1 && cfgPanelStart > cfgStart ? html.slice(cfgStart, cfgPanelStart) : '';

// ============ 1. 正常：.cfg-grid 单列基线 ============
console.log('\n== .cfg-grid 单列基线 ==');
{
  const m = css.match(/\.cfg-grid\{([^}]*)\}/);
  ok(!!m, '.cfg-grid 规则存在');
  if (m) {
    const body = m[1];
    eq(body.includes('grid-template-columns:1fr'), true, '.cfg-grid 为单列 grid-template-columns:1fr');
    eq(body.includes('grid-template-columns:repeat(2,minmax(0,1fr))'), false, '不再使用两列 repeat(2,minmax(0,1fr))');
    eq(body.includes('display:grid'), true, '.cfg-grid 仍是 display:grid（未改成 block，否则丢 gap）');
    // 2026-11-17：admin.html「青屿·苇白」视觉 V3 改版把 .cfg-grid 的 gap 由 16px 调整为 14px，
    // 14px 是当前排版基线（本断言是显式冻结基线，不是「保留旧值」）
    eq(body.includes('gap:14px'), true, 'gap:14px 为当前基线');
    eq(body.includes('align-items:start'), true, 'align-items:start 保留');
  }
}

// ============ 2. 正常：#cfgGrid .row 作用域两列 ============
console.log('\n== #cfgGrid .row 作用域两列 ==');
{
  const m = css.match(/#cfgGrid\s+\.row\{([^}]*)\}/);
  ok(!!m, '存在 #cfgGrid .row 作用域规则');
  if (m) {
    // 2026-11-17「青屿·苇白」V3：配置中枢表单恢复两列节奏（窄屏 900px 断点降单列）
    eq(m[1], 'grid-template-columns:1fr 1fr', '#cfgGrid .row 只覆盖 grid-template-columns（V3 两列基线），未动 display/gap');
    eq(m[1].includes('display:block'), false, '没有改成 display:block（会丢掉 gap:14px 纵向节奏）');
  }
  // 契约允许的等价写法兜底：.cfg-grid .row 也可命中同一目标
  const alt = css.match(/\.cfg-grid\s+\.row\{([^}]*)\}/);
  ok(!!m || !!alt, '作用域规则可命中 #cfgGrid（#cfgGrid .row 或 .cfg-grid .row）');
}

// ============ 3. 正常：窄屏溢出防线仍在 ============
console.log('\n== min-width:0 溢出防线 ==');
{
  eq(css.includes('.cfg-grid > *,.wpa-grid > *{min-width:0}'), true,
    '保留 .cfg-grid > *,.wpa-grid > *{min-width:0}（栅格子项默认 min-width:auto，长内容会撑破容器）');
  const m = css.match(/\.cfg-grid\s*>\s*\*\s*,\s*\.wpa-grid\s*>\s*\*\s*\{([^}]*)\}/);
  ok(!!m, 'min-width:0 规则结构完好');
  if (m) eq(m[1], 'min-width:0', '通配子项规则体就是 min-width:0');
}

// ============ 4. 正常：680px 断点里全局 .row 单列仍在 ============
console.log('\n== @media (max-width:680px) 全局 .row 单列 ==');
{
  const block = mediaBlock(680);
  ok(!!block, '存在 @media (max-width:680px) 块');
  if (block) {
    eq(block.includes('.row{grid-template-columns:1fr}'), true,
      '680px 块内仍含 .row{grid-template-columns:1fr}（发起采集等面板窄屏仍需要）');
  }
  const w1080 = mediaBlock(1080);
  ok(!!w1080 && w1080.includes('.cfg-grid{grid-template-columns:1fr}'),
    '1080px 断点保留（与新基线重复但无害，最小 diff）');
}

// ============ 5. 正常：参数中心 6 张卡默认收起（无 open class）============
console.log('\n== 参数中心卡片默认收起 ==');
{
  const tags = cfgHtml.match(/<section class="card cfg-card[^"]*"[^>]*>/g) || [];
  // 契约记录参数中心为 6 张卡；用 >= 兜底，避免并行单元新增卡片时误报（真正要守的是「都不带 open」）
  ok(tags.length >= 6, `参数中心 cfg-card 至少 6 张（实测 ${tags.length}）`);
  const opened = tags.filter(t => /\bopen\b/.test(t));
  eq(opened.length, 0, '参数中心每张 cfg-card 均不带 open class（默认收起由 initCollapseGroup 保证）');
  ok(cfgHtml.includes('data-card-key="llm"') && cfgHtml.includes('data-card-key="reset"'),
    '首末卡（llm / reset）在 #cfgGrid 内');
}

// ============ 6. 边界：全局 .row 未被改动，其它面板保持两列 ============
console.log('\n== 全局 .row 边界 ==');
{
  const m = css.match(/(^|\n)\s*\.row\{([^}]*)\}/);
  ok(!!m, '全局 .row 规则仍存在');
  if (m) {
    // 2026-11-17「青屿·苇白」V3：全局 .row 间距基线 15px → 14px（其余口径冻结不变）
    eq(m[2], 'display:grid;grid-template-columns:1fr 1fr;gap:14px',
      '全局 .row 原样保留：display:grid + 1fr 1fr + gap:14px');
  }
  // 逐条规则查：任何选中 .row 的规则都不许用 display:block（会丢掉 gap:14px 的纵向节奏）。
  // 注意不能全局搜 display:block——.panel.active/.cfg-title/.task-body 本来就合法地用它。
  const rowBlockRules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter(m => /(^|[\s,>+~])\.row([\s,{:.]|$)/.test(m[1]))
    .filter(m => m[2].includes('display:block'));
  eq(rowBlockRules.length, 0, '没有把 .row 改成 display:block（其它面板合法使用 display:block 不受影响）');
  // 其它面板（发起采集/任务/账号/发布助手/底部）仍有两列 .row，不该被作用域规则波及。
  // 用 >= 而非 ==：其它单元可能继续往 #cfgGrid 里加 .row，作用域规则对所有 .row 一视同仁，
  // 精确计数会让本测试因为别人的正常新增而误报失败。
  const rowsInCfg = (cfgHtml.match(/class="row"/g) || []).length;
  const rowsTotal = (html.match(/class="row"/g) || []).length;
  ok(rowsInCfg >= 13, `#cfgGrid 内 .row 至少 13 处（实测 ${rowsInCfg}，作用域规则全覆盖）`);
  ok(rowsTotal > rowsInCfg, `#cfgGrid 外仍有 ${rowsTotal - rowsInCfg} 处 .row 走全局两列`);
  // 作用域规则是「#cfgGrid 内所有 .row」，与具体数量无关——这条才是布局契约本身
  eq(css.includes('#cfgGrid .row{grid-template-columns:1fr 1fr}'), true,
    '#cfgGrid 内每一个 .row 都被作用域规则覆盖（数量无关）');
}

// ============ 7. 边界：折叠动画/打印/减少动效不受影响 ============
console.log('\n== 折叠与媒体查询边界 ==');
{
  eq(css.includes('grid-template-rows:0fr'), true, '折叠动画仍用 grid-template-rows 0fr');
  eq(css.includes('.cfg-card.open .cfg-body{grid-template-rows:1fr}'), true, '展开态 1fr 保留');
  ok(css.includes('@media print'), '打印媒体查询保留');
  ok(css.includes('@media (prefers-reduced-motion:reduce)'), '减少动效媒体查询保留');
}

// ============ 8. 异常：文件不可读时中文友好提示 ============
console.log('\n== 异常：文件缺失 ==');
{
  let msg = '';
  try { readAdminHtml(path.join(path.dirname(ADMIN_HTML), '__not_exist__.html')); }
  catch (e) { msg = e.message; }
  ok(msg.length > 0, '文件缺失时抛出错误');
  ok(!/ENOENT/.test(msg), '错误信息不含裸 ENOENT 堆栈');
  ok(msg.includes('无法读取管理后台页面'), '错误信息为中文友好提示');
}

// ============ 结果 ============
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
