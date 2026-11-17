// 命名规范 + 文件名安全 + front-matter（方法论 1.6 工程化层）
// 规范: NN_库名/00_栏目目录.md + 0NN_栏目名/0NN.MM_章节名.md + 栏目名/assets/
// 本文件同时是全仓「纯函数工具」唯一出处：目录命名 / dedupKey 规范化 / 站名推导 / 行字段兼容读取。
// 历史背景：这些函数曾在 channels/base、engine/pipeline、engine/manager、db/migrate 各存一份副本，
// 副本漂移会直接造成目录错位与去重键不一致，故 v0.1.0 收敛于此（详见 docs/arch-spec-v0.1.0.md）。
import { pathToFileURL } from 'node:url';

// Windows 非法字符 / 超长文件名处理（方法论踩过的坑）
// 注意：按码点切片而非 UTF-16 码元，避免 emoji 等代理对被切成半个字符写坏文件
// B-23②（audit 域4#10）：Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9，含带扩展名形态
// 如 CON.txt）整目录不可建/不可写——命中时追加下划线后缀字符（防御性：现行命名带序号前缀
// 理论不撞，防上游命名规则变化引入回归）。
const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
export function sanitize(name, max = 90) {
  let s = String(name)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')   // Windows 非法字符
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')                       // 不以点开头
    .replace(/[. ]+$/g, '');
  if (s.length > max) s = [...s].slice(0, max).join('').trim();
  if (WIN_RESERVED_RE.test(s)) s = `${s}_`;
  return s || 'untitled';
}

// 序号前缀：1 -> "01"，pad 默认 2
export function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

// 章节小数编号：1.2 -> "001.002"（pad 3 防大站超百页，方法论 MySQL 81 栏目/DM8 428 章节）
export function chapterNum(sectionIdx, chapIdx) {
  return `${pad(sectionIdx, 3)}.${pad(chapIdx, 3)}`;
}

// Front-matter：来源 URL / 通道 / 抓取时间（可追溯，方法论 1.6）
// B-23①（audit 域4#9）：值内换行会以字面 \n 落入 front-matter 破坏逐行结构——parseFrontMatter
//（publisher/markdownToWp.mjs 按行切分）静默截断，round-trip 丢第二行起的内容。换行统一折为
// 空格（front-matter 值是单行字符串形态；多行语义应放正文）。
export function fm(fields) {
  const lines = ['---'];
  for (const [k, v] of Object.entries(fields)) {
    const val = String(v).replace(/"/g, '\\"').replace(/\r\n?|\n/g, ' ');
    lines.push(`${k}: "${val}"`);
  }
  lines.push('---', '');
  return lines.join('\n');
}

// 库目录：NN_库名（channels/base 与 engine/pipeline 的唯一实现）
export function siteDirName(idx, name) {
  return `${pad(idx)}_${sanitize(name, 80)}`;
}

// 栏目目录：0NN_栏目名
export function sectionDirName(idx, name) {
  return `${pad(idx, 3)}_${sanitize(name, 80)}`;
}

// 站名推导：URL → 展示名（去 www. 与顶级域）。orchestrator 与 engine/manager 共用同一判据，
// 两处漂移会让产物目录名与任务名不一致。
export function siteNameFrom(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '').replace(/\.[a-z]+$/i, '') || 'site';
  } catch { return 'site'; }
}

// dedupKey 规范化（单管理员全局唯一键）：
//   'url|' + 规范化 href（去 hash、默认端口、query 按键名排序）/ 'kw|' + trim + 小写。
// 与 DB 部分唯一索引 uq_targets_inflight 同一口径——engine/manager 与 db/migrate 必须共用本实现。
// 非法 URL 原样上抛 TypeError（调用方捕获记 invalid）。
export function normalizeDedupKey(type, target) {
  const t = String(target ?? '').trim();
  if (type === 'url') {
    const u = new URL(t);
    u.hash = '';
    if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) u.port = '';
    const qs = [...u.searchParams.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    u.search = '';
    for (const [k, v] of qs) u.searchParams.append(k, v);
    return 'url|' + u.href;
  }
  return 'kw|' + t.toLowerCase();
}

// 行字段兼容读取：store 行以驼峰为主，双形态防御；返回首个非 null/undefined 的值
export function pick(row, ...keys) {
  for (const k of keys) {
    if (row && row[k] !== undefined && row[k] !== null) return row[k];
  }
  return undefined;
}

// JSON 安全解析（Q1 收敛：queue/manager 原各存一份逐字相同的副本）。
// null/undefined 与解析失败一律回 fallback，绝不抛错进调度热路径。
export function safeJsonParse(s, fallback = undefined) {
  try { return s == null ? fallback : JSON.parse(s); } catch { return fallback; }
}

