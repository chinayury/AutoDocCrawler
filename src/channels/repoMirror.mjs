// 通道③ 仓库镜像（方法论 A 通道：官方文档源码仓库 → 字节级保真）
// 无 git 环境 → 用 codeload tarball API 下载 + tar 解包。copy 而非 move（避免方法论 3.③#12 幂等缺陷）
// StageAdapter 阶段化（§4.5/§4.6，下载类通道=复合阶段）：plan（tarball 下载 ctx.http.binary + 解包 _src +
// walkMd + 分组 → kind='file' units）→ storeToc → prepare（exists 跳过保留；bulk.ledgerWipe=true 忽略账本）→
// download（readFile）→ convert（恒等转换）→ store（copyFile 覆盖，自计 files/bytes）→ record（repo 现状无账本
// no-op）→ finalize。tarball 下载经 ctx.http 内置 params.retries 次指数退避（CLI 默认 retries=2 → 共 3 次尝试，
// 与现状 repoMirror 3 次退避语义对齐，间隔由 §10.4 retryBaseMs 决定）。
import { join, basename, relative } from 'node:path';
import { mkdir, writeFile, readFile, stat, copyFile, rm } from 'node:fs/promises';
import * as tar from 'tar';
import { log } from '../core/log.mjs';
import { newManifest, bump, addFailure } from '../core/manifest.mjs';
import { scanSecrets, describeHits } from '../core/secrets.mjs';
import { assertPublicUrl, cookieHeaderForUrl } from '../crawler/httpInfra.mjs';
import { resolveDefaultBranch } from '../crawler/recon.mjs';
import {
  writeTocDoc, walkMd, walkMdRoots, topEntries, archiveRoots, exists, chapterFileName, forcePass,
  runStageAdapter, stOf, statsAccessor, siteNameFromSd, sdOfRunOpts, cliEmit,
} from './base.mjs';

// ===== [plan] tarball 下载+解包+分组（复合阶段；下载统一经 ctx.http.binary——禁走 get 文本解码 §4.5）=====
export async function plan(ctx) {
  const st = stOf(ctx);
  const repo = ctx.decision?.repo || {};
  const url = repo.tarballUrl;
  if (!url) throw new Error('repo.tarballUrl 缺失（LLM 决策缺字段，或 URL 被安全策略移除）');
  await assertPublicUrl(url); // F-02 采集侧闸门：binary 走引擎裸 fetch，通道入口先过 SSRF 校验（C-5）
  log.step(`Repo 镜像通道：${url}`);
  // PlanCtx 不带路径（§4.5）；siteDir 由 run() 暂存的 opts 推导（公式与 pipeline.createRunCtx 的 ctx.sd 一致）
  const sd = sdOfRunOpts();
  await mkdir(sd, { recursive: true });
  const tmpTar = join(sd, '_src.tar.gz');

  let buf;
  try {
    const cookieHeader = await cookieHeaderForUrl(url); // F-08：按域名后缀匹配启用账号携带登录态（私有仓库镜像场景）
    const r = await ctx.http.binary(url, { accept: '*/*', cookieHeader });
    buf = r.buffer;
  } catch (e) {
    throw new Error(`tarball 下载失败（已重试）：${e?.message || e}`);
  }
  await writeFile(tmpTar, buf);
  st.source = repo.repoUrl;

  const extractDir = join(sd, '_src');
  // F-23：解包前清空旧目录——重跑（refetch/forceAll/换版本）时上游已删除文件的陈旧副本不再混入 units
  await rm(extractDir, { recursive: true, force: true });
  await mkdir(extractDir, { recursive: true });
  await tar.x({ file: tmpTar, cwd: extractDir });
  await rm(tmpTar, { force: true });
  // A4 安全加固：_src 是「完整解包内容」（含 .md 之外的全部文件：.env、配置、私钥等），
  // 产物 tar.gz 直链打包整个站点目录，留着它等于把原始仓库随 24h 直链分发——登记后由
  // runStages 的 finally 统一清理（异常/协停路径同样清理）
  if (Array.isArray(ctx.tempDirs)) ctx.tempDirs.push(extractDir);
  // A-03：归档根遍历修正（与 kbDownload 同款）——原实现只取第一个非点顶层条目：多顶层目录 tar.gz
  // 其余顶层 .md 全部静默丢失；扁平包（首个条目即文件）时 walkMd(文件) 在 readdir 处 ENOTDIR 被
  // walkMd 的空 catch 吞成 0 产出。现按 archiveRoots 统一：单可见顶层目录维持旧相对基准（栏目名
  // 逐字不变），其余形态整体遍历（文件与目录都收集）。
  const { roots, relBase } = archiveRoots(await topEntries(extractDir));
  const root = relBase || extractDir;
  const mdFiles = await walkMdRoots(roots);
  log.ok(`仓库镜像检出 ${mdFiles.length} 个 .md（字节级保真）`);

  // 按一级目录分栏目
  // T15②：LLM 决策缺 repo.branch 时回落真实默认分支（git smart-HTTP symref 探测，detectRepo 同口径）
  // 或 'main'——不再拼 /blob/undefined/ 坏溯源链接（章节 front-matter 与 00_栏目目录.md 的源链接）。
  let branch = String(repo.branch || '').trim();
  if (!branch) {
    try { branch = (await resolveDefaultBranch(repo.repoUrl)) || 'main'; } catch { branch = 'main'; }
    if (branch !== 'main') log.info(`repo.branch 缺失，探测默认分支 → ${branch}`);
    else log.dim('repo.branch 缺失，回落 main');
  }
  const groups = new Map();
  for (const f of mdFiles) {
    const rel = relative(root, f).replace(/\\/g, '/');
    const segs = rel.split('/');
    const sec = segs.length > 1 ? segs[0] : '根目录';
    if (!groups.has(sec)) groups.set(sec, []);
    groups.get(sec).push({ name: basename(f, '.md'), url: `${repo.repoUrl}/blob/${branch}/${rel}`, abs: f, rel });
  }
  const sections = [];
  const units = [];
  let seq = 0;
  let si = 0;
  for (const [name, list] of groups) {
    si++;
    const chapters = list.sort((a, b) => a.rel.localeCompare(b.rel)).map(f => ({ name: f.name, url: f.url }));
    sections.push({ name, url: repo.repoUrl, chapters });
    list.forEach((f, ci) => units.push({
      key: `${si}:${ci + 1}:${f.url || f.name}`,
      seq: seq++,
      sectionIdx: si, chapterIdx: ci + 1,
      sectionName: name, name: f.name, url: f.url,
      kind: 'file', abs: f.abs,
    }));
  }
  st.chapTotal = units.length;
  st.chapN = units.length;
  st.sectionCount = sections.length;
  return { source: repo.repoUrl, sections, units, bulk: { ledgerWipe: true } };
}

