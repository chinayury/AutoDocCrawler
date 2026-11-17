// DB 行 → API 形状映射 + 磁盘视图 + 目标归并（F-13 拆分；arch-spec §3.1 views 段）
// 响应契约冻结（admin.html 渲染契约，仅增不删）：字段名/口径见 normTask/normTarget/summaryShape。
import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import * as store from '../db/store.mjs';
import { settings } from '../config/config.mjs';
import { getEngine } from './httpKit.mjs';

// ===== 行字段/JSON 兼容读取（① 的列名 snake/camel 双兼容）=====
// fld 与引擎内部 pk 回退语义不等价（fld：命中即返回，键缺失/undefined → null，HTTP 响应字段恒在），
// F-42 收敛对象仅为逐字相同副本——二者入 contract 前在此保持各自唯一实现，禁止互相替换。
export const fld = (o, c, s) => { const v = o[c] !== undefined ? o[c] : o[s ?? c]; return v === undefined ? null : v; };
export const jparse = (v, fb = null) => { if (v == null) return fb; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return fb; } };

export function normTask(t) {
  if (!t) return null;
  return {
    id: fld(t, 'id'), name: fld(t, 'name'), status: fld(t, 'status'), mode: fld(t, 'mode'),
    priority: fld(t, 'priority') ?? 0,
    params: jparse(fld(t, 'params', 'params_json'), {}), progress: jparse(fld(t, 'progress', 'progress_json'), {}),
    summary: jparse(fld(t, 'summary', 'summary_json'), {}), error: fld(t, 'error'),
    outputDir: fld(t, 'outputDir', 'output_dir'),
    downloadToken: fld(t, 'downloadToken', 'download_token'),
    startedAt: fld(t, 'startedAt', 'started_at'), finishedAt: fld(t, 'finishedAt', 'finished_at'),
    createdAt: fld(t, 'createdAt', 'created_at'), updatedAt: fld(t, 'updatedAt', 'updated_at'),
  };
}
export function normTarget(g) {
  if (!g) return null;
  const result = jparse(fld(g, 'result', 'result_json'));
  return {
    id: fld(g, 'id'), taskId: fld(g, 'taskId', 'task_id'), seq: fld(g, 'seq'),
    type: fld(g, 'type'), target: fld(g, 'target'), siteName: fld(g, 'siteName', 'site_name'),
    status: fld(g, 'status'), attempt: fld(g, 'attempt') ?? 0,
    maxAttempts: fld(g, 'maxAttempts', 'max_attempts') ?? 3,
    channel: fld(g, 'channel'), strategy: fld(g, 'strategy'),
    outputDir: fld(g, 'outputDir', 'output_dir'), result,
    integrity: jparse(fld(g, 'integrity', 'integrity_json')), // 校验结果（完整性报告）
    error: fld(g, 'error'),
    finishedAt: result?.fetchedAt ?? null, // 目标级完成标记（manifest.fetchedAt；供"不重复执行"断言）
    createdAt: fld(g, 'createdAt', 'created_at'), updatedAt: fld(g, 'updatedAt', 'updated_at'),
  };
}
// summary 字段名/口径冻结（admin.html 渲染契约）
export function summaryShape(s = {}) {
  return {
    sections: s.sections ?? 0, chapters: s.chapters ?? 0, files: s.files ?? 0,
    bytes: s.bytes ?? 0, failures: s.failures ?? 0, channel: s.channel || '',
  };
}

// 旧路由 status 词表映射（admin.html 只认 done/error/running；新路由输出 DB 原值不受此表约束）。
// 注意：此表会把 interrupted/canceled 折叠为 error、queued 折叠为 running —— 仅服务于旧兼容路径；
// 前端展示词表已迁移至 admin.html 的 statusBadge（DB 原值：interrupted=已中断、canceled=已取消、queued=待执行），
// 任何新消费方请直接使用 dbStatus 原值，勿再依赖 mapped status。
export const STATUS_MAP = { queued: 'running', running: 'running', interrupted: 'error', completed: 'done', failed: 'error', canceled: 'error' };
export const mapStatus = s => STATUS_MAP[s] || s;
export const OLD_TO_RAW = { running: ['queued', 'running'], done: ['completed'], error: ['failed', 'canceled', 'interrupted'] };

// C-1 / 过渡轮询命中行 → 统一创建句柄（POST /api/tasks 与 /api/crawl 响应组装用）
export function taskRef(r) {
  if (!r) return null;
  return { id: r.taskId ?? r.id ?? null, downloadToken: r.downloadToken ?? null, name: r.name ?? null };
}