// WP slug 尾段（Q1 收敛：publish/wpPublishFlow 原各存一份逐字相同的副本）。
// 小写、空白转 -、剔非法字符、压缩连续 -、去首尾 -、截 40。返回带前导 - 的尾段或空串。
export function slugTail(title) {
  const s = String(title || '').toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]+/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return s ? `-${s}` : '';
}

//相对路径改写辅助：把绝对/远程 URL转成 assets目录下的相对引用
//当前无调用方；保留为对外工具（src/crawler/assets.mjs自行拼接 `./${assetsRel}/${hash}.${ext}`）。
//内部对两参数各走 sanitize（name120 / assetsDir80）：即便外部名字原样传入（含 ../、\等），
// path.posix.normalize后仍以 assets/开头、路径段不含 `..`，不逃出 assets目录。
export function toAssetRelPath(assetsDir, name) {
  // Markdown里图片相对路径：当前章节 .md位于0NN_栏目/下，assets在同级 assets/
  const dir = sanitize(assetsDir,80);
  const file = sanitize(name,120);
  return `./${dir}/${file}`;
}

// ===== 路径总长预算（T09）：Windows MAX_PATH(260) 防线 =====
// 目录/文件名各段此前只按单段 sanitize 截断（80/80/80），三段加总 + 产物根目录可超 260 写盘失败
// （ENAMETOOLONG/ENOENT——长中文站名+栏目名+章节名站点大面积落盘失败且难定位）。fitPathBudget 在
// join 后测总长，超预算按 章节→栏目→站名 依次压缩，返回收缩后的段组。
export const PATH_BUDGET_MAX = 240; // 预算基线（≤260 断言口径：留盘符/分隔符/校验余量）
const FIT_MIN_VAR = 8;    // 每段可变名最小保留（防压缩成空段/纯序号前缀）
const FIT_LEVEL_RESERVE = 40; // 组装点「下游未定段」的预留预算（序号前缀 + 常见名长 + 分隔符）

// 单段收缩：保留序号前缀（01_ / 001_ / 001.002_）与扩展名后缀（.md 等），按码点截断可变名
//（与 sanitize 同纪律，不切半个代理对）；无前缀/后缀形态整段按可变名处理。
function shrinkSegment(seg, targetLen) {
  const s = String(seg ?? '');
  const cps = [...s];
  if (cps.length <= targetLen) return s;
  const pm = /^[^_]*_/.exec(s);
  const prefix = pm ? pm[0] : '';
  const sm = /\.[A-Za-z0-9]{1,5}$/.exec(s);
  const suffix = sm && sm.index >= prefix.length ? sm[0] : '';
  const varCps = [...s.slice(prefix.length, s.length - suffix.length)];
  const keep = Math.max(Math.min(FIT_MIN_VAR, varCps.length), targetLen - [...prefix].length - [...suffix].length);
  if (keep >= varCps.length) return s;
  return prefix + varCps.slice(0, keep).join('') + suffix;
}

/**
 * 路径段组预算收缩（纯函数）：base（已定前缀路径，可为空）+ 三段最终段名，join 后总长超 maxTotal 时
 * 按 章节→栏目→站名 依次压缩。下游未定段（组装点只知道前几段时）按 FIT_LEVEL_RESERVE/段 预留计入总长，
 * 后续组装点（sdirOf/章节写盘）再逐级补测。收缩不改变序号前缀与扩展名，产物可追溯性不损失。
 * @param {{ base?: string, site?: string, section?: string, chapter?: string, maxTotal?: number }} arg
 * @returns {{ site: string, section: string, chapter: string }} 收缩后的段组（未传段为空串原样返回）
 */
export function fitPathBudget({ base = '', site = '', section = '', chapter = '', maxTotal = PATH_BUDGET_MAX } = {}) {
  const segs = { site: String(site ?? ''), section: String(section ?? ''), chapter: String(chapter ?? '') };
  const known = ['chapter', 'section', 'site'].filter(k => segs[k]); // 收缩序：章节→栏目→站名
  const baseLen = String(base ?? '').length;
  const reserve = (3 - known.length) * FIT_LEVEL_RESERVE; // 下游未定段预留
  const sumKnown = () => ['site', 'section', 'chapter']
    .reduce((a, k) => a + (segs[k] ? [...segs[k]].length + 1 : 0), 0); // +1 = join 分隔符
  for (const k of known) {
    if (baseLen + sumKnown() + reserve <= maxTotal) break;
    const others = sumKnown() - (segs[k] ? [...segs[k]].length + 1 : 0);
    segs[k] = shrinkSegment(segs[k], maxTotal - baseLen - others - reserve);
  }
  return segs;
}

// 库名/栏目名作为目录名时整体处理
export function dirName(name, idx) {
  return `${pad(idx)}_${sanitize(name, 80)}`;
}

export function fileUrl(p) {
  return pathToFileURL(p).href;
}
