// 递增发布时间（排程）：让「status=publish」的多篇文章按固定步长逐篇顺延，而不是全部落在同一时刻
// （同秒连发多篇在 WP 端既排不出先后顺序，也容易被站点端限流/SEO 判成批量灌水）。
//
// 契约：
//   SCHEDULE_STEP_DAYS = 1            —— 每分配一篇顺延的天数（1=每日一篇）
//   RE_SCHEDULE_DATE = /^\d{4}-\d{2}-\d{2}$/ —— 配置项 wpScheduleStart 的合法形态（前端 <input type="date">）
//   RE_SCHEDULE_TIME = /^\d{2}:\d{2}$/      —— 起始时刻/定点时刻/随机端点的合法形态（HH:MM，24 小时制）
//   RE_WP_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/ —— WP REST date 的本地墙钟秒级形态，
//                                      与 wpPublishFlow.mjs / wp.routes.mjs 的同名正则同口径
//   formatWpDate(d)                   —— Date → 本地墙钟秒级串（YYYY-MM-DDTHH:MM:SS）
//   scheduleStrategyOf(cfgRaw)        —— 配置 → 策略对象 | null（null=未配置新策略，走 v1 逐字节现状）
//   nextScheduleSlot({scope,start,startTime,strategy,rng}) —— 分配下一篇的发布时间，返回 { date, warnings }
//   nextScheduleDate({scope,start,startTime}) —— 兼容薄壳：等价 nextScheduleSlot({scope,start,startTime}).date
//   rollbackScheduleDate({scope,date})—— 发布失败归还槽位（按游标形态分派 v1/v2 守卫）
//
// 状态存放：kv `wp:schedule:<scope>`，两种游标形态（策略关闭=逐字节现状）：
//   v1（存量/关闭态）= { at, next }，next = 下一个槽位的本地墙钟串，步长恒为 SCHEDULE_STEP_DAYS 天
//   v2（策略开启态）= { at, v: 2, day: 'YYYY-MM-DD', left: ['YYYY-MM-DDTHH:MM:SS', ...], last: 'YYYY-MM-DDTHH:MM:SS' }
//     day  = 当前日计划所属日期（left 内所有槽位的日期部分都等于 day）
//     left = 当日剩余槽位（生成序：fixed=列表序循环展开；random=升序），分配即 pop 头部。
//            存「剩余槽位」而非「已消耗到第几个」：随机模式的当日计划是 RNG 一次性抽取的结果，
//            进程重启后不能重抽（否则剩余槽位漂移、跨重启续增被破坏）。
//     last = 最近一次分配出去的槽位（v2 回滚守卫用）
// 刻意独立于发布台账（kv `wp:publish:<taskId>`），理由：
//   1) 台账对象在现有代码与测试里被 {at,posts} 字面量整体覆盖写（publish.mjs 逐单元/收尾两处、
//      tests/unit-publisher.mjs 的清台账用例），游标若作为第三个键会被那些写入静默清除；
//   2) 台账的文档化契约只回答「这篇是不是我发的、内容是不是这版」，「清台账重发」是显式恢复动作
//      （B-06③ slug 复联），排程游标不该被连带重置；
//   3) 单篇发布助手链路没有 taskId，需要一个不依赖任务的 scope。
// 每单元「已分配日期」另由调用方写入台账条目（ledger.posts[key].date），供内容变更走 update 时复用原槽位。
//
// scope 划分：批量 publishTask 用 `task:<taskId>`（不同任务天然隔离）；发布助手用固定 `assistant`。
//
// 助手口径（复核 SHOULD-FIX #4 的裁定，刻意单序列而非按会话拆分）：
//   本仓是单管理员模型（无 users 表、无多租户、无「文章归属人」概念），且后台只配置了
//   一个 wpSiteUrl（不存在「一个后台管多个 WP 站点」的场景）。若按会话/用户拆 scope：
//     ① 浏览器会话 token 每次登录都会变 → 重新登录即换一条序列，「跨请求、跨重启、跨登录续增」
//        的排程节奏被登录动作打断；
//     ② 多条序列各自推进 → 必然出现两篇文章占用同一日期（日期不再单调唯一），与递增排程
//        「一篇一天」的目的直接冲突。
//   因此助手侧定为【单序列】：同一管理员、同一 WP 站点的所有手动发布共享一条递增序列，
//   跨请求/跨重启/跨登录续增；与任务链路（task:<taskId>）严格隔离——不同任务/不同会话
//   不会混进同一条任务序列。若将来引入多用户体系，再按用户维度给助手 scope 加前缀。
// kv 经 store.mjs 落 SQLite：每分配一篇即 kvSet 回写，进程崩溃后续增不归零、不重复分配同一槽位。
//
// 定时发布策略（参数中心「WordPress 发布」卡片，任务链路与助手链路全局共用同一份配置）：
//   off    = 每日一篇（现状）：v1 路径逐字节不变；可选「起始时刻」只参与首访初始化
//            （首篇=起始日期+该时刻，留空=00:00），已初始化后游标是真源、start/startTime 一并忽略
//   fixed  = 定点时刻列表（如 09:00,15:00）：每天按篇数依次取用，不够时在列表内循环复用
//   random = 发布时段（如 09:00-18:00，闭区间）：每天随机取 N 个互不重复的分钟点、升序分配，
//            时段分钟容量不足 N 时截断并返回告警（warnings）
//   补发不快进（口径 2）：起始日早于今天时游标逐槽推进，历史日/当日已过时刻的槽位照样逐个分配、
//   按原时间提交，由 WP 立即发布——绝不「跳到今天」。
import { kvGet, kvSet } from '../db/store.mjs';

