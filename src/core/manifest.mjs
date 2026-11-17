// 进度台账 _manifest.json（方法论 1.6 / 5.③ 增量基础）
// schema: { site, version, source, channel, sections, chapters, files, bytes, failures, fetchedAt }
// additive（§4.8/§13.3）：newManifest 可选 stats 槽位。
// 既有导出签名与行为全部冻结；通道产物 _manifest.json 不走缓冲——阶段化 finalize 在内存合成、单次落盘。
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from './log.mjs';

// E3（质量审计）：JSON 台账原子写——与 configStore.persist 同口径（先写同目录临时文件再 rename）。
// 原来直接 writeFile，进程被杀时留下截断 JSON：integrity 能检出，但下载直链第三轨读 _task.json
// 取 token 时会静默失效。rename 在同一文件系统内是原子的，崩溃只会留下旧版或新版，不会有半写。
async function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {}); // 清理半成品临时文件，不留杂散
    throw e;
  }
}

// loadManifest 随 F-43 死代码清理删除（全仓零调用方：读盘方 engine/pipeline 与 orchestrator 均自建 manifest）。
// createManifestBuffer 同样删除：全仓零调用方——EventBuffer 的批量入库是 DB 侧自有实现，
// 任务 progress_json 节流由 manager 直接 writeFile，无一方经此原语（历史实现见 git/backup）。

export async function saveManifest(outDir, data) {
  await mkdir(outDir, { recursive: true });
  const file = join(outDir, '_manifest.json');
  await writeJsonAtomic(file, data);
  log.ok(`台账已写入 ${file}`);
}

// 初始化一个站点台账结构（additive：stats 可选槽位——finalize 阶段由通道写入摘要 §4.5/§9.2；
// 未传时不产出该键，存量/短路径 manifest 保持原形状）
// borrow:E5/A-21：layoutVersion=1 additive 槽位——产物布局演进标记（新 manifest 恒带，旧产物无该字段
// 不被新校验误报）；消费方按「无 layoutVersion = v0 旧布局」分支。
export function newManifest({ site, source, channel, version = 'unknown', stats } = {}) {
  const m = {
    site, version, source, channel,
    layoutVersion: 1,
    sections: 0, chapters: 0, files: 0, bytes: 0, failures: 0,
    failedUrls: [],
    fetchedAt: new Date().toISOString(),
  };
  if (stats !== undefined) m.stats = stats;
  return m;
}

export function bump(m, patch = {}) {
  return Object.assign(m, patch);
}

// T09：failedUrls 保留上限——大批量失败站点（整站 404、上万超时）的 _manifest.json 体积与失败数线性
// 膨胀到不可用（每条含 URL+ISO 时间戳）。超限后只累计 m.failures 与 m.truncatedFailures 计数，不再 push
// 明细；消费侧 integrity.buildRepairPlan 见 truncatedFailures>0 退化为 forceAll（不静默漏 URL）。
// 导出仅供单测（tests/unit-integrity-fidelity.mjs 同域验收与将来调参）。
export const FAILED_URLS_MAX = 500;

export function addFailure(m, url, reason) {
  if (!m) return;
  if (typeof m.failures !== 'number') m.failures = 0;
  m.failures += 1;
  if (!Array.isArray(m.failedUrls)) m.failedUrls = [];
  if (m.failedUrls.length < FAILED_URLS_MAX) m.failedUrls.push({ url, reason, at: new Date().toISOString() });
  else m.truncatedFailures = (Number(m.truncatedFailures) || 0) + 1;
}

// ===== 任务级元数据 _task.json（每个后台任务一个文件夹，跨重启可恢复展示）=====
export async function saveTaskMeta(taskDir, meta) {
  await mkdir(taskDir, { recursive: true });
  await writeJsonAtomic(join(taskDir, '_task.json'), meta); // E3：原子写，崩溃不留半写
}
export async function loadTaskMeta(taskDir) {
  try {
    const raw = await readFile(join(taskDir, '_task.json'), 'utf8');
    return JSON.parse(raw);
  } catch { return null; }
}

// 统计目录下文件数与字节数（验收用）
import { readdir, stat } from 'node:fs/promises';
export async function countDir(dir) {
  let files = 0, bytes = 0;
  async function walk(d) {
    const ents = await readdir(d, { withFileTypes: true });
    for (const e of ents) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else {
        const s = await stat(p);
        files++; bytes += s.size;
      }
    }
  }
  try { await walk(dir); } catch {}
  return { files, bytes };
}
