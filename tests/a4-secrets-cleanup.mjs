// A4 安全加固回归测试（凭据形态扫描 + 临时目录清理）
// 覆盖两条链路：
//   ① src/core/secrets.mjs：扫描器准确性与「绝不回传匹配原文」的安全纪律；
//   ② pipeline.runStages 的 tempDirs 清理：通道登记的 _src/_kb 在 run 结束（含异常/协停）后被删除——
//      这是堵住「产物 tar.gz 直链分发完整解包内容」缺口的关键，缺了它仓库里的 .env/私钥会随
//      24h 直链泄露（download.routes.mjs 的 tar.c(['.']) 打包整个站点目录）。
// 运行：node tests/a4-secrets-cleanup.mjs
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scanSecrets, describeHits } from '../src/core/secrets.mjs';
import { runStages } from '../src/engine/pipeline.mjs';

let fail = 0;
const ok = (cond, label) => { if (!cond) fail++; console.log(`${cond ? 'PASS' : 'FAIL'} | ${label}`); };

// ===== ① 扫描器 =====
const cases = [
  ['# 普通文档\n\n这是正常的说明文字，没有任何凭据。', 0, '纯文档零误报'],
  ['api_key: your-key-here', 0, '占位符排除（your/here）'],
  ['api_key = "sk-1234567890abcdefghijklmn"', 1, 'openai key'],
  ['token: sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV', 1, 'anthropic key（不与 openai 模式重复计）'],
  ['AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE', 1, 'aws access key id'],
  ['ghp_1234567890abcdefghijklmnopqrstuvwxyz', 1, 'github pat'],
  ['-----BEGIN RSA PRIVATE KEY-----', 1, '私钥块'],
  ['slack: xoxb-1234567890-abcdef', 1, 'slack token'],
  ['Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijkl', 1, 'jwt'],
  ['api_key: 8f3d9c2e1b7a4f6d5e8c9b2a', 1, '通用赋值 + 高混合度'],
  ['api_secret: this-is-a-placeholder-value', 0, '通用赋值但含 here 排除'],
  ['password: 1234567890123456', 1, '16 位纯数字口令'],
  ['password: short1', 0, '长度不足'],
  ['api_key: abcdefghijklmnop', 0, '纯字母词排除（无数字）'],
  ['AIza' + 'SyA1234567890abcdefghijklmnopqrstuv', 1, 'google api key'],
  ['', 0, '空串'], [null, 0, 'null'], [undefined, 0, 'undefined'],
  ['line1\napi_key: 8f3d9c2e1b7a4f6d5e8c9b2a\nline3', 1, '多行定位行号'],
];
for (const [text, expect, label] of cases) {
  const hits = scanSecrets(text);
  ok(hits.length === expect, `扫描：${label}（期望 ${expect}，实际 ${hits.length}）`);
}
// 安全纪律：返回值与摘要都不得含匹配原文（命中信息会进 task_events 与日志）
const raw = 'api_key: 8f3d9c2e1b7a4f6d5e8c9b2a';
const hits = scanSecrets(raw);
ok(!JSON.stringify(hits).includes('8f3d9c2e1b7a4f6d5e8c9b2a'), '扫描返回值不含匹配原文');
ok(!describeHits(hits).includes('8f3d9c2e1b7a4f6d5e8c9b2a'), 'describeHits 不含匹配原文');
ok(describeHits([]) === '', 'describeHits 空命中返回空串');

// ===== ② tempDirs 清理 =====
// 最小 stub 适配器：plan 期登记一个临时目录（模拟 repo/kb 的 _src/_kb），随后正常产出一个单元。
// failInDownload=true 时单元在 download 阶段抛错——模拟真实失败（如凭据命中拒收、读盘失败），
// 此时临时目录已登记且已含内容，finally 必须仍清理它
function makeAdapter(tempDir, { failInDownload = false } = {}) {
  return {
    channel: 'stub',
    async plan(ctx) {
      await writeFile(join(tempDir, 'secret.env'), 'API_KEY=sk-1234567890abcdefghijklmn\n');
      await writeFile(join(tempDir, 'doc.md'), '# 正常文档\n');
      ctx.tempDirs.push(tempDir); // 先登记（真实通道在解包后立即登记）
      if (failInDownload) { /* 登记后失败：见 download */ }
      return { source: 'stub://x', sections: [], units: [{ key: '1:1:u', seq: 0, sectionIdx: 1, chapterIdx: 1, sectionName: 's', name: 'doc', url: 'stub://x' }], bulk: { ledgerWipe: true } };
    },
    async storeToc() { return null; },
    async prepare() { return { action: 'run' }; },
    async download() {
      if (failInDownload) throw new Error('download 炸了（模拟凭据命中拒收/读盘失败）');
      return { kind: 'text', content: '# 正常文档\n' };
    },
    async convert(unit, raw) { return { title: unit.name, markdown: raw.content, images: [] }; },
    async store() { return { path: '/dev/null', bytes: 0 }; },
    async record() { /* no-op */ },
    async finalize(ctx) {
      // 与真实通道一致：failures 从驱动维护的 stageStats 读，不自行硬编码
      return { site: 'stub', source: 'stub://x', channel: 'stub', sections: 0, chapters: 1, files: 1, bytes: 0, failures: ctx.stageStats.failures, stats: ctx.stageStats };
    },
  };
}

const base = join(tmpdir(), 'a4-cleanup-' + Date.now());
async function withTemp(fn) {
  const dir = join(base, 'run-' + Math.random().toString(36).slice(2, 8));
  await mkdir(dir, { recursive: true });
  try { await fn(dir); } finally { await rm(base, { recursive: true, force: true }).catch(() => {}); }
}

// 正常路径：run 结束后临时目录必须被删除
await withTemp(async (dir) => {
  await runStages(makeAdapter(dir), { outputDir: dir, siteName: 'stub', idx: 1, emit: () => {} });
  ok(!existsSync(dir), '正常路径：临时目录已清理（_src/_kb 不再进产物包）');
});

// 异常路径：单元阶段失败（临时目录已登记且已含内容）时 finally 仍须清理
await withTemp(async (dir) => {
  const m = await runStages(makeAdapter(dir, { failInDownload: true }), { outputDir: dir, siteName: 'stub', idx: 1, emit: () => {} });
  ok(m.failures === 1, '异常路径：单元失败按契约计 failures=1');
  ok(!existsSync(dir), '异常路径：临时目录同样被清理');
});

console.log(`\n结果：fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