// ===== [storeToc] 00_栏目目录.md 唯一写入方 =====
export async function storeToc(plan, ctx) {
  return writeTocDoc(ctx.sd, {
    siteName: ctx.siteName || siteNameFromSd(ctx.sd),
    source: plan.source,
    channel: 'repo',
    sections: plan.sections,
    fetchedAt: ctx.fetchedAt,
  });
}

// ===== [prepare] exists 跳过保留（现状 repoMirror.mjs:68 静默跳过，仅计数——计数由驱动负责）；账本豁免 =====
export async function prepare(unit, ctx) {
  const sdir = ctx.sdirOf(unit.sectionIdx, unit.sectionName);
  const dest = join(sdir, chapterFileName(unit.sectionIdx, unit.chapterIdx, unit.name));
  if (!forcePass(unit, ctx) && await exists(dest)) return { action: 'skip', reason: 'exists' };
  return { action: 'run' };
}

// ===== [download] file→readFile（store 侧 copyFile 字节保真，不经转换）=====
export async function download(unit, ctx) {
  const content = await readFile(unit.abs, 'utf8');
  // A4 安全加固：落盘前扫凭据形态。_src 已在 runStages finally 清理，但仓库里的 .md 本身可能带
  // 真实密钥（README 示例、运维文档），仍会随产物包分发。命中即抛错——按 pipeline 契约「通道阶段
  // 实现失败必须 throw」，由驱动计 failures 并发事件，本函数不自行吞错计数。
  if (ctx?.params?.secretsScan !== false) {
    const hits = scanSecrets(content);
    if (hits.length) {
      throw new Error(`内容含疑似凭据形态，已拒收（${describeHits(hits)}）；如为误报可设任务参数 secretsScan=false 后重试`);
    }
  }
  return { kind: 'text', content };
}

// ===== [convert] 恒等转换 =====
export async function convert(unit, raw) {
  return { title: unit.name, markdown: raw.content || '', images: [] };
}

// ===== [store] copy（非 move，幂等安全）；files/bytes 自计 =====
export async function store(unit, doc, ctx) {
  const st = stOf(ctx);
  const sdir = ctx.sdirOf(unit.sectionIdx, unit.sectionName);
  const cf = chapterFileName(unit.sectionIdx, unit.chapterIdx, unit.name);
  await mkdir(sdir, { recursive: true });
  const dest = join(sdir, cf);
  await copyFile(unit.abs, dest);
  const bytes = (await stat(dest)).size;
  st.files++;
  st.bytes += bytes;
  return { path: dest, bytes };
}

// ===== [record] repo 现状无 URL 账本，保持不写 =====
export async function record() { /* no-op（§4.6 repo 行：ledgerWipe） */ }

// ===== [stats] 活对象访问器 =====
export function stats() {
  return statsAccessor();
}

// ===== [finalize] 台账 =====
export function finalize(ctx) {
  const st = stOf(ctx);
  const m = newManifest({
    site: ctx.siteName || siteNameFromSd(ctx.sd),
    source: st.source,
    channel: 'repo',
  });
  for (const fu of st.failedUnits) addFailure(m, fu.url, fu.reason);
  const result = bump(m, {
    sections: st.sectionCount ?? 0,
    chapters: st.chapN || st.chapTotal,
    files: st.files,
    bytes: st.bytes,
    failures: st.failures,
  });
  result.stats = {
    skippedByUrl: st.skippedByUrl, skippedExists: st.skippedExists,
    chapN: st.chapN || st.chapTotal, chapTotal: st.chapTotal,
  };
  return result;
}

// ===== 通道导出（§4.6）：stageAdapter 单例 + run 委托引擎驱动 =====
export const stageAdapter = { channel: 'repo', plan, storeToc, prepare, download, convert, store, record, stats, finalize };

export async function run(opts = {}) {
  return runStageAdapter(stageAdapter, opts.emit ? opts : { ...opts, emit: cliEmit });
}