export const SCHEDULE_STEP_DAYS = 1;
export const RE_SCHEDULE_DATE = /^\d{4}-\d{2}-\d{2}$/;
// 起始时刻/定点时刻/随机端点的形态：HH:MM，24 小时制（比 RE_SCHEDULE_DATE 多一位分钟）
export const RE_SCHEDULE_TIME = /^\d{2}:\d{2}$/;
// 带分组的形式仅用于「串 → {h,m}」解析（与 RE_WP_DATE / RE_WP_DATE_PARTS 同款分工）
const RE_SCHEDULE_TIME_PARTS = /^(\d{2}):(\d{2})$/;
// WP REST 的 date 是本地时间 YYYY-MM-DDTHH:MM:SS（不带时区后缀），畸形值可能被 WP 宽松解析成非预期定时
export const RE_WP_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
export const SCHEDULE_KV_PREFIX = 'wp:schedule:';
// 助手（单篇发布）排程作用域：固定单序列（见文件头「助手口径」说明）
export const ASSISTANT_SCOPE = 'assistant';
// v2 游标版本号（v1=无 v 字段的 {at,next}；见文件头「状态存放」）
const SCHEDULE_CURSOR_V2 = 2;

const pad2 = n => String(n).padStart(2, '0');
// 带分组的形式仅用于「串 → Date」反解析（RE_WP_DATE 是纯匹配形式，不重复造轮子）
const RE_WP_DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/;
// 带分组的形式仅用于「串 → Date」反解析（RE_SCHEDULE_DATE 是纯匹配形式，不重复造轮子）
const RE_DAY_PARTS = /^(\d{4})-(\d{2})-(\d{2})$/;

// Date → 本地墙钟秒级串。刻意不用 toISOString()：那是 UTC 且带 .mmmZ 后缀，既偏时区又不匹配 RE_WP_DATE
// （助手端曾因此提交 2026-11-06T01:00:00.000Z 被后端 400 拒掉）。
export function formatWpDate(d) {
  const dt = (d instanceof Date) ? d : new Date(d);
  return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}T${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
}

// 本地墙钟串 → Date；非法形态或「形态合法但日期不存在」（2026-02-30 会被 JS 顺延到 3 月）返回 null，
// 调用方按「首访」重新初始化——不让一条坏数据把排程永久卡死。
function parseWpDate(s) {
  const raw = String(s ?? '');
  const m = RE_WP_DATE_PARTS.exec(raw);
  if (!m) return null;
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), 0);
  return formatWpDate(dt) === raw ? dt : null;
}

