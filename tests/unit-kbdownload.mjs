// kbDownload / repoMirror 归档根遍历与扩展名白名单单测（A-03 + A-11）
//   A-03：三类归档形态——单包裹目录（github codeload <repo>-<branch>/ 形态）、多顶层目录、扁平包
//     （首个顶层条目即 .md 文件）——断言 mdFiles 数量与内容；多顶层目录不再静默丢失其余顶层 .md，
//     扁平包不再因 walkMd(文件) ENOTDIR 被空 catch 吞成 0 产出。
//   A-11：resolveKbExt 白名单——'../x'、'exe' 回落 'bin' 且 log.warn；合法 ext 不受影响；
//     缺省时保留 URL 正则回退序。
// 零外网（归档本地构造、binary 由桩返回字节）；不触 DB（setAccountResolver 注入空解析）。
// 运行：node tests/unit-kbdownload.mjs；任一断言失败即以非零码退出。
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as tar from 'tar';
import { setAccountResolver } from '../src/crawler/httpInfra.mjs';
import { subscribe } from '../src/core/log.mjs';
import { withRunScope, newStageStats } from '../src/channels/base.mjs';
import { plan as kbPlan, resolveKbExt } from '../src/channels/kbDownload.mjs';
import { plan as repoPlan } from '../src/channels/repoMirror.mjs';

let passed = 0;
const failures = [];
function assert(cond, msg) { if (!cond) throw new Error('断言失败：' + msg); }
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failures.push(`${name}: ${e.message}`); console.log(`FAIL ${name}: ${e.message}`); }
}

setAccountResolver(() => null); // 单测不触库（kb/repo plan 的 cookieHeaderForUrl 经注入位短路）

const ROOT = await mkdtemp(join(tmpdir(), 'a03-kbdownload-'));

// ===== 构造三类 tar.gz =====
async function makeSingleWrappedTar(file) {
  const dir = join(ROOT, 'build-single');
  await rm(dir, { recursive: true, force: true });
  const wrap = join(dir, 'docs-main');
  await mkdir(join(wrap, 'guide'), { recursive: true });
  await writeFile(join(wrap, 'README.md'), '# wrapped readme\n');
  await writeFile(join(wrap, 'guide', 'intro.md'), '# intro\n');
  await tar.c({ gzip: true, file, cwd: dir }, ['docs-main']);
}
async function makeMultiTopTar(file) {
  const dir = join(ROOT, 'build-multi');
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, 'alpha'), { recursive: true });
  await mkdir(join(dir, 'beta', 'sub'), { recursive: true });
  await writeFile(join(dir, 'alpha', 'a1.md'), '# alpha one\n');
  await writeFile(join(dir, 'beta', 'b1.md'), '# beta one\n');
  await writeFile(join(dir, 'beta', 'sub', 'b2.md'), '# beta two\n');
  await writeFile(join(dir, 'top.md'), '# top level\n');
  await writeFile(join(dir, '.hidden.md'), '# hidden\n');
  await tar.c({ gzip: true, file, cwd: dir }, ['.']);
}
async function makeFlatTar(file) {
  const dir = join(ROOT, 'build-flat');
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'first.md'), '# flat first\n');
  await writeFile(join(dir, 'second.md'), '# flat second\n');
  await writeFile(join(dir, 'note.txt'), 'not markdown\n');
  await tar.c({ gzip: true, file, cwd: dir }, ['.']);
}

const singleTar = join(ROOT, 'single.tgz');
const multiTar = join(ROOT, 'multi.tgz');
const flatTar = join(ROOT, 'flat.tgz');
await makeSingleWrappedTar(singleTar);
await makeMultiTopTar(multiTar);
await makeFlatTar(flatTar);

