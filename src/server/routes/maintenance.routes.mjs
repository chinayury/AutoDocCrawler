// /api/maintenance/clear（F-13 拆分；arch-spec §3.1 maintenance.routes 段）
// 数据维护：一键清除（采集数据=协停任务+清任务表+清产物目录；配置项=恢复默认并保留登录密码/端口）。
import { readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import * as store from '../../db/store.mjs';
import { resetConfig } from '../../config/configStore.mjs';
import { settings } from '../../config/config.mjs';
import { ROOT } from '../../core/paths.mjs';
import { log } from '../../core/log.mjs';
import { readBody, send, needEngine } from '../httpKit.mjs';
import { AppError, ValidationError, ConflictError } from '../errors.mjs';
import { archiveCheck, archiveEntriesFromReport, minioArchiveProbe } from '../../engine/integrity.mjs';

// ===== T22④ 调度守护 API（补 T07 停止标志写入口）=====
// kv 键名与 backend-1 T07（--daemon 常驻模式）约定一致：
//   schedule:heartbeat —— daemon 每轮写入的时间戳心跳（GET 读不到返回 null 不报错，面板判「调度器存活」）；
//   schedule:stop      —— POST 写入当前时间戳，daemon 轮询自查到该标志后优雅退出（免 kill -9 留 interrupted）。
// 鉴权沿用 admin API 口径（router 默认 auth:'admin'，Bearer 会话）；T25③ 面板消费两接口。
const SCHEDULE_HEARTBEAT_KEY = 'schedule:heartbeat';
const SCHEDULE_STOP_KEY = 'schedule:stop';

// BP-14归档一致性校验入参上限：单次最多500个键、键长512——
//无上限时一次请求可让服务端对桶发起任意规模探测（放大成远端压测）。
const ARCHIVE_KEYS_MAX =500;
const ARCHIVE_KEY_LEN_MAX =512;

const TASK_TERMINAL = ['completed', 'failed', 'canceled'];
// finding #34：排空在跑执行体的硬上限。原 30s 纯等待（且每 500ms 轮询）——单个卡死目标可让维护请求
// 挂满 30s，期间前端无反馈、HTTP 连接被占。改为 10s 分段等待：超时后按「未完全排空」如实回报，
// 不假装成功（晚写产物由二次兜底清除覆盖）。
const DRAIN_TIMEOUT_MS = 10000;
// finding #32：产物目录枚举分页。原一次性 readdir 全量——产物目录可能含数十万文件，单次枚举即把
// 维护请求的内存与耗时打爆。改为每次最多处理 MAX_WIPE_ENTRIES 条，并如实回报是否截断。
const MAX_WIPE_ENTRIES = 5000;
// finding #33：产物目录白名单校验。任务行 output_dir 是 DB 值，被篡改/污染时可指向工作区外任意路径
// （如 C:\、$HOME），维护清除会递归 rm 之——越权删除即数据毁灭。仅允许位于项目工作区内的目录。
// P2 修复（2026-10-15 收口三轮）：原来 `r === ROOT` 也算合法，与 configStore 的 outputDir 工作区
// 约束（显式排除 ROOT 本身）语义漂移——若任务行 output_dir 被写成 ROOT，这里会对**整个项目根**
// 执行 rm -rf 递归删除（含 src/、docs/、tests/）。ROOT 本身永远不是合法的产物目录。
function isInsideWorkspace(dir) {
  try {
    const r = resolve(String(dir));
    if (r === ROOT) return false; // 项目根本身不是产物目录（与 configStore 口径对齐）
    return r.startsWith(ROOT + '/') || r.startsWith(ROOT + '\\');
  } catch { return false; }
}

// ===== finding #30：维护进行中标志（任务创建类路由据此拒绝，防「清除中建任务 → 产物立刻被清」）=====
let maintenanceActive = false;
export function isMaintenanceActive() { return maintenanceActive; }

export function register(add) {
  add('POST', '/api/maintenance/clear', async ctx => {
    // finding #30：并发维护互斥。原实现无锁——两次并行 clear 会各自遍历同一批 outDirs 删除，
    // 且第二次的 listTasks 可能读到第一次已清空的库，出现「清了但回报 wiped=N」的错乱账。
    if (maintenanceActive) throw new ConflictError('数据维护正在进行，请稍后重试');
    maintenanceActive = true;
    try {
      const body = await readBody(ctx.req);
      const cleared = {};
      if (body.config === true) {
        // B-07：resetConfig 纳入 configStore 串行链且成功提交后内部已触发 reload（settings 快照刷新），
        // 此处必须 await——persist 失败时响应应如实 500（内存与磁盘都未被改写），不能假装成功。
        // 保留 adminPasswordHash 与 adminPort 的语义不变（避免把操作者锁在门外）。
        await resetConfig(true);
        cleared.config = true;
      }
      if (body.tasks === true) {
        const manager = needEngine();
        // 0) 分页拉全量任务行（finding #32：原 limit:1000 硬上限会让 >1000 个任务的产物目录静默漏清），
        //    同时收集各自登记的产物目录（任务可能带独立 outputDir，不能只清全局目录）。
        //    行只拉一次：既用于目录收集，也用于协停筛选（原实现分两次 listTasks，期间库可能已变化）。
        const allTasks = [];
        for (;;) {
          const page = store.listTasks({ limit: 500, offset: allTasks.length }) || {};
          const rows = page.tasks || [];
          allTasks.push(...rows);
          if (rows.length < 500) break;
        }
        const outDirs = new Set([resolve(settings.outputDir)]);
        for (const t of allTasks) {
          // finding #33：仅收工作区内目录；越界路径记日志并跳过（绝不递归删除工作区外内容）
          try {
            const row = store.getTask(t.id);
            const od = row?.outputDir || row?.output_dir;
            if (od && isInsideWorkspace(od)) outDirs.add(resolve(String(od)));
            else if (od) log.warn(`数据维护跳过工作区外产物目录：${String(od).slice(0, 120)}`);
          } catch { /* 单个失败不阻断 */ }
        }
        // 1) 协停全部未终态任务（取消标志 + 通道协停检查点，秒级落定）
        // finding #31：Promise.allSettled 并行协停。原 for-await 串行——每个 cancel 内部含 DB 写 + 事件落库，
        // 数十个任务时维护请求要等数秒才能进入排空阶段。
        const active = allTasks.filter(t => !TASK_TERMINAL.includes(t.status));
        const results = await Promise.allSettled(active.map(t => manager.cancel(t.id)));
        const canceled = results.filter(r => r.status === 'fulfilled').length;
        const failed = results.length - canceled;
        if (failed > 0) log.warn(`数据维护：${failed} 个任务协停失败（将依赖排空与兜底清除）`);
        // 等待在跑执行体自然结束（协停后 finalize 仍会写产物目录/镜像，必须排空再清，否则清完又被写回）
        const t0 = Date.now();
        while (manager.inflight && manager.inflight.size > 0 && Date.now() - t0 < DRAIN_TIMEOUT_MS) {
          await new Promise(r => setTimeout(r, 500));
        }
        const drained = !(manager.inflight && manager.inflight.size > 0);
        if (!drained) log.warn(`数据维护：${DRAIN_TIMEOUT_MS}ms 排空超时，仍有 ${manager.inflight?.size ?? '?'} 个在跑目标，依赖二次兜底清除`);
        // 2) 清空任务/目标/事件表（保留 kv 迁移游标与账号矩阵）
        store.clearTaskData();
        // 3) 清空产物目录内容（目录本身保留；二次兜底清除协停收尾的晚写镜像/台账）
        const wipeOnce = async (dir) => {
          const ents = await readdir(dir).catch(() => []);
          let n = 0;
          let truncated = false;
          for (const ent of ents) {
            if (n >= MAX_WIPE_ENTRIES) { truncated = true; break; } // finding #32：单轮截断，剩余条目下一轮/下次维护处理
            await rm(join(dir, ent), { recursive: true, force: true }).catch(() => {});
            n++;
          }
          return { n, truncated, total: ents.length };
        };
        let wiped = 0;
        let anyTruncated = false;
        for (const dir of outDirs) {
          const r1 = await wipeOnce(dir);
          wiped += r1.n;
          if (r1.truncated) anyTruncated = true;
        }
        await new Promise(r => setTimeout(r, 800));
        for (const dir of outDirs) {
          const r2 = await wipeOnce(dir); // 二次兜底：清掉协停收尾的晚写
          wiped += r2.n;
          if (r2.truncated) anyTruncated = true;
        }
        // finding #35：如实回报清掉的敏感字段。原 cleared.tasks 只报 canceled/outputDirsWiped，
        // 操作者无法得知 llmApiKey/feishuCookies 是否随 resetConfig 被清（这两个是凭证级字段，
        // 「以为还在」比「知道没了」更危险）。仅在 config 清除分支有值，避免误导。
        const clearedFields = [];
        if (cleared.config) clearedFields.push('llmApiKey', 'feishuCookies');
        cleared.tasks = {
          canceled,
          ...(failed > 0 ? { cancelFailed: failed } : {}),
          drained,
          outputDirsWiped: outDirs.size,
          outputEntriesWiped: wiped,
          ...(anyTruncated ? { truncated: true, note: `单轮最多清除 ${MAX_WIPE_ENTRIES} 条，剩余条目请再次执行清除` } : {}),
          ...(clearedFields.length ? { sensitiveFieldsCleared: clearedFields } : {}),
        };
      }
      if (!cleared.config && !cleared.tasks) throw new ValidationError('未选择要清除的项目'); // 入参缺失 → 400（F-48 口径）
      log.warn(`数据维护：已清除 ${JSON.stringify(cleared)}`);
      send(ctx.res,200, { ok: true, cleared });
      } finally {
      maintenanceActive = false; //异常路径也释放锁（否则一次读体失败就永久锁死维护入口）
      }
      });

      // BP-14归档一致性校验（borrow:rclone check）：对远端 MinIO做「键存在/大小一致」探测，只读不写。
      //入参二选一：keys:string[]（显式对象键）或 report:{urls:[{key,size}]}（发布报告直传）。
      // MinIO未配置 → configured=false +全部 skipped（200，不算失败：没有远端不等于归档损坏）。
      //并发/超时/单条失败均内部消化：单条探测异常进 error分类，绝不500。
      add('POST', '/api/maintenance/archive-check', async ctx => {
      const body = await readBody(ctx.req);
      const fromReport = body.report && typeof body.report === 'object' ? archiveEntriesFromReport(body.report) : null;
      const rawKeys = Array.isArray(body.keys) ? body.keys : (fromReport || []);
      if (!rawKeys.length) throw new ValidationError('缺少待校验对象：请提供 keys数组或含 urls[]的 report');
      if (rawKeys.length > ARCHIVE_KEYS_MAX) throw new ValidationError(`单次最多校验 ${ARCHIVE_KEYS_MAX}个对象（实际 ${rawKeys.length}）`);
      const entries = [];
      for (const k of rawKeys) {
      const key = typeof k === 'string' ? k.trim() : String(k?.key ?? '').trim();
      if (!key) continue; //空键丢弃（不因一条坏数据整批400）
      if (key.length > ARCHIVE_KEY_LEN_MAX) throw new ValidationError(`对象键过长（>${ARCHIVE_KEY_LEN_MAX}字符）`);
      entries.push(typeof k === 'object' && k ? { ...k, key } : { key });
      }
      if (!entries.length) throw new ValidationError('缺少待校验对象：keys中无有效对象键');
      const mode = body.mode === 'size' ? 'size' : 'exists';
      const { probe, reason } = await minioArchiveProbe({ mode });
      const report = await archiveCheck({ entries, probe, mode, reason });
      log[report.ok ? 'ok' : 'warn'](report.summary); //摘要入服务端日志（不含凭据/完整签名 URL）
      send(ctx.res,200, report);
      });

      // T22④：调度心跳读取（面板判「调度器存活/最后活动」）。读不到（未配置 daemon / 键缺失 / 库抖动）
      // 一律回 null 不报错——「没有心跳」是正常状态不是错误。
      add('GET', '/api/schedule/heartbeat', async ctx => {
        let heartbeat = null;
        try { heartbeat = store.kvGet(SCHEDULE_HEARTBEAT_KEY, null) ?? null; } catch { heartbeat = null; }
        send(ctx.res, 200, { ok: true, heartbeat });
      });

      // T22④：调度停止标志写入（daemon 轮询自查该标志后优雅退出；对齐 queue.mjs lease/stop 语义）。
      // 值=写入时刻的时间戳（T07 约定形态）；写失败如实 500（停止失败静默会让 daemon 永不退出）。
      add('POST', '/api/schedule/stop', async ctx => {
        const stopAt = Date.now();
        try { store.kvSet(SCHEDULE_STOP_KEY, stopAt); } catch (e) {
          log.err(`调度停止标志写入失败（schedule:stop）：${e?.message || e}`);
          throw new AppError('InternalError', '调度停止标志写入失败：请检查 data/ 目录与数据库状态');
        }
        log.warn(`调度停止标志已写入（schedule:stop @ ${new Date(stopAt).toISOString()}）：常驻调度进程将在下轮轮询后优雅退出`);
        send(ctx.res, 200, { ok: true, stopAt });
      });
      }