// 'YYYY-MM-DD' → 当日 00:00 的 Date；非法或不存在的日期返回 null
function parseDayStr(s) {
  const m = RE_DAY_PARTS.exec(String(s ?? ''));
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]) - 1, d = Number(m[3]);
  const dt = new Date(y, mo, d, 0, 0, 0, 0);
  return (dt.getFullYear() === y && dt.getMonth() === mo && dt.getDate() === d) ? dt : null;
}
// Date → 'YYYY-MM-DD'（v2 游标的 day 字段）
const formatDay = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
// 本地墙钟秒级串 → 'YYYY-MM-DD'（datePart）
const datePartOf = s => String(s ?? '').slice(0, 10);

// 'HH:MM' → { h, m }；非法或越界（25:00、09:60）返回 null
function parseHm(s) {
  const m = RE_SCHEDULE_TIME_PARTS.exec(String(s ?? '').trim());
  if (!m) return null;
  const h = Number(m[1]), mm = Number(m[2]);
  if (h > 23 || mm > 59) return null;
  return { h, m: mm };
}

// 首访初始化（v1 路径）：有起始日期 → 该日 +（起始时刻 || 00:00:00）；留空 → 当前时刻（「立即发布」语义）。
// 起始日期/起始时刻来自配置层（configStore 已校验），此处再兜一层：坏值给中文提示，
// 避免把 '2026/11/07' 这类值静默解析成 Invalid Date 后写出 'NaN-NaN-NaNT...'。
// start 留空而 startTime 非空（仅手工改 config.json 绕过配置层校验可达）→ throw 中文提示且不写 kv：
// 起始日留空=立即发布，时刻无意义，宁响勿哑（与非法 start 同形，无静默丢弃路径）。
function initialNext(start, startTime) {
  const s = String(start ?? '').trim();
  if (!s) {
    const t0 = String(startTime ?? '').trim();
    if (t0) throw new Error('排程起始时刻仅在已填写起始日期时生效（起始日期留空=立即发布，时刻无意义）：请填写起始日期，或清空起始时刻');
    return new Date();
  }
  const bad = () => { throw new Error(`排程起始日期「${s}」格式不合法：需要 YYYY-MM-DD（留空表示立即发布）`); };
  if (!RE_SCHEDULE_DATE.test(s)) bad();
  const [y, mo, d] = s.split('-').map(Number);
  const t = String(startTime ?? '').trim();
  const hm = t ? parseHm(t) : { h: 0, m: 0 };
  if (t && !hm) { throw new Error(`排程起始时刻「${t}」格式不合法：需要 HH:MM（24 小时制，留空表示 00:00）`); }
  const dt = new Date(y, mo - 1, d, hm.h, hm.m, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) bad(); // 2 月 30 日之类
  return dt;
}

// 本地墙钟 +N 天（与 nextScheduleSlot 内部推进口径完全一致，跨月/跨年由 Date 自己算）
function shiftDays(d, days) {
  const n = new Date(d.getTime());
  n.setDate(n.getDate() + days);
  return n;
}

// start → 当日 00:00 的 Date；留空=今天；非法抛中文提示（与 v1 initialNext 的坏 start 同口径）
function parseStartDay(start) {
  const s = String(start ?? '').trim();
  if (!s) return startOfToday();
  const bad = () => { throw new Error(`排程起始日期「${s}」格式不合法：需要 YYYY-MM-DD（留空表示立即发布）`); };
  if (!RE_SCHEDULE_DATE.test(s)) bad();
  const [y, mo, d] = s.split('-').map(Number);
  const dt = new Date(y, mo - 1, d, 0, 0, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) bad(); // 2 月 30 日之类
  return dt;
}

// 今天 00:00（本地墙钟）：v2 初始化在 start 留空时的起始日（Q1：当日计划照常生成）
function startOfToday() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate(), 0, 0, 0, 0);
}

