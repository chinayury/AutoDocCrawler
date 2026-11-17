// /api/crawl、/api/jobs、/api/jobs/:id（F-13 拆分；F-05/F-28 服务侧落点；arch-spec §3.1 jobs.routes 段）
import * as store from '../../db/store.mjs';
import { readBody, send, createTaskViaEngine, decodePath } from '../httpKit.mjs';
import { mapStatus, normTask, taskRef, listTargetsLiteMerged, settleTargets, getTaskOrNull } from '../views.mjs';
import { ValidationError, NotFoundError, ConflictError } from '../errors.mjs';
import { isMaintenanceActive } from './maintenance.routes.mjs';
import { sanitize } from '../../core/naming.mjs';

// Q1 收敛：路径参数安全解码统一用 httpKit.decodePath（decodeURIComponent 非法序列吞掉返回 null → 404，
// 杜绝 URIError → 500）。原本文件内自建同逻辑的 decodeTaskId 已删除，此处起别名保持调用点不动。
const decodeTaskId = decodePath;
// finding #29：日志行形状与 /api/tasks/:id/events 对齐（{seq,level,msg,ts,targetId,data}）。
// 原 jobs 行只含 {level,msg,ts}，同一事件在旧/新两个接口字段不一致，前端两套解析逻辑。
// 兼容性：T6-07 冻结断言 `logs.every(l => 'level' in l && 'msg' in l && 'ts' in l)`（存在性断言，
// 新增字段不破坏）；seq/targetId/data 为 additive，未消费方不受影响。
const logRow = e => ({
  seq: e.seq, level: e.level, msg: e.msg, ts: e.ts,
  targetId: e.targetId ?? null,
  ...(e.data !== undefined && e.data !== null ? { data: e.data } : {}),
});

export function register(add) {
  // 旧"爬取"页唯一任务入口（旧兼容：映射为单目标任务，走引擎）
  // finding #30：维护模式进行中拒绝新建任务——否则清除中的 outputDir/DB 正被删除，新任务产物立刻被清掉
  add('POST', '/api/crawl', async ctx => {
    if (isMaintenanceActive()) throw new ConflictError('数据维护正在进行，暂时不能创建任务，请稍后重试');
    const { keyword, url: targetUrl, noImages } = await readBody(ctx.req);
    if (!keyword && !targetUrl) throw new ValidationError('需提供 keyword 或 url');
    const target = String(targetUrl || keyword);
    const type = targetUrl ? 'url' : 'keyword';
    if (type === 'url') {
      let parsed = null;
      try { parsed = new URL(target); } catch { throw new ValidationError('无效的 URL'); }
      // finding #16 同源口径：仅 http/https（file:// 等不可采集）
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ValidationError('仅支持 http/https 目标');
    }
    // finding #18：noImages 严格布尔语义——原 `noImages ? {noImages:true} : undefined` 把字符串 'false'、
    // 数字 0、空数组等 falsy/truthy 歧义值一律按「开」处理（'false' 是非空字符串 → truthy → 关图），
    // 与 paramsWhitelist 的布尔宽进口径不一致，用户关图请求会被静默反转。
    const noImagesOn = noImages === true || noImages === 'true';
    // F-05：创建句柄经 C-1 create（或过渡 nonce 反查）精确归属，响应 jobId 不再依赖「候选唯一」猜测
    const ref = taskRef(await createTaskViaEngine({
      targets: [{ target, type, params: noImagesOn ? { noImages: true } : undefined }],
      name: sanitize(target, 40),
    }));
    // 撞键时不再 500：单目标被记 skipped（D-01：含 manager 内存合成条目，否则恒为 0）→ {jobId, skipped:1}
    await settleTargets(ref.id, 1);
    const skipped = (await listTargetsLiteMerged(ref.id)).filter(g => g.status === 'skipped').length;
    send(ctx.res, 200, skipped ? { jobId: ref.id, skipped: 1 } : { jobId: ref.id });
  });

  // 旧任务列表（最近 20 倒序，字段一致；status 按映射表翻译）
  add('GET', '/api/jobs', async ctx => {
    // finding #27：DB 读失败不再吞成空列表——静默 200 {jobs:[]} 让前端把「库挂了」显示成「没有任务」，
    // 且掩盖磁盘/锁问题。改为抛错走统一 catch（回静态文案，细节只进服务端日志）。
    const r = store.listTasks({ limit: 20 }) || {};
    const rows = r.tasks || [];
    const list = rows.map(normTask)
      .sort((a, b) => (b.startedAt ?? b.createdAt ?? 0) - (a.startedAt ?? a.createdAt ?? 0))
      .slice(0, 20)
      .map(t => ({ id: t.id, type: t.mode, target: t.name, status: mapStatus(t.status), startedAt: t.startedAt, finishedAt: t.finishedAt }));
    send(ctx.res, 200, { jobs: list });
  });

  // 旧任务详情/日志轮询（F-28）
  add('GET', /^\/api\/jobs\/([^/]+)$/, async ctx => {
    const id = decodeTaskId(ctx.params[0]);
    if (!id) throw new NotFoundError('任务不存在');
    const raw = getTaskOrNull(id);
    if (!raw) throw new NotFoundError('任务不存在');
    const t = normTask(raw);
    // logs = task_events 合成（F-28）：
    //   afterSeq 游标模式（?afterSeq=N）：返回 seq > N 的增量事件——事件总数超过 2000 后仍持续追加，
    //     配合响应新增 seq 字段（=lastSeq）推进游标（长度恒 2000 的滑窗盲区即消除）；
    //   缺省（旧前端 lastLen 长度游标）：按「lastSeq-2000 起最近 2000 条」滑窗，保持只追加语义兼容。
    const afterParam = ctx.url.searchParams.get('afterSeq');
    let logs = [];
    let lastSeq = 0;
    try {
      const head = store.listEvents(id, 0, 1) || {};
      lastSeq = head.lastSeq ?? 0;
      if (afterParam !== null) {
        // finding #14 同源口径：Number 化 + isFinite，替换 parseInt 的 '12abc'→12 宽松解析
        const afterRaw = Number(afterParam);
        const after = Number.isFinite(afterRaw) ? Math.max(0, Math.trunc(afterRaw)) : 0;
        logs = ((store.listEvents(id, after, 2000) || {}).events || []).map(logRow);
      } else {
        const from = Math.max(0, lastSeq - 2000);
        logs = ((store.listEvents(id, from, 2000) || {}).events || []).map(logRow);
        // finding #28：滑窗为空但 lastSeq>0（事件被清理/序号不连续）时，退回从 0 起——
        // 原实现对同一 id 又发一次全量 listEvents(0,2000)，与上面那次 head 查询重复 IO；保留回退语义，
        // 但注释口径改为「复用 head 的 lastSeq，不再额外探测」。
        if (!logs.length && lastSeq > 0) logs = ((store.listEvents(id, 0, 2000) || {}).events || []).map(logRow);
      }
    } catch { /* 事件读取失败按空处理（旧口径） */ }
    send(ctx.res, 200, {
      id: t.id, status: mapStatus(t.status), target: t.name, type: t.mode,
      startedAt: t.startedAt, finishedAt: t.finishedAt,
      logs, seq: lastSeq, result: t.summary, error: t.error, dbStatus: t.status, // seq 为 additive 游标
    });
  });
}
