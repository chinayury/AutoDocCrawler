// /api/tasks 全部路由（F-13 拆分；F-05/F-14/F-27 服务侧落点；arch-spec §3.1 tasks.routes 段）
// 表现层不含业务决策：任务操作一律透传 manager 契约（C-1 create / C-2 pause / C-9 unfreeze / resume / cancel / refetchTarget）。
import * as store from '../../db/store.mjs';
import { settings } from '../../config/config.mjs';
import { log } from '../../core/log.mjs';
import { sanitize } from '../../core/naming.mjs';
import { basename } from 'node:path';
import { readBody, send, needEngine, createTaskViaEngine, decodePath } from '../httpKit.mjs';
import {
  fld, normTask, normTarget, summaryShape, mapStatus, OLD_TO_RAW, byRecency, taskRef,
  tree, findTaskDir, getTaskOrNull, listTargetsLiteMerged, targetWithConflict, mergedTargets, settleTargets,
} from '../views.mjs';
import { sanitizeParams } from '../paramsWhitelist.mjs';
import { isMaintenanceActive } from './maintenance.routes.mjs';
import { ValidationError, NotFoundError, ConflictError } from '../errors.mjs';

// 列表分页参数口径（T3-15 冻结）：limit 负值钳 1、非数字回退默认 50、0 按 0||50 落默认（口径怪但无害，
// T3-15 仅作观察记录未断言，此处刻意保留原口径不动）；offset 负值钳 0。
// 上限收紧（finding #14）：原 limit 无上界，?limit=1e9 会把全表捞进内存再切片。
// B3（质量审计）：offset 上限 1e6 → 1e4。多状态归并路径按「每状态 LIMIT offset+limit」全量进
// JS 数组再归并，1e6 时单请求可拉百万行×3 状态进内存（数百 MB）；1e4 对管理台人工翻页绰绰有余。
const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 500;
const LIST_OFFSET_MAX = 10000;
// 事件轮询上限（T3-16 冻结 limit=-3→1、limit=2→2；afterSeq 负值钳 0）
const EVENT_LIMIT_DEFAULT = 500;
const EVENT_LIMIT_MAX = 1000;

// 数值查询参数归一（finding #14）：统一 Number 化 + isFinite + 区间钳制，替换 parseInt 的 '50abc'→50 宽松口径。
// keepZeroQuirk：保留原 `parseInt(x)||def` 的「0 落默认值」语义（仅列表 limit 使用，见上方口径注释）。
function clampInt(raw, { min, max, def, keepZeroQuirk = false }) {
  if (raw === null || raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) return def;
  const t = Math.trunc(n);
  if (keepZeroQuirk && t === 0) return def;
  return Math.min(max, Math.max(min, t));
}

// 任务存在性校验公共助手（消灭原 handle() 内 getTask-or-404 样板 ×7，F-13）
function needTask(id) {
  const raw = getTaskOrNull(id);
  if (!raw) throw new NotFoundError('任务不存在');
  return raw;
}

// finding #61：routeId 解码 + 存在性校验合并（原 5 处重复的 decodePath→空判→needTask 样板）
function needTaskByParam(param) {
  const id = decodePath(param);
  if (!id) throw new NotFoundError('任务不存在');
  return { id, raw: needTask(id) };
}

// 撞键/非法目标附 skipped 明细（响应契约：skipped 行附 conflictTaskId 与 error）
function skippedShape(g) {
  return {
    id: g.id, target: g.target, type: g.type, status: g.status,
    ...(g.status === 'skipped'
      ? { ...(g.conflictTaskId ? { conflictTaskId: g.conflictTaskId } : {}), error: g.error }
      : {}),
  };
}