/**
 * 助手（单篇发布）排程作用域：固定单序列 `assistant`（见文件头「助手口径」说明）。
 * 导出为函数而非常量，便于调用方统一取用并在将来引入多用户体系时替换实现。
 * @param {object} [cfg] 配置快照（当前实现不消费，预留按用户/站点维度细化的入口）
 * @returns {string} 排程 scope
 */
export function assistantScopeFor(cfg = {}) {
  void cfg; // 当前单管理员模型下不按配置拆分（见文件头说明）
  return ASSISTANT_SCOPE;
}

/**
 * 定时发布策略解析（纯函数）：配置快照 → 策略对象 | null。
 *   null    ⇔ wpScheduleMode 为 'off'/''/undefined（未配置新策略，调用方走 v1 逐字节现状）
 *   fixed   → { mode:'fixed', perDay, times:[[h,m],...] }（保留用户输入顺序）
 *   random  → { mode:'random', perDay, from, to, fromMin, toMin }（闭区间）
 * 坏配置（时刻非法/缺失、窗口非法、perDay 非正整数）一律 throw 中文提示——不做静默降级，
 * 让发布单元失败（宁响勿哑），与 initialNext 的坏 start 处置一致。
 * startTime（wpScheduleStartTime）不经本函数：它只是 v1 初始化分支的独立参数，mode=off 恒走 v1。
 * @param {object} [cfgRaw] getConfigRaw() 快照（或测试替身）
 * @returns {object|null} 策略对象；null=未配置
 */
export function scheduleStrategyOf(cfgRaw) {
  const mode = String(cfgRaw?.wpScheduleMode ?? '').trim();
  if (mode === '' || mode === 'off') return null;
  const perDay = Number(cfgRaw?.wpSchedulePerDay ?? 1);
  if (!Number.isInteger(perDay) || perDay < 1) {
    throw new Error(`定时发布策略「每天篇数」不合法：需要 1-100 的正整数（当前 ${JSON.stringify(cfgRaw?.wpSchedulePerDay ?? null)}）`);
  }
  if (mode === 'fixed') {
    const raw = String(cfgRaw?.wpScheduleFixedTimes ?? '').trim();
    const items = raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : [];
    if (!items.length) {
      throw new Error('定时发布策略为「定点时刻」但未配置定点时刻列表（wpScheduleFixedTimes，如 09:00,15:00）');
    }
    const times = [];
    for (const it of items) {
      const hm = parseHm(it);
      if (!hm) { throw new Error(`定时发布策略定点时刻「${it}」不合法：需要 HH:MM（24 小时制）`); }
      times.push([hm.h, hm.m]);
    }
    return { mode: 'fixed', perDay, times };
  }
  if (mode === 'random') {
    const from = String(cfgRaw?.wpScheduleRandomFrom ?? '').trim();
    const to = String(cfgRaw?.wpScheduleRandomTo ?? '').trim();
    if (!from || !to) {
      throw new Error('定时发布策略为「随机时段」但未配置发布时段起止（wpScheduleRandomFrom / wpScheduleRandomTo，如 09:00 与 18:00）');
    }
    const f = parseHm(from), t = parseHm(to);
    if (!f || !t) { throw new Error(`定时发布策略随机时段「${from}-${to}」不合法：需要 HH:MM（24 小时制）`); }
    const fromMin = f.h * 60 + f.m, toMin = t.h * 60 + t.m;
    if (fromMin >= toMin) {
      throw new Error(`定时发布策略随机时段「${from}-${to}」不合法：起始时刻必须早于结束时刻（不支持跨零点窗口）`);
    }
    return { mode: 'random', perDay, from, to, fromMin, toMin };
  }
  throw new Error(`定时发布策略模式「${mode}」不合法：仅支持 off / fixed / random`);
}

