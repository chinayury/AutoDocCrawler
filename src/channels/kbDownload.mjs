// 通道② 知识库下载（用户需求：若目标站提供知识库下载，直接从知识库下载文档内容，跳过爬取）
// 下载 zip/pdf/tar.gz/epub → 落盘为知识库件；tar.gz 解包提取 .md；zip/pdf 直接归档（不做 PDF→MD 转换，避免重依赖）
// StageAdapter 阶段化（§4.5/§4.6，下载类通道=复合阶段）：plan（归档下载 ctx.http.binary + 解包 _kb + walkMd + 分组
// → kind='file' units；zip/pdf/epub → 单 inline 说明件）→ storeToc → prepare（bulk.ledgerWipe=true：不查账本不跳过，
// 归档本体每次覆盖下载——语义冻结）→ download（file→readFile / inline→raw）→ convert（恒等转换）→
// store（写 .md，自计 files；bytes 只计归档本体——现状口径）→ record（kb 现状无 URL 账本，no-op）→ finalize。
// 注：归档本体写盘发生在 plan（§4.6 kb 行明确"下载归档+解包+walkMd+分组"在 plan；"禁止写业务产物"约束
// 针对章节 .md 提前落盘，归档/_kb/_src 属 bulk 临时与自描述件）。
import { join, basename, relative } from 'node:path';
import { mkdir, writeFile, readFile, stat, rm } from 'node:fs/promises';
import * as tar from 'tar';
import { log } from '../core/log.mjs';
import { newManifest, bump, addFailure } from '../core/manifest.mjs';
import { fm } from '../core/naming.mjs';
import { scanSecrets, describeHits } from '../core/secrets.mjs';
import { assertPublicUrl, cookieHeaderForUrl } from '../crawler/httpInfra.mjs';
import {
  writeTocDoc, writeChapter, walkMd, walkMdRoots, topEntries, archiveRoots, chapterFileName,
  runStageAdapter, stOf, statsAccessor, siteNameFromSd, sdOfRunOpts, cliEmit,
} from './base.mjs';

// A-11：归档扩展名白名单（LLM 产出的 kb.ext 未校验直接拼 `知识库.${ext}`，含 / 或 Windows 非法字符
// 会致 writeFile 失败且诊断极差）。合法值之外一律回落 'bin' 并 log.warn 留痕。
const KB_EXT_WHITELIST = ['zip', 'tar.gz', 'tgz', 'pdf', 'epub', 'bin'];

// ===== T15③：tar 解压放大防护（borrow:解压上限语义）=====
// 远端 tar 归档的下载体积合法不代表解压结果合法（高压缩比 bomb / 海量空文件可撑爆磁盘与内存队列）。
// tar.x 传 filter 回调做条目计数与累计解压字节上限——超限条目（filter 返回 false）直接跳过不落盘，
// 解包结束后按通道失败语义抛错（pipeline 契约：通道阶段失败必须 throw，由驱动计 failures）。
// 注：不用 onentry 内 throw——tar v7 的 onentry 异常会作为流 error 事件逸出（promise 不接管），
// 直接触发 unhandled error 崩溃；filter 是官方提供的逐条目放行/跳过闸位。
// 默认 10 万条 / 1GB——远高于正常文档归档，不影响常规站点。limits 可注入（导出仅供单测：小上限验证超限路径）。
export const TAR_MAX_ENTRIES = 100000;
export const TAR_MAX_BYTES = 1024 * 1024 * 1024;
export async function extractTarWithLimits(archivePath, cwd, { maxEntries = TAR_MAX_ENTRIES, maxBytes = TAR_MAX_BYTES } = {}) {
  let entries = 0;
  let bytes = 0;
  let overflow = null;
  await tar.x({
    file: archivePath,
    cwd,
    filter: (path, stat) => {
      entries++;
      bytes += Math.max(0, Number(stat?.size) || 0); // size 取 tar 头声明值（累计解压字节近似，读满才精确）
      if (entries > maxEntries) {
        overflow ??= new Error(`tar 归档解包中止：条目数超过上限 ${maxEntries}（解压放大防护）`);
        return false; // 超限条目跳过不落盘（磁盘占用封顶在上限内）
      }
      if (bytes > maxBytes) {
        overflow ??= new Error(`tar 归档解包中止：累计解压字节超过上限 ${maxBytes}（解压放大防护）`);
        return false;
      }
      return true;
    },
  });
  if (overflow) throw overflow;
  return { entries, bytes };
}