// ===== kb/repo plan 测试驱动 =====
// ctx.http.binary 桩直接返回本地归档字节（plan 内 assertPublicUrl 仅校验 URL 形态，环回默认放行）；
// tempDirs 登记由测试自行清理（生产路径由 runStages finally 清理）。
function makeCtx({ tarball, url, decision }) {
  const tempDirs = [];
  return {
    decision,
    params: {},
    fetchedAt: '2026-11-02T00:00:00.000Z',
    url: url,
    cancelled: () => false,
    tempDirs,
    http: { binary: async () => ({ buffer: tarball, status: 200, finalUrl: url }) },
  };
}
async function runKbPlan(tarPath, kbExtra = {}) {
  const outDir = join(ROOT, `kb-out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const ctx = makeCtx({
    tarball: await readFile(tarPath),
    url: 'http://127.0.0.1:9/kb.tgz',
    decision: { kb: { url: 'http://127.0.0.1:9/kb.tgz', ...kbExtra } },
  });
  const plan = await withRunScope(
    { outputDir: outDir, siteName: 'kbtest', idx: 1 },
    () => kbPlan(ctx),
  );
  return { plan, ctx, outDir };
}
async function runRepoPlan(tarPath) {
  const outDir = join(ROOT, `repo-out-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const ctx = makeCtx({
    tarball: await readFile(tarPath),
    url: 'http://127.0.0.1:9/repo.tar.gz',
    decision: { repo: { repoUrl: 'http://127.0.0.1:9/repo', tarballUrl: 'http://127.0.0.1:9/repo.tar.gz', branch: 'main' } },
  });
  const plan = await withRunScope(
    { outputDir: outDir, siteName: 'repotest', idx: 1 },
    () => repoPlan(ctx),
  );
  return { plan, ctx, outDir };
}

// ===== A-03：kb 通道三类归档 =====

await test('A-03 kb: 单包裹目录——栏目名沿用包裹内一级目录（旧口径不变）', async () => {
  const { plan, ctx } = await runKbPlan(singleTar);
  assert(plan.units.length === 2, `单包裹目录应检出 2 个 .md，实际 ${plan.units.length}`);
  const secNames = plan.sections.map(s => s.name).sort();
  assert(JSON.stringify(secNames) === JSON.stringify(['guide', '知识库']), `栏目应为包裹内一级目录+顶层兜底知识库，实际 ${JSON.stringify(secNames)}`);
  const intro = plan.units.find(u => u.name === 'intro');
  assert(intro && intro.abs.endsWith(join('guide', 'intro.md')), `intro 应指向 guide/intro.md，实际 ${intro && intro.abs}`);
  for (const t of ctx.tempDirs) await rm(t, { recursive: true, force: true });
});

await test('A-03 kb: 多顶层目录——全部顶层 .md 收集（不再只取第一个顶层条目）', async () => {
  const { plan, ctx } = await runKbPlan(multiTar);
  assert(plan.units.length === 4, `多顶层目录应检出 4 个 .md（alpha/beta/sub/top），实际 ${plan.units.length}`);
  const names = plan.units.map(u => u.name).sort();
  assert(JSON.stringify(names) === JSON.stringify(['a1', 'b1', 'b2', 'top']), `应为全部顶层 .md，实际 ${JSON.stringify(names)}`);
  const secNames = plan.sections.map(s => s.name).sort();
  assert(JSON.stringify(secNames) === JSON.stringify(['alpha', 'beta', '知识库']), `栏目应取 extractDir 下一段+顶层兜底知识库，实际 ${JSON.stringify(secNames)}`);
  for (const t of ctx.tempDirs) await rm(t, { recursive: true, force: true });
});

await test('A-03 kb: 扁平包——顶层 .md 文件直接成章（不再 ENOTDIR 静默归零）', async () => {
  const { plan, ctx } = await runKbPlan(flatTar);
  assert(plan.units.length === 2, `扁平包应检出 2 个 .md，实际 ${plan.units.length}`);
  assert(plan.sections[0].name === '知识库', `顶层文件应归入「知识库」栏目，实际 ${plan.sections[0].name}`);
  const names = plan.units.map(u => u.name).sort();
  assert(JSON.stringify(names) === JSON.stringify(['first', 'second']), `应为两个顶层 .md，实际 ${JSON.stringify(names)}`);
  for (const t of ctx.tempDirs) await rm(t, { recursive: true, force: true });
});

await test('A-03 kb: 隐藏条目跳过（.hidden.md 不入 units）', async () => {
  const { plan, ctx } = await runKbPlan(multiTar);
  assert(!plan.units.some(u => u.name === '.hidden'), '隐藏 .md 不应被收集');
  for (const t of ctx.tempDirs) await rm(t, { recursive: true, force: true });
});

// ===== A-03：repo 通道三类归档 =====

await test('A-03 repo: 单包裹目录——栏目名沿用包裹内一级目录（旧口径不变）', async () => {
  const { plan, ctx } = await runRepoPlan(singleTar);
  assert(plan.units.length === 2, `应检出 2 个 .md，实际 ${plan.units.length}`);
  const secNames = plan.sections.map(s => s.name).sort();
  assert(JSON.stringify(secNames) === JSON.stringify(['guide', '根目录']), `栏目应为包裹内一级目录+顶层兜底根目录，实际 ${JSON.stringify(secNames)}`);
  for (const t of ctx.tempDirs) await rm(t, { recursive: true, force: true });
});

await test('A-03 repo: 多顶层目录——全部顶层 .md 收集', async () => {
  const { plan, ctx } = await runRepoPlan(multiTar);
  assert(plan.units.length === 4, `应检出 4 个 .md，实际 ${plan.units.length}`);
  const names = plan.units.map(u => u.name).sort();
  assert(JSON.stringify(names) === JSON.stringify(['a1', 'b1', 'b2', 'top']), `应为全部顶层 .md，实际 ${JSON.stringify(names)}`);
  for (const t of ctx.tempDirs) await rm(t, { recursive: true, force: true });
});

await test('A-03 repo: 扁平包——顶层 .md 文件直接成章（归入「根目录」栏目）', async () => {
  const { plan, ctx } = await runRepoPlan(flatTar);
  assert(plan.units.length === 2, `应检出 2 个 .md，实际 ${plan.units.length}`);
  assert(plan.sections[0].name === '根目录', `顶层文件应归入「根目录」，实际 ${plan.sections[0].name}`);
  for (const t of ctx.tempDirs) await rm(t, { recursive: true, force: true });
});

// ===== A-11：resolveKbExt 白名单 =====

await test('A-11: 非法 ext（../x / exe）回落 bin 且 log.warn 留痕', async () => {
  const warns = [];
  const unsub = subscribe(p => { if (p.level === 'warn') warns.push(String(p.msg)); });
  try {
    assert(resolveKbExt('../x', 'http://h/a.zip') === 'bin', `路径穿越 ext 应回落 bin，实际 ${resolveKbExt('../x', 'http://h/a.zip')}`);
    assert(resolveKbExt('exe', 'http://h/a.zip') === 'bin', `exe 应回落 bin，实际 ${resolveKbExt('exe', 'http://h/a.zip')}`);
  } finally { unsub(); }
  assert(warns.some(w => w.includes('kb.ext 非法') && w.includes('bin')), `应留有回落 bin 的 warn，实际 ${JSON.stringify(warns)}`);
});

await test('A-11: 合法 ext 不受影响；缺省走 URL 正则回退；两者皆无得 bin', () => {
  for (const e of ['zip', 'tar.gz', 'tgz', 'pdf', 'epub', 'bin']) {
    assert(resolveKbExt(e, 'http://h/a.unknown') === e, `合法 ext ${e} 不应被改写`);
  }
  assert(resolveKbExt(undefined, 'http://h/a.tar.gz') === 'tar.gz', '缺省应走 URL 正则回退');
  assert(resolveKbExt(undefined, 'http://h/a.epub') === 'epub', '缺省 epub 应命中正则');
  assert(resolveKbExt(undefined, 'http://h/a.unknown') === 'bin', 'URL 无扩展名应得 bin');
});

// ===== T15③：tar 解压放大防护（条目数/累计解压字节上限，超限抛错=通道失败）=====

async function expectReject(promise, re, label) {
  try { await promise; } catch (e) {
    assert(re.test(String(e?.message || e)), `${label}，实际：${e?.message || e}`);
    return;
  }
  assert(false, `${label}：应抛错但正常返回`);
}

await test('T15③: extractTarWithLimits——条目数超限抛错', async () => {
  const { extractTarWithLimits } = await import('../src/channels/kbDownload.mjs');
  const out = join(ROOT, 'tar-limit-entries');
  await mkdir(out, { recursive: true });
  // singleTar 含 ≥3 个条目（包裹目录 + guide 目录 + 2 个 .md）——上限 1 即触发
  await expectReject(
    extractTarWithLimits(singleTar, out, { maxEntries: 1, maxBytes: 1024 * 1024 * 1024 }),
    /条目数超过上限/,
    '条目数超限应抛错（通道失败语义）',
  );
  await rm(out, { recursive: true, force: true });
});

await test('T15③: extractTarWithLimits——累计解压字节超限抛错；正常小归档不误伤', async () => {
  const { extractTarWithLimits } = await import('../src/channels/kbDownload.mjs');
  const out = join(ROOT, 'tar-limit-bytes');
  await mkdir(out, { recursive: true });
  await expectReject(
    extractTarWithLimits(singleTar, out, { maxEntries: 1000, maxBytes: 10 }),
    /累计解压字节超过上限/,
    '字节超限应抛错',
  );
  await rm(out, { recursive: true, force: true });
  // 正常归档在充足上限内完整解包（含包裹目录条目 + 2 个 .md）
  const out2 = join(ROOT, 'tar-limit-ok');
  await mkdir(out2, { recursive: true });
  const { entries, bytes } = await extractTarWithLimits(singleTar, out2, { maxEntries: 1000, maxBytes: 1024 * 1024 });
  assert(entries > 0 && bytes > 0, '正常解包应返回条目/字节统计');
  await rm(out2, { recursive: true, force: true });
});

// ===== 汇总 =====
await rm(ROOT, { recursive: true, force: true }).catch(() => {});
console.log(`\n结果：${passed} 通过 / ${failures.length} 失败`);
if (failures.length) for (const f of failures) console.error(`  失败详情：${f}`);
process.exitCode = failures.length ? 1 : 0;