// 策略形态再校验（nextScheduleSlot 入口防御）：调用方可能传入手工构造的坏策略对象，
// 与 scheduleStrategyOf 同口径抛中文提示，避免 buildDayPlan 里炸出 TypeError。
function assertStrategy(strategy) {
  if (!strategy || typeof strategy !== 'object' || (strategy.mode !== 'fixed' && strategy.mode !== 'random')) {
    throw new Error(`定时发布策略模式不合法：仅支持 fixed（定点时刻）/ random（随机时段）（当前 ${JSON.stringify(strategy?.mode ?? null)}）`);
  }
  const perDay = Number(strategy.perDay);
  if (!Number.isInteger(perDay) || perDay < 1) { throw new Error('定时发布策略「每天篇数」不合法：需要 1-100 的正整数'); }
  if (strategy.mode === 'fixed') {
    if (!Array.isArray(strategy.times) || !strategy.times.length) {
      throw new Error('定时发布策略为「定点时刻」但未配置定点时刻列表（wpScheduleFixedTimes，如 09:00,15:00）');
    }
    // T24③：'HH:MM' 字符串条目就地归一为 [h,m] 数组——buildDayPlan 按 `const [h, m] = times[i % len]`
    // 数组解构消费，字符串条目会被解构成单字符产出完全错误的槽位（'09:30' → T00:09:00）并写进 v2 游标。
    // 统一入口形态：校验与消费对同一形态（数组），坏值（非法/越界时刻）照旧抛中文提示且不写 kv。
    strategy.times = strategy.times.map((t) => {
      const hm = Array.isArray(t) ? { h: Number(t[0]), m: Number(t[1]) } : parseHm(t);
      if (!hm || !Number.isInteger(hm.h) || !Number.isInteger(hm.m) || hm.h > 23 || hm.m > 59) {
        throw new Error(`定时发布策略定点时刻「${JSON.stringify(t)}」不合法：需要 HH:MM（24 小时制）`);
      }
      return [hm.h, hm.m];
    });
    return;
  }
  const fromMin = Number(strategy.fromMin), toMin = Number(strategy.toMin);
  if (!Number.isInteger(fromMin) || !Number.isInteger(toMin) || fromMin < 0 || toMin > 1439 || fromMin >= toMin) {
    throw new Error(`定时发布策略随机时段「${strategy.from ?? '?'}-${strategy.to ?? '?'}」不合法：起始时刻必须早于结束时刻（不支持跨零点窗口）`);
  }
}

// 部分 Fisher–Yates：从 [0,n) 里取 k 个互不重复的下标（k<=n），随机源可注入（口径 8：单测可复现）
function pickDistinct(k, n, rng) {
  const pool = Array.from({ length: n }, (_, i) => i);
  const out = [];
  for (let i = 0; i < k; i++) {
    const raw = Number(rng());
    // 注入的 rng 不保证落在 [0,1)：Math.random 恒 <1，但测试/其它调用方的替身可能返回 1、负数或 NaN，
    // 此时 i + floor(u*(n-i)) 会越界取到 pool[n]=undefined，产出 'YYYY-MM-DDTNaN:NaN:00' 畸形槽位
    // 并被写进 v2 游标 last。生产路径不可达，这里为注入缝兜底：随机数夹紧到 [0,1]、下标再夹一次上界。
    const u = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0;
    const j = Math.min(n - 1, i + Math.floor(u * (n - i)));
    const tmp = pool[i]; pool[i] = pool[j]; pool[j] = tmp;
    out.push(pool[i]);
  }
  return out;
}

/**
 * 生成某一天的槽位计划（生成序）。
 *   fixed：times[i % times.length] 循环复用（口径 4「不够时在列表内循环复用」——同日同时刻重复是
 *          策略本身允许的形态，跨天日期仍严格递增）
 *   random：窗口闭区间 [fromMin,toMin]（容量 = toMin-fromMin+1 分钟）内取 min(perDay,容量) 个
 *          互不重复分钟点、升序分配；容量不足 N 时截断并返回告警文案
 * @returns {{slots:string[], warnings:string[]}} slots=本地墙钟秒级串（生成序）
 */