// 解析归档扩展名（导出仅供单测）：kb.ext 显式给出 → 白名单校验，非法回落 'bin'（warn）；
// 未给出 → 保留旧回退序：URL 末段正则（.zip/.tar.gz/.tgz/.pdf/.epub）→ 'bin'。
export function resolveKbExt(rawExt, url) {
  const raw = rawExt == null ? '' : String(rawExt).trim().toLowerCase();
  if (raw) {
    if (KB_EXT_WHITELIST.includes(raw)) return raw;
    log.warn(`kb.ext 非法（${JSON.stringify(raw).slice(0, 60)}），回落 'bin'（合法值：${KB_EXT_WHITELIST.join('/')}）`);
    return 'bin';
  }
  const m = String(url || '').match(/\.(zip|tar\.gz|tgz|pdf|epub)$/i);
  return m ? m[1].toLowerCase() : 'bin';
}

// ===== [plan] 归档下载+解包+分组（复合阶段；归档下载统一经 ctx.http.binary——禁走 get 文本解码 §4.5）=====
export async function plan(ctx) {
  const st = stOf(ctx);
  const kb = ctx.decision?.kb || {};
  const url = kb.url;
  if (!url) throw new Error('kb.url 缺失（LLM 决策缺字段，或 URL 被安全策略移除）');
  await assertPublicUrl(url); // F-02 采集侧闸门：binary 走引擎裸 fetch，通道入口先过 SSRF 校验（C-5）
  const ext = resolveKbExt(kb.ext, url); // A-11：白名单校验（非法回落 bin 并 warn）
  log.step(`知识库下载通道：${url} (${ext})`);
  // PlanCtx 不带路径（§4.5）；siteDir 由 run() 暂存的 opts 推导（公式与 pipeline.createRunCtx 的 ctx.sd 一致）
  const sd = sdOfRunOpts();
  await mkdir(sd, { recursive: true });
  const archiveName = `知识库.${ext}`;
  const archivePath = join(sd, archiveName);

  let buf;
  try {
    const cookieHeader = await cookieHeaderForUrl(url); // F-08：按域名后缀匹配启用账号携带登录态
    const r = await ctx.http.binary(url, { accept: '*/*', cookieHeader });
    buf = r.buffer;
  } catch (e) {
    throw new Error(`知识库下载失败 ${e?.status ? `HTTP ${e.status}：` : `：${e?.message || e}`}`);
  }
  await writeFile(archivePath, buf);
  st.archiveBytes = buf.length;
  st.source = url;

  const sections = [];
  const units = [];
  let seq = 0;
  if (ext === 'tar.gz' || ext === 'tgz') {
    const extractDir = join(sd, '_kb');
    // F-23：解包前清空旧目录——重跑（refetch/forceAll/换版本）时上游已删除文件的陈旧副本不再混入 units
    await rm(extractDir, { recursive: true, force: true });
    await mkdir(extractDir, { recursive: true });
    await extractTarWithLimits(archivePath, extractDir); // T15③：条目/字节上限（超限抛错=通道失败）
    // A4 安全加固：_kb 与归档本体同属「完整解包内容」（含 .md 之外的全部文件），产物 tar.gz 直链
    // 打包整个站点目录，留着等于把原始归档随 24h 直链分发——登记后由 runStages 的 finally 统一清理。
    // 注：仅 tar 分支登记归档本体；zip/pdf/epub 分支的归档即交付件本身（章节说明件引用 ./知识库.zip），
    // 删掉会破坏产物自描述，故不登记。
    if (Array.isArray(ctx.tempDirs)) { ctx.tempDirs.push(extractDir, archivePath); }
    // A-03：归档根遍历修正——原实现 `(await readdir(extractDir)).find(n=>!n.startsWith('.'))` 只取
    // 第一个非点顶层条目：多顶层目录 tar.gz 其余顶层 .md 全部静默丢失；扁平包（首个条目即文件）时
    // walkMd(文件) 在 readdir 处 ENOTDIR 被 walkMd 的空 catch 吞成 0 产出。现按 archiveRoots 统一：
    // 单可见顶层目录维持旧相对基准（栏目名逐字不变），其余形态整体遍历（文件与目录都收集）。
    const { roots, relBase } = archiveRoots(await topEntries(extractDir));
    const baseDir = relBase || extractDir;
    const mdFiles = await walkMdRoots(roots);
    log.ok(`知识库解包检出 ${mdFiles.length} 个 .md`);
    const groups = new Map();
    for (const f of mdFiles) {
      const rel = relative(baseDir, f).replace(/\\/g, '/').replace(/^\.\//, '');
      const segs = rel.split('/');
      const sec = segs.length > 1 ? segs[0] : '知识库';
      if (!groups.has(sec)) groups.set(sec, []);
      groups.get(sec).push({ name: basename(f, '.md'), url, abs: f, rel });
    }
    let si = 0;
    for (const [name, list] of groups) {
      si++;
      list.sort((a, b) => a.rel.localeCompare(b.rel));
      sections.push({ name, url, chapters: list.map(f => ({ name: f.name, url })) });
      list.forEach((f, ci) => units.push({
        key: `${si}:${ci + 1}:${url || f.name}`,
        seq: seq++,
        sectionIdx: si, chapterIdx: ci + 1,
        sectionName: name, name: f.name, url,
        kind: 'file', abs: f.abs,
      }));
    }
  } else {
    // zip/pdf/epub：直接归档件 + 目录说明（现状 files=2/chapters=1 口径）
    const note = fm({ title: archiveName, source: url, channel: 'kb', fetchedAt: ctx.fetchedAt })
      + `# ${archiveName}\n\n> 知识库下载件（${ext}），原样落盘于 \`./${archiveName}\`。\n> 通道②跳过爬取流程，未做格式转换。\n`;
    sections.push({ name: '知识库下载件', url, chapters: [{ name: archiveName, url, downloaded: archivePath }] });
    units.push({
      key: `1:1:${url || archiveName}`,
      seq: seq++,
      sectionIdx: 1, chapterIdx: 1,
      sectionName: '知识库下载件', name: archiveName, url,
      kind: 'inline', raw: { content: note },
    });
  }
  st.chapTotal = units.length;
  st.chapN = units.length;
  st.sectionCount = sections.length;
  return { source: url, sections, units, bulk: { ledgerWipe: true } };
}

// ===== [storeToc] 00_栏目目录.md 唯一写入方 =====
export async function storeToc(plan, ctx) {
  return writeTocDoc(ctx.sd, {
    siteName: ctx.siteName || siteNameFromSd(ctx.sd),
    source: plan.source,
    channel: 'kb',
    sections: plan.sections,
    fetchedAt: ctx.fetchedAt,
  });
}

// ===== [prepare] ledgerWipe：恒 run（kb 现状每次覆盖写、不查账本不跳过，§4.6 语义冻结）=====
export async function prepare() {
  return { action: 'run' };
}

// ===== [download] file→readFile / inline→预载说明文本 =====
export async function download(unit, ctx) {
  if (unit.kind === 'inline') return { kind: 'text', content: unit.raw?.content || '' };
  const content = await readFile(unit.abs, 'utf8');
  // A4 安全加固：同 repoMirror——知识库解包出的 .md 也可能带真实凭据。inline 说明件由本通道自造，
  // 无需扫描。命中即抛错，由驱动计 failures（pipeline 契约：通道阶段失败必须 throw）。
  if (ctx?.params?.secretsScan !== false) {
    const hits = scanSecrets(content);
    if (hits.length) {
      throw new Error(`内容含疑似凭据形态，已拒收（${describeHits(hits)}）；如为误报可设任务参数 secretsScan=false 后重试`);
    }
  }
  return { kind: 'text', content };
}

// ===== [convert] 恒等转换（md=文件内容）=====
export async function convert(unit, raw) {
  return { title: unit.name, markdown: raw.content || '', images: [] };
}

// ===== [store] 写章节 .md（覆盖写）；files 自计；bytes 只计归档本体（现状 kbDownload.mjs:24 口径冻结）=====
export async function store(unit, doc, ctx) {
  const st = stOf(ctx);
  const sdir = ctx.sdirOf(unit.sectionIdx, unit.sectionName);
  const cf = chapterFileName(unit.sectionIdx, unit.chapterIdx, unit.name);
  await writeChapter(sdir, cf, {
    title: unit.name,
    markdown: doc.markdown,
    url: unit.url,
    channel: 'kb',
    fetchedAt: ctx.fetchedAt,
  });
  const p = join(sdir, cf);
  const bytes = (await stat(p)).size;
  st.files++;
  return { path: p, bytes }; // bytes 供 record/驱动参考；manifest.bytes 不累加章节件（冻结口径）
}

// ===== [record] kb 现状无 URL 账本（章节共用同一归档 URL），保持不写 =====
export async function record() { /* no-op（§4.6 kb 行：ledgerWipe，不记账本） */ }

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
    channel: 'kb',
  });
  for (const fu of st.failedUnits) addFailure(m, fu.url, fu.reason);
  const result = bump(m, {
    sections: st.sectionCount ?? 0,
    chapters: st.chapN || st.chapTotal, // 现状口径：chapters=实写章节数=units 数
    files: st.files + 1,                // +1 归档本体（现状 files 从 1 起步）
    bytes: st.archiveBytes ?? 0,        // 现状口径：仅归档字节
    failures: st.failures,
  });
  result.stats = {
    skippedByUrl: st.skippedByUrl, skippedExists: st.skippedExists,
    chapN: st.chapN || st.chapTotal, chapTotal: st.chapTotal,
    archiveBytes: st.archiveBytes ?? 0,
  };
  return result;
}

// ===== 通道导出（§4.6）：stageAdapter 单例 + run 委托引擎驱动 =====
export const stageAdapter = { channel: 'kb', plan, storeToc, prepare, download, convert, store, record, stats, finalize };

export async function run(opts = {}) {
  return runStageAdapter(stageAdapter, opts.emit ? opts : { ...opts, emit: cliEmit });
}