// 列表页排序（F-27 下推后的归并序）：与 store.listTasks 的 ORDER BY created_at DESC, id DESC 同口径
export const byRecency = (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || String(b.id ?? '').localeCompare(String(a.id ?? ''));

// ===== 输出目录树 =====
// finding #40：产物树遍历的两个硬约束——
//   ① 符号链接一律跳过：软链可指向工作区外（或指向自身成环），readdir withFileTypes 报 isSymbolicLink，
//      跟进即越出 outputDir 读任意目录并（经由 stat）触达敏感文件，递归软链还会把遍历拖死。
//   ② 条目数上限 MAX_TREE_ENTRIES：无上限时一个含数十万文件的产物目录会把整个树对象灌进内存并
//      序列化成巨型 JSON（管理后台直接 OOM/无响应）。超限即截断并如实回报。
// finding #41：可选 scope 参数（相对 outputDir 的子路径）——原只能扫根目录，想看某个任务产物必须全量拉取；
// 传入值经 resolve + 前缀校验，越界（../ 逃逸/绝对路径）按不存在处理（返回空树）。
const MAX_TREE_ENTRIES = 20000;
export async function tree(dir, scope = '') {
  const out = [];
  let truncated = false;
  // P2 修复（2026-10-15 收口三轮）：dir 为空/非字符串时必须早退。Node 的 resolve('') 语义是「进程
  // cwd」，于是任务行 output_dir='' 的窗口（manager 先建后回填，崩溃落在 insert 与 mkdir 之间即永久
  // 空值）或目标行 output_dir=null（插入为 null、稍后才回填，详情轮询与创建竞态可命中）会把**整个
  // 项目目录树**当「产物树」返回（上限 2 万条，仅跳过点文件）——既违背产物树契约，也把源码结构泄露给
  // 任何能调 /api/output 的会话。空值语义是「该任务还没有产物」，不是「扫当前目录」。
  if (!dir || typeof dir !== 'string') return out;
  const root = resolve(dir);
  let base = root;
  if (scope) {
    const s = resolve(root, String(scope));
    // 越界 scope（../ 逃逸/工作区外绝对路径）→ 空数组（调用方按「无产物」渲染，不触达目标目录）
    if (s !== root && !s.startsWith(root + '/') && !s.startsWith(root + '\\')) return out;
    base = s;
  }
  async function walk(d, prefix) {
    if (out.length >= MAX_TREE_ENTRIES) { truncated = true; return; }
    let ents;
    try { ents = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (out.length >= MAX_TREE_ENTRIES) { truncated = true; return; }
      const p = join(d, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.name.startsWith('.')) continue;
      if (e.isSymbolicLink()) continue; // finding #40①：软链不跟进（越出 outputDir / 递归成环）
      if (e.isDirectory()) { out.push({ name: rel, type: 'dir' }); await walk(p, rel); }
      else { const s = await stat(p).catch(() => null); out.push({ name: rel, type: 'file', size: s?.size || 0 }); }
    }
  }
  await walk(base, '');
  // 保持返回数组的向后兼容（既有调用方 `const files = await tree(dir)` 直接当数组用）：
  // 附加 truncated 标记为非枚举属性，不影响 JSON 序列化与 length 语义。
  if (truncated) Object.defineProperty(out, 'truncated', { value: true, enumerable: false, configurable: true });
  return out;
}

// 根据任务 id 定位任务目录（存量兜底：文件夹名形如 <id>_<name>；DB 行 output_dir 优先）
export async function findTaskDir(id) {
  const out = resolve(settings.outputDir);
  let ents;
  try { ents = await readdir(out, { withFileTypes: true }); } catch { return null; }
  for (const e of ents) {
    if (e.isDirectory() && e.name.startsWith(id + '_')) return join(out, e.name);
  }
  return null;
}

// getTask 的不抛变体（store.getTask 对不存在的行返回 undefined；DB 抖动/异常视同不存在，由调用方转 404）
export function getTaskOrNull(id) {
  try { return store.getTask(id) || null; } catch { return null; }
}

// ===== 目标视图：轻量行 + manager 内存合成 skipped 条目归并（D-01：列表口径与详情一致）=====
export function listTargetsLite(taskId) {
  try {
    return (store.listTargets(taskId) || []).map(g => {
      const n = normTarget(g);
      return { id: n.id, seq: n.seq, type: n.type, target: n.target, status: n.status };
    });
  } catch { return []; }
}
export async function listTargetsLiteMerged(taskId) {
  const rows = listTargetsLite(taskId);
  // D-01 契约对齐：合成 skipped 条目须透传 conflictTaskId/error（与详情接口 mergedTargets/syntheticToTarget 同口径）——
  // 消费方需要这两个字段判断 skipped 目标是否可经重抓恢复（admin.html renderTargetRow 的 canRefetch 判据）
  const synth = (await listSyntheticTargetsSafe(taskId)).map(s => {
    const cid = s?.conflictTaskId ?? null;
    return {
      id: s?.id ?? null, seq: s?.seq ?? null, type: s?.type ?? null,
      target: s?.target ?? null, status: s?.status || 'skipped',
      error: s?.error ?? null,
      ...(cid ? { conflictTaskId: cid } : {}),
    };
  });
  if (!synth.length) return rows;
  return [...rows, ...synth].sort((a, b) => seqKey(a.seq) - seqKey(b.seq));
}

// 撞键目标（skipped）附 conflictTaskId：经 findInFlightDedup 反查未终态实例所属任务
function conflictTaskIdOf(g) {
  try {
    const key = fld(g, 'dedupKey', 'dedup_key');
    if (!key) return undefined;
    const c = store.findInFlightDedup(key);
    const cid = c ? fld(c, 'taskId', 'task_id') : null;
    return cid && cid !== fld(g, 'taskId', 'task_id') ? cid : undefined;
  } catch { return undefined; }
}
// DB skipped 行（存量防御）附 conflictTaskId：normTarget 已剥离 dedupKey，反查须用原始行
export function targetWithConflict(g, n) {
  if (n.status !== 'skipped') return n;
  const cid = conflictTaskIdOf(g);
  return cid ? { ...n, conflictTaskId: cid } : n;
}

// ===== D-01：manager 内存合成 skipped 目标合并进响应（无 DB 行，重启丢失属已知限制，不持久化）=====
// 钉死契约（manager 实例方法）：listSyntheticTargets(taskId) → 数组，每条 { seq, type, target, status:'skipped', conflictTaskId, error }。
// F-44：删除「新旧命名兼容」假兼容（同名数组退化循环 + 模块级探测永不可达分支）——直接消费钉死契约，缺席/异常空数组降级。
export async function listSyntheticTargetsSafe(taskId) {
  const m = getEngine()?.manager;
  if (!m || typeof m.listSyntheticTargets !== 'function') return [];
  try {
    const arr = await m.listSyntheticTargets(taskId);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
export const seqKey = v => { const n = Number(v); return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER; };
// 合成条目 → normTarget 兼容形状（缺省字段补 null；skipped 附 conflictTaskId，响应契约仅增不删）
export function syntheticToTarget(s, taskId) {
  const cid = s?.conflictTaskId ?? null; // 契约字段（F-44：删除同键自并的假兼容写法）
  return {
    id: s?.id ?? null, taskId: s?.taskId ?? taskId, seq: s?.seq ?? null,
    type: s?.type ?? null, target: s?.target ?? null, siteName: s?.siteName ?? null,
    status: s?.status || 'skipped', attempt: 0, maxAttempts: null,
    channel: null, strategy: null, outputDir: null, result: null, integrity: null,
    error: s?.error ?? null, finishedAt: null, createdAt: null, updatedAt: null,
    ...(cid ? { conflictTaskId: cid } : {}),
  };
}
// DB 目标行（listTargets 本就 ORDER BY seq）与合成 skipped 条目按 seq 归并（seq 缺失稳定排尾）
export async function mergedTargets(taskId, dbRows) {
  const synth = (await listSyntheticTargetsSafe(taskId)).map(s => syntheticToTarget(s, taskId));
  if (!synth.length) return dbRows;
  return [...dbRows, ...synth].sort((a, b) => seqKey(a.seq) - seqKey(b.seq));
}

// 目标收敛等待（F-05 配套）：目标行/合成条目异步落库，任务行先于二者可见。「DB 行 + 合成条目」总数达预期，
// 或连续两轮不再增长（manager 会合并重复目标，终数可少于预期）即返回；超时按现状返回，不阻塞创建主流程。
// C-1 已交付：create 落库即含目标行 → 首轮读数达标即零等待直返；此处仅作防御性收敛。
export async function settleTargets(taskId, expected, { timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let prev = -1;
  for (;;) {
    let n = 0;
    try { n = (store.listTargets(taskId) || []).length + (await listSyntheticTargetsSafe(taskId)).length; } catch { return; }
    if ((expected > 0 && n >= expected) || (n > 0 && n === prev)) return;
    prev = n;
    if (Date.now() >= deadline) return;
    await new Promise(r => setTimeout(r, 50));
  }
}