function buildDayPlan(dayStr, strategy, rng) {
  const warnings = [];
  if (strategy.mode === 'fixed') {
    const slots = [];
    for (let i = 0; i < strategy.perDay; i++) {
      const [h, m] = strategy.times[i % strategy.times.length];
      slots.push(`${dayStr}T${pad2(h)}:${pad2(m)}:00`);
    }
    return { slots, warnings };
  }
  const capacity = strategy.toMin - strategy.fromMin + 1; // 闭区间：09:00-09:02 容量 3 分钟
  const k = Math.min(strategy.perDay, capacity);
  const picked = pickDistinct(k, capacity, rng).sort((a, b) => a - b); // 升序分配
  const slots = picked.map(off => {
    const total = strategy.fromMin + off;
    return `${dayStr}T${pad2(Math.floor(total / 60))}:${pad2(total % 60)}:00`;
  });
  if (k < strategy.perDay) {
    warnings.push(`随机时段容量不足：${strategy.from}-${strategy.to} 共 ${capacity} 分钟，今日仅排出 ${k}/${strategy.perDay} 篇（已截断，次日按策略继续）`);
  }
  return { slots, warnings };
}

/**
 * 分配下一篇的发布时间，并把排程游标立即落 kv（v1/v2 按 strategy 分派）。
 * 分派矩阵：
 *   strategy=null（off）  ：v1 路径，逐字节现状（步长 1 天、{at,next} 游标、00:00 槽位）；
 *                           起始时刻只参与首访初始化；v2 游标降级为 v1（取 left[0] 作 next，left[1:] 不消费）
 *   strategy 非 null      ：v2 路径；无记录/坏数据 → 按 start（留空=今天）生成当日计划；
 *                           v1 记录 → 迁移（旧 next 原样消费一次，耗尽后从次日起按策略）
 * @param {object} args
 * @param {string} args.scope 排程作用域：任务用 `task:<taskId>`，发布助手用 assistantScopeFor(cfg)
 * @param {string} [args.start] 配置项 wpScheduleStart（YYYY-MM-DD）；留空=立即发布（v1）/今天（v2）
 * @param {string} [args.startTime] 配置项 wpScheduleStartTime（HH:MM）；仅 strategy=null 的 v1 初始化消费
 * @param {object|null} [args.strategy] scheduleStrategyOf(cfgRaw) 的返回值；null/缺省=未配置策略
 * @param {() => number} [args.rng] 随机源（默认 Math.random；单测注入确定性序列复现，口径 8）
 * @returns {{date:string, warnings:string[]}} date=本篇发布时间（本地墙钟秒级串）；warnings=排程告警（当前只有随机截断）
 * @throws {Error} scope 为空 / start 或策略非法 / kv 读写失败（均带中文提示，不写 kv）
 */