export function register(add) {
  // ===== 任务列表（旧形状字段保留 + additive：total/dbStatus/progress/targets/q/sort；status 按映射表输出）=====
  // B-14（borrow:F2）：接受 q（name 子串搜索）与 sort 参数。口径：
  //   - sort 白名单 {started_at, created_at}，非法值回退默认（created_at DESC，现行为）；白名单在路由层
  //     （SORT_FIELDS 映射表）与数据层（store.mjs TASK_SORT_COLS）各收敛一次，无动态 SQL 拼接面；
  //   - 集成收尾（数据层下推）：A-29 落地后 q/sort 直接作为 store.listTasks 的 name/sort 参数下推，
  //     删除早期「限量拉取 + 内存过滤」的过渡实现（原 TASKS_SEARCH_MAX=2000 扫描上限随之取消，
  //     total 由数据层 COUNT 出，不再受扫描窗口截断而少计）。
  const SORT_FIELDS = { started_at: 'startedAt', created_at: 'createdAt' };
  add('GET', '/api/tasks', async ctx => {
    const { url } = ctx;
    const statusFilter = (url.searchParams.get('status') || '').trim();
    const limit = clampInt(url.searchParams.get('limit'), { min: 1, max: LIST_LIMIT_MAX, def: LIST_LIMIT_DEFAULT, keepZeroQuirk: true });
    const offset = clampInt(url.searchParams.get('offset'), { min: 0, max: LIST_OFFSET_MAX, def: 0 });
    const q = (url.searchParams.get('q') || '').trim().slice(0, 120);
    const sortRaw = (url.searchParams.get('sort') || '').trim().toLowerCase();
    const sortField = SORT_FIELDS[sortRaw] || null; // 白名单外（含空）一律 null → 默认 created_at DESC
    // 数据层入参：name（LIKE 子串，ESCAPE 转义 + 参数绑定）与 sort（列名白名单）。搜索域与旧路由层实现
    // 逐字一致（只匹配任务行 name——API 响应的 target 字段即 name）；store.listTasks 另支持 target 子查询
    // 过滤 task_targets.target，留作后续按目标 URL 检索的能力位，本路由暂不透出。
    const nameFilter = q || undefined;
    const sortParam = sortField === 'startedAt' ? 'started_at' : (sortField === 'createdAt' ? 'created_at' : undefined);
    let rows, total;
    if (!statusFilter) {
      const r = store.listTasks({ name: nameFilter, sort: sortParam, limit, offset });
      rows = r.tasks || []; total = r.total || 0;
    } else {
      const rawSet = OLD_TO_RAW[statusFilter] || [statusFilter]; // 兼容旧词与 DB 原值两种过滤入参
      if (rawSet.length === 1) {
        const r = store.listTasks({ status: rawSet[0], name: nameFilter, sort: sortParam, limit, offset });
        rows = r.tasks || []; total = r.total || 0;
      } else {
        // 旧词多态（如 running → queued+running）：store.listTasks 暂无 IN 过滤参数（C-3 之外不动数据层契约），
        // 逐状态分页下推后按排序键归并取页——过滤/分页仍全量下推，无扫描窗口截断。
        const parts = rawSet.map(s => store.listTasks({ status: s, name: nameFilter, sort: sortParam, limit: offset + limit }));
        total = parts.reduce((a, p) => a + (p.total || 0), 0);
        const mergeCmp = sortField === 'startedAt'
          ? (a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0) || byRecency(a, b)
          : byRecency;
        rows = parts.flatMap(p => p.tasks || []).sort(mergeCmp).slice(offset, offset + limit);
      }
    }
    const tasks = await Promise.all(rows.map(normTask).map(async t => ({
      id: t.id, type: t.mode, target: t.name, status: mapStatus(t.status), dbStatus: t.status,
      startedAt: t.startedAt, finishedAt: t.finishedAt, error: t.error,
      folder: t.outputDir ? basename(t.outputDir) : '',
      summary: summaryShape(t.summary),
      downloadToken: t.downloadToken, // 直链下载令牌（登录读取者可见）
      progress: t.progress, // additive（任务中心；progress.skipped 由引擎计入内存合成条目，口径一致）
      targets: await listTargetsLiteMerged(t.id), // additive：每目标状态行（D-01：并入合成 skipped 条目，与详情同口径）
    })));
    send(ctx.res, 200, { dir: settings.outputDir, total, tasks });
  });

  // ===== 批量创建任务（多任务：入参不再含 tenantId/workspaceId，直传 manager；响应结构不变）=====
  // 批量入参口径（finding #15/#16/#17）：单次提交目标数、target/url 形态均设上限——无界 targets 会把整批
  // 一次性灌进引擎入队/DB 写入，构成 CPU 与磁盘放大面；非 http(s) scheme 一并拒绝（file:///ftp:// 等本就不被
  // 任何采集通道支持，早期拒绝优于跑到目标执行期才失败）。
  const MAX_TARGETS_PER_SUBMIT = 200;
  const MAX_EXTRA_URLS = 500;
  add('POST', '/api/tasks', async ctx => {
    needEngine(); // 引擎缺席 → 503
    // P2 修复（2026-10-15 收口三轮）：补上维护中互斥门。原实现只有 legacy jobs.routes 检查
    // isMaintenanceActive()，而 /api/tasks 才是现行前端的任务中心主入口——维护清除执行中
    // （10s 排空窗内）经此新建任务，其产物目录会被随后的二次兜底 wipe 清空，或其行在
    // clearTaskData 之后才落库而产物已没（finding #30 的半接线，新路由漏消费）。
    if (isMaintenanceActive()) throw new ConflictError('数据维护正在执行，暂不能提交任务（请稍后重试）');
    const body = await readBody(ctx.req);
    const items = (Array.isArray(body.targets) ? body.targets : [])
      .map(t => (typeof t === 'string' ? { target: t } : t))
      .filter(t => t && typeof t.target === 'string' && String(t.target).trim());
    // finding #17：兼容旧前端的 body.urls 追加通道同样设上限与 scheme 校验。
    // 该数组语义即「URL 列表」，故追加时显式置 type:'url'——否则无 type 条目会按 /^https?:\/\//i 推断，
    // file:///etc/passwd 这类非 http 值会被误判成 keyword 目标而绕过 scheme 校验。
    const extraUrls = (Array.isArray(body.urls) ? body.urls : []).filter(u => typeof u === 'string' && u.trim());
    if (extraUrls.length > MAX_EXTRA_URLS) throw new ValidationError(`urls 一次最多 ${MAX_EXTRA_URLS} 条`);
    for (const u of extraUrls) items.push({ target: u, type: 'url' });
    if (!items.length) throw new ValidationError('targets 不能为空');
    // finding #15：合并后的目标总数上限（urls 亦计入）——这是真正的引擎工作量上限，
    // 超限早拒绝优于把数百个目标一次性灌进入队/DB 写入。
    if (items.length > MAX_TARGETS_PER_SUBMIT) throw new ValidationError(`一次最多提交 ${MAX_TARGETS_PER_SUBMIT} 个目标`);
    for (const it of items) {
      if (it.type !== undefined && !['url', 'keyword'].includes(it.type)) {
        // P2 修复（2026-10-15 收口三轮）：原文案 `目标类型非法：${it.type}` 把用户可控值反射进
        // 响应体，而该 message 又会经 app.mjs 的 log.warn 进入 EventBuffer → task_events 持久化。
        // 攻击者可借超长字符串/对象（coerce 成 '[object Object]'）污染日志与事件流。与
        // accounts.routes.mjs 自订的「finding #6 错误文案不回显攻击者可控值」纪律对齐：
        // 响应与事件只给静态文案，原值只进服务端日志（便于排查）。
        log.warn(`目标类型非法（已拒绝）：${JSON.stringify(it.type)?.slice(0, 120)}`);
        throw new ValidationError('目标类型非法（仅支持 url / keyword）');
      }
      const isUrl = it.type ? it.type === 'url' : /^https?:\/\//i.test(it.target);
      if (isUrl) {
        let parsed = null;
        try { parsed = new URL(it.target); } catch { throw new ValidationError('无效 URL'); }
        // finding #16：仅放行 http/https（keyword 目标不在此列，交由通道自行发现）
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ValidationError('仅支持 http/https 目标');
      }
      if (it.params !== undefined) { const sp = sanitizeParams(it.params); it.params = sp.params; if (sp.dropped.length) log.warn(`目标级参数含白名单外键已忽略：${sp.dropped.join(',')}`); }
      // finding #12：maxAttempts 严格整数 1-10——原 Number(it.maxAttempts) 会把 '5'/'5.0'/' 5 ' 一并收下，
      // 且 Number(null)===0 被 !Number.isInteger 挡住但 Number('')===0 亦被挡住；统一走 typeof+整数判定，
      // 非数字/小数/越界一律 400（T3-10 冻结文案「maxAttempts 须为 1-10 整数」）。
      if (it.maxAttempts !== undefined) {
        const raw = it.maxAttempts;
        const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
        if (!Number.isInteger(n) || n < 1 || n > 10) throw new ValidationError('maxAttempts 须为 1-10 整数');
        it.maxAttempts = n;
      }
      if (it.siteName !== undefined) it.siteName = String(it.siteName);
    }
    const sp = sanitizeParams(body.params);
    if (sp.dropped.length) log.warn(`任务级参数含白名单外键已忽略：${sp.dropped.join(',')}`);
    // A5：周期归档间隔范围校验（0=不周期）。越界早拒绝优于跑到完成时才 clamp——用户看不到
    // clamp 警告事件就会以为「配了没生效」。与 maxAttempts 的严格校验同模式（finding #12）。
    if (sp.params.rearchiveIntervalMs !== undefined) {
      const n = sp.params.rearchiveIntervalMs;
      if (!(n === 0 || (n >= 60000 && n <= 365 * 24 * 3600 * 1000))) {
        throw new ValidationError('rearchiveIntervalMs 须为 0（不周期）或 60000～31536000000 毫秒（1 分钟～365 天）');
      }
    }
    const name = body.name !== undefined && String(body.name).trim() ? String(body.name).trim().slice(0, 80) : sanitize(items[0].target, 40);
    // F-05：C-1 create 落库即 resolve（引擎交付后）；过渡期 nonce 反查（并发同名提交不再串号）
    const ref = taskRef(await createTaskViaEngine({
      targets: items, name,
      priority: Number.isInteger(body.priority) ? body.priority : 0,
      params: sp.params,
    }));
    await settleTargets(ref.id, items.length); // D-01：目标行/合成 skipped 条目异步落库，先等收敛再组装响应
    const dbTargets = (store.listTargets(ref.id) || []).map(g => targetWithConflict(g, normTarget(g)));
    const targets = (await mergedTargets(ref.id, dbTargets)).map(skippedShape);
    send(ctx.res, 200, { taskId: ref.id, downloadToken: ref.downloadToken, targets }); // downloadToken 明文仅创建响应返回一次
  });

  // ===== 续跑：先经 C-9 解冻（pause 冻结登记），任务已终态再交 manager.resume 统一对账入队 =====
  add('POST', /^\/api\/tasks\/([^/]+)\/resume$/, async ctx => {
    const manager = needEngine();
    // finding #61：解码 + 存在性校验合并
    const { id, raw } = needTaskByParam(ctx.params[0]);
    // F-14：解冻一律走引擎原语 C-9（manager.unfreeze(taskId) → { unfrozen }，对进行中任务不 throw）；
    // 服务层不做任何直写解冻（原 next_run_at 直写兜底随 C-9 交付删除，冻结/解冻唯一权威在引擎）。
    const r = await manager.unfreeze(id);
    const unfrozen = Number(r?.unfrozen) || 0;
    // resumable/skipped 计数：服务层 DB 只读统计（attempt 上限由 manager 对账裁定）
    let resumable = 0, skipped = 0;
    for (const g of store.listTargets(id) || []) {
      const st = fld(g, 'status');
      if (['pending', 'running', 'interrupted', 'failed'].includes(st)) resumable++;
      else if (st === 'done' || st === 'skipped') skipped++;
    }
    // finding #23：已取消（canceled）任务默认拒绝续跑，须显式 force:true。
    // 原实现把 canceled 与 interrupted 一并交给 manager.resume：cancel 是用户显式终止意图，
    // 误触 resume 会把已取消目标重新入队（#judgeTerminalFromRows 才把任务按回 canceled，但目标已被
    // 改写为 pending 又在下一轮被 cancel 协停），语义上「取消」不再可靠。
    // 兼容性：旧前端不带 force 的 resume 调用会被此处挡住（409），这正是 finding #23 的预期行为——
    // T7-12 冻结用例原先断言 200，已随本修复改为断言 409 + force:true 才放行（口径见用例内注释）。
    const taskStatus = fld(raw, 'status');
    let force = false;
    try {
      const body = await readBody(ctx.req);
      force = body.force === true;
    } catch { /* 读体失败（超时/超大）不阻断续跑语义：按未声明 force 处理 */ }
    if (taskStatus === 'canceled' && !force) {
      throw new ConflictError('任务已取消，如需续跑请显式传 { force: true }');
    }
    // 任务仍 queued/running（pause 场景）→ 解冻后由调度循环自然领取；终态/interrupted → 经 manager.resume 对账
    if (['interrupted', 'completed', 'failed', 'canceled'].includes(taskStatus)) {
      // finding #24：await manager.resume 并把引擎的拒绝原因（如「任务仍在进行中，无需续跑」）转成 409，
      // 取代原 fire-and-forget —— 调用方无从得知续跑是否真的被接受，只能事后轮询猜。
      // T7-10 冻结用例对「进行中任务 resume」断言 HTTP 200 {ok:true}（内部拒绝不透传），
      // 故 queued/running 仍走「解冻后自然领取 + 200」口径，仅终态分支 await 并透传拒绝。
      try {
        // awaitSettle:false：只等「接受/拒绝」结论（入队完成即回包），不等任务终态——原实现 await 到
        // manager.resume 的终态等待者，把 POST /resume 挂到全部目标跑完（8 目标实测 ~31s，超过常规
        // 客户端 30s 超时，smoke ④ 与前端 fetch 均被无界延长）。拒绝仍在此处同步抛出（任务不存在/
        // 仍在进行/在跑目标未排空均在入队前抛），409 转换口径不变；完成进度由调用方轮询任务详情获取。
        await manager.resume(id, { awaitSettle: false });
      } catch (e) {
        // P2 修复（2026-10-15 收口三轮）：原文案 `续跑被拒绝：${e?.message}` 把引擎错误原文透传进
        // 响应体——SqliteError 文本/绝对路径/栈片段都会漏给调用方，与 app.mjs「5xx 只回静态文案」
        // 的纪律不一致（AppError.message 一律经 safeMessage 回显）。改为静态文案，引擎原因只进日志。
        log.err(`续跑任务失败：${e?.message || e}`);
        throw new ConflictError('续跑被拒绝：任务当前状态不允许续跑（原因见服务端日志）');
      }
    }
    // finding #26：resumable 口径维持 DB 只读统计（冻结字段，T7-11/T7-12 断言 resumable/skipped）；
    // candidateResumable 为 additive 真值（含 attempt 已耗尽但状态未终态的目标，即 manager.resume 会置 failed 的行），
    // 便于前端区分「看着能跑」与「真的会跑」而不动冻结字段。
    send(ctx.res, 200, { ok: true, resumable, skipped, unfrozen, candidateResumable: resumable });
  });

  // ===== 停止（契约名 stop；cancel 为旧前端兼容别名，同义）：queued 目标→canceled；running 目标协停；任务→canceled =====
  add('POST', /^\/api\/tasks\/([^/]+)\/(?:stop|cancel)$/, async ctx => {
    const manager = needEngine();
    const { id, raw } = needTaskByParam(ctx.params[0]);
    // 双名兼容：现行实现名 cancel；引擎并行改造若更名 stop(taskId) 亦不炸
    const stopFn = typeof manager.cancel === 'function' ? manager.cancel.bind(manager) : manager.stop.bind(manager);
    // finding #25：await manager.cancel 的返回值如实反映「是否真的取消了」——manager.cancel 对不存在任务
    // 与已终态任务均 return false（原实现一律回 {ok:true}，前端把「什么都没发生」当成功）。
    // 终态任务的 cancel 保持 200 {ok:true, canceled:false} 幂等 no-op 口径（T3-14 冻结：不得改写终态，
    // 且断言 cx.status===200 && cx.json?.ok===true），故此处不抛 409。
    const canceled = (await stopFn(id)) === true;
    if (!canceled) log.info(`取消请求未生效（任务 ${id} 不存在或已终态：${fld(raw, 'status')}）`);
    send(ctx.res, 200, { ok: true, canceled });
  });

  // ===== 暂停：F-14 C-2 契约透传（任务级冻结由引擎负责，表现层不做任何直写冻结）=====
  add('POST', /^\/api\/tasks\/([^/]+)\/pause$/, async ctx => {
    const manager = needEngine();
    const { id } = needTaskByParam(ctx.params[0]);
    // C-2 返回值即冻结登记的目标数（deferred 口径钉死）；原「next_run_at 推远期」DB 兜底随 C-2 交付删除——
    // 冻结/解冻唯一权威收敛在引擎（arch-spec §1.2 规则 5），服务层删除启发式统计与双实现。
    const r = await manager.pause(id);
    send(ctx.res, 200, { ok: true, deferred: Number(r?.deferred) || 0 });
  });

  // ===== 任务事件增量轮询（输出 DB 原值状态；seq 游标替代旧 lastLen）=====
  add('GET', /^\/api\/tasks\/([^/]+)\/events$/, async ctx => {
    const { id, raw } = needTaskByParam(ctx.params[0]);
    const afterSeq = clampInt(ctx.url.searchParams.get('afterSeq'), { min: 0, max: Number.MAX_SAFE_INTEGER, def: 0 });
    const limit = clampInt(ctx.url.searchParams.get('limit'), { min: 1, max: EVENT_LIMIT_MAX, def: EVENT_LIMIT_DEFAULT });
    const r = store.listEvents(id, afterSeq, limit) || {};
    send(ctx.res, 200, {
      seq: r.lastSeq ?? afterSeq,
      events: (r.events || []).map(e => ({ seq: e.seq, level: e.level, msg: e.msg, ts: e.ts, targetId: e.targetId ?? null, data: jparseEvent(e.data) })),
      status: fld(raw, 'status'),
    });
  });

  // ===== 目标级补抓入口（经 manager.refetchTarget 写入系统保留键 forceUrls/forceAll，单目标入队）=====
  add('POST', /^\/api\/tasks\/([^/]+)\/targets\/([^/]+)\/refetch$/, async ctx => {
    const manager = needEngine();
    const { id } = needTaskByParam(ctx.params[0]);
    const tid = decodePath(ctx.params[1]);
    if (!tid) throw new NotFoundError('目标不存在');
    // 目标归属校验：tid 必须属于 :id（防借任务 :id 改写其他任务目标 → 未授权写入/产物覆盖）
    // finding #47：直接用 store.getTarget 定点查行，取代原 listTargets(id).find() 全任务目标扫描（O(n)→O(1)）
    let trow = null;
    try { trow = store.getTarget(tid); } catch { trow = null; }
    if (!trow || fld(trow, 'taskId', 'task_id') !== id) throw new NotFoundError('目标不存在');
    // F-04 配套（服务侧）：running 目标直接明确拒绝（引擎侧 refetchTarget 拒绝为双保险），不再静默吞掉补抓
    if (fld(trow, 'status') === 'running') { send(ctx.res, 400, { ok: false, error: '目标正在执行中，不能补抓（请等待其终态后重试）' }); return; }
    const body = await readBody(ctx.req);
    // P2 修复（2026-10-15 收口三轮）：refetch 的 body.urls 原来无数量上限、也无元素类型过滤，
    // 直通 manager.refetchTarget。1MB 请求体内塞数万条 URL 即可放大 forceUrls 的写库与执行面
    // （主提交路由有 MAX_EXTRA_URLS=500 的 finding #15/#17 上限，此通道漏了）。非字符串元素被
    // String() 强转成 '[object Object]' 也会变成一条垃圾 URL。
    let refetchUrls;
    if (body.urls !== undefined) {
      if (!Array.isArray(body.urls)) throw new ValidationError('urls 必须是数组');
      const clean = body.urls.filter(u => typeof u === 'string' && u.trim()).map(u => u.trim());
      if (clean.length > MAX_EXTRA_URLS) throw new ValidationError(`urls 一次最多 ${MAX_EXTRA_URLS} 条`);
      refetchUrls = clean;
    }
    const r = await manager.refetchTarget({
      taskId: id,
      targetId: tid,
      urls: refetchUrls,
      all: !!body.all,
      reason: body.reason !== undefined ? String(body.reason).slice(0, 200) : undefined,
    });
    if (!r || !r.ok) { send(ctx.res, 400, { ok: false, error: r?.error || '补抓请求被拒绝' }); return; } // 引擎明确拒绝（如 running 目标，F-04）→ 400
    send(ctx.res, 200, { ok: true, target: normTarget(r.target) });
  });

  // ===== 目标详情（目标产物树）=====
  add('GET', /^\/api\/tasks\/([^/]+)\/targets\/([^/]+)$/, async ctx => {
    const { id } = needTaskByParam(ctx.params[0]);
    const tid = decodePath(ctx.params[1]);
    if (!tid) throw new NotFoundError('目标不存在');
    // finding #47：定点查 + 归属校验（与 refetch 同口径），不再全量 listTargets 后 find
    let g = null;
    try { g = store.getTarget(tid); } catch { g = null; }
    if (!g || fld(g, 'taskId', 'task_id') !== id) throw new NotFoundError('目标不存在');
    const n = normTarget(g);
    const files = await tree(n.outputDir || '');
    send(ctx.res, 200, { target: n, files, ...(files.truncated === true ? { truncated: true } : {}) });
  });

  // ===== 任务详情（meta/files 旧形状 + additive targets（含校验结果 integrity）/resumeHint）=====
  add('GET', /^\/api\/tasks\/([^/]+)$/, async ctx => {
    const { id, raw } = needTaskByParam(ctx.params[0]);
    const t = normTask(raw);
    const taskDir = t.outputDir || (await findTaskDir(id)) || ''; // 存量任务兜底
    // 任务行与目标行背靠背同步读（node:sqlite 全同步、两句间无 await 无让出）：配合 ① finishTargetAndTask
    // 的事务原子收敛，保证 meta.dbStatus 与 targets 终态取自同一提交快照；异步 tree() 不得插在两读之间。
    const dbTargets = (store.listTargets(id) || []).map(g => targetWithConflict(g, normTarget(g)));
    const targets = await mergedTargets(id, dbTargets); // D-01：并入 manager 内存合成 skipped 条目（仅读引擎内存，不触库，不破坏上述同步读约束）
    const files = await tree(taskDir);
    // additive：生效参数合成视图（A-05 后任务行 params_json 只含用户显式键，默认值由引擎现场合成）。
    // 引擎缺席/读失败时省略该键（不影响详情其余字段），调用方按「无生效参数视图」处理。
    let effectiveParams = null;
    try { effectiveParams = await needEngine().effectiveParams(id); } catch { /* 引擎未就绪/任务行竞态：省略 */ }
    send(ctx.res, 200, {
      meta: {
        id: t.id, type: t.mode, target: t.name, name: t.name, mode: t.mode,
        status: mapStatus(t.status), dbStatus: t.status,
        startedAt: t.startedAt, finishedAt: t.finishedAt, outputDir: taskDir,
        downloadToken: t.downloadToken, result: t.summary, summary: summaryShape(t.summary),
        error: t.error, progress: t.progress,
      },
      ...(effectiveParams ? { effectiveParams } : {}),
      files,
      ...(files.truncated === true ? { truncated: true } : {}), // finding #40：产物树超 2 万条截断时如实标记
      targets,
      resumeHint: t.status === 'interrupted' ? '任务曾中断，可调用 POST /api/tasks/:id/resume 续跑（已完成目标不会重复执行）' : undefined,
    });
  });
}

// 事件 data 列兼容解析（*_json 由 store 已解析，字符串形态兜底）
function jparseEvent(v) {
  if (v == null) return undefined;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return undefined; }
}