export function nextScheduleSlot({ scope, start, startTime, strategy, rng } = {}) {
  const sc = String(scope ?? '').trim();
  if (!sc) throw new Error('递增排程 scope 不能为空（任务发布用 task:<taskId>，发布助手用 assistant）');
  const key = SCHEDULE_KV_PREFIX + sc;
  let cur = null;
  try { cur = kvGet(key); } catch (e) { throw new Error(`递增排程状态读取失败（${key}）：${e?.message || e}`); }
  const rand = typeof rng === 'function' ? rng : Math.random;

  // —— 策略关闭：v1 路径（strategy=null 时整体等价改造前的 nextScheduleDate，仅初始化分支扩展 startTime）——
  if (!strategy) {
    if (cur && typeof cur === 'object' && cur.v === SCHEDULE_CURSOR_V2) {
      // v2→v1 降级（策略被关掉）：取 left[0] 作 next 进入 v1 路径；left[1:] 从未分配出去，静默不消费
      const first = (Array.isArray(cur.left) ? cur.left.map(String) : []).find(s => RE_WP_DATE.test(s));
      // 只过 RE_WP_DATE 形状校验不够：'2026-02-30T00:00:00' 形状合法但日期不存在，parseWpDate 返回
      // null，直接 shiftDays 会炸出裸 TypeError。与 v1 主路径（prev || initialNext(...)）同口径兜底：
      // 反解析失败（或 left 为空/全坏）→ 落到下方 v1 首访初始化，一条坏数据不把排程永久卡死。
      const firstDate = first ? parseWpDate(first) : null;
      if (first && firstDate) {
        const nxt = shiftDays(firstDate, SCHEDULE_STEP_DAYS);
        try { kvSet(key, { at: Date.now(), next: formatWpDate(nxt) }); }
        catch (e) { throw new Error(`递增排程状态写入失败（${key}）：${e?.message || e}`); }
        return { date: first, warnings: [] };
      }
      // left 为空/全坏（含形态合法但日期不存在）→ 落入下方 v1 首访初始化（坏数据自愈）
    }
    const prev = parseWpDate(cur && typeof cur === 'object' ? cur.next : '');
    const slot = prev || initialNext(start, startTime); // 首访或坏数据 → 初始化（不抛就是合法 Date）
    const out = formatWpDate(slot);
    const nxt = shiftDays(slot, SCHEDULE_STEP_DAYS); // 本地墙钟 +1 天
    try { kvSet(key, { at: Date.now(), next: formatWpDate(nxt) }); }
    catch (e) { throw new Error(`递增排程状态写入失败（${key}）：${e?.message || e}`); }
    return { date: out, warnings: [] };
  }

  // —— 策略开启：v2 路径 ——
  assertStrategy(strategy); // 手工构造的坏策略在此抛中文提示（不写 kv）
  let dayDate = null, left = [], warnings = [];
  if (cur && typeof cur === 'object' && cur.v === SCHEDULE_CURSOR_V2) {
    // v2 记录：形态完好（day 合法、left 全为同日合法槽位）才续用，否则按 start 重新初始化（自愈）。
    // left 允许为空数组——「当日耗尽」是正常状态（[].every 恒真），交给下方「推进到下一天」分支，
    // 绝不能因为空 left 就误判成坏数据重新初始化（那会把 start 留空的 scope 打回今天、跳过剩余日期）。
    dayDate = parseDayStr(cur.day);
    const items = Array.isArray(cur.left) ? cur.left.map(String) : null;
    if (dayDate && items && items.every(s => RE_WP_DATE.test(s) && datePartOf(s) === cur.day)) {
      left = items;
    } else {
      dayDate = null;
    }
  } else if (cur && typeof cur === 'object' && cur.next !== undefined) {
    // v1→v2 迁移：旧 next 是「下一篇的真实槽位」，原样消费一次；耗尽后从 next 所在日的下一天按策略生成
    const prev = parseWpDate(cur.next);
    if (prev) { dayDate = parseDayStr(formatDay(prev)); left = [formatWpDate(prev)]; }
  }
  if (!dayDate) {
    // 首访/坏数据/迁移失败：v2 初始化。start 留空=今天（当日计划照常生成，已过时刻按口径 2 补发）；
    // startTime 不参与 fixed/random 日计划生成（时刻由模式全权生成）。
    dayDate = parseStartDay(start);
    const plan = buildDayPlan(formatDay(dayDate), strategy, rand);
    left = plan.slots; warnings = plan.warnings;
  }
  if (left.length === 0) {
    // 当日耗尽（含迁移后首耗尽、初始化即空）：推进到下一天重新生成（跨月/年由 Date 自算）
    dayDate = shiftDays(dayDate, SCHEDULE_STEP_DAYS);
    const plan = buildDayPlan(formatDay(dayDate), strategy, rand);
    left = plan.slots; warnings = plan.warnings;
  }
  const slot = left.shift(); // 本篇槽位（生成序头部）
  try { kvSet(key, { at: Date.now(), v: SCHEDULE_CURSOR_V2, day: formatDay(dayDate), left, last: slot }); }
  catch (e) { throw new Error(`递增排程状态写入失败（${key}）：${e?.message || e}`); }
  return { date: slot, warnings };
}

/**
 * 兼容薄壳：等价 nextScheduleSlot({ scope, start, startTime }).date。
 * 保留给既有调用方与测试（策略关闭时的行为与改造前逐字节一致）。
 * @returns {string} 本篇的发布时间，本地墙钟秒级串 YYYY-MM-DDTHH:MM:SS（匹配 RE_WP_DATE）
 */
export function nextScheduleDate({ scope, start, startTime } = {}) {
  return nextScheduleSlot({ scope, start, startTime }).date;
}

/**
 * 发布失败时归还已分配但未落地的槽位（复核 SHOULD-FIX #3：失败重试会跳日，日期出现空洞）。
 *
 * 语义（刻意保守）：只有当【本篇是「最近一次分配」】时才回退——即本篇之后还没有别人拿走槽位。
 * 若游标已被推进（并发/后续请求已分配），则不回退（回退会让后来的文章与本篇撞到同一日期，
 * 破坏「单调不重复」）。因此：
 *   - 单请求串行发布失败 → 槽位归还，重试复用同一日期（不跳日）；
 *   - 并发或已被后续请求推进 → 不归还（宁可跳日也不撞期）。
 * 按游标形态分派守卫：
 *   v1 游标：next === 本篇+SCHEDULE_STEP_DAYS 天才归还（改造前口径逐字节保留）；
 *   v2 游标：last === date 且 date 仍属 cur.day 才归还——把 date unshift 回 left 头部（重试复用），
 *             last 置空（「已归还」状态：重复归还同一日期时守卫不再通过，防同槽位重复入队）。
 *
 * ⚠️ 调用方义务（复核 MUST-FIX 回归的根因）：**只对「本轮从 nextScheduleSlot 新分配的槽位」调用本函数**。
 * 用户显式指定的日期（请求体 date / front-matter date）从未占槽，绝不能归还——当显式日期恰好等于
 * 最近一次自动槽位时，守卫可能误判通过，把游标错误回退，下一篇自动发布就会复用已用日期、
 * 两篇文章撞同一发布日期。函数只看到 date 串、无法自行辨别来源，故该判据必须由调用方给出
 * （见 wp.routes 的 resolveAssistantDate 返回值 allocated，以及 publish.mjs 的 assignedDate
 * 只记录「本单元」新分配槽位——按单元作用域声明，杜绝跨单元悬挂指针）。
 *
 * @param {object} args
 * @param {string} args.scope 排程作用域（与分配时一致）
 * @param {string} args.date 本篇分配到的发布时间（本地墙钟秒级串）——必须是 nextScheduleSlot 的返回值
 * @returns {boolean} 是否成功归还（true=游标已回退到本篇日期；false=未归还）
 */
export function rollbackScheduleDate({ scope, date } = {}) {
  const sc = String(scope ?? '').trim();
  const slot = parseWpDate(date);
  if (!sc || !slot) return false;
  const key = SCHEDULE_KV_PREFIX + sc;
  let cur = null;
  try { cur = kvGet(key); } catch { return false; }
  if (cur && typeof cur === 'object' && cur.v === SCHEDULE_CURSOR_V2) {
    // v2 守卫：只有「最近一次分配」且仍属当日计划才归还（宁跳日不撞期）
    if (cur.last !== String(date) || cur.day !== datePartOf(String(date))) return false;
    const items = Array.isArray(cur.left) ? cur.left.map(String) : [];
    items.unshift(String(date)); // 归还到当日剩余槽位头部
    try { kvSet(key, { at: Date.now(), v: SCHEDULE_CURSOR_V2, day: cur.day, left: items, last: '' }); } catch { return false; }
    return true;
  }
  const nextNow = parseWpDate(cur && typeof cur === 'object' ? cur.next : '');
  if (!nextNow) return false;
  // 游标必须恰好是「本篇 + 步长」；否则说明后面已有分配发生，不回退
  if (formatWpDate(shiftDays(slot, SCHEDULE_STEP_DAYS)) !== formatWpDate(nextNow)) return false;
  try { kvSet(key, { at: Date.now(), next: formatWpDate(slot) }); } catch { return false; }
  return true;
}
