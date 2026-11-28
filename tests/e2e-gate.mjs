// node tests/e2e-gate.mjs：五个套件均以 CASE-RESULT JSON 行报告用例。
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const suites = ['config', 'legacy-compat', 'auth-session', 'taskEngine', 'persist-resume'];
const totals = { pass: 0, fail: 0, blocked: 0 };
let crashed = 0;

function countCases(stdout) {
  const counts = { pass: 0, fail: 0, blocked: 0 };
  const ids = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('CASE-RESULT ')) continue;
    let row;
    try {
      row = JSON.parse(line.slice('CASE-RESULT '.length));
    } catch {
      throw new Error('CASE-RESULT JSON 无效');
    }
    if (typeof row?.id !== 'string' || !row.id || ids.has(row.id) ||
        typeof row.status !== 'string' || !Object.hasOwn(counts, row.status)) {
      throw new Error('CASE-RESULT 用例编号或状态无效');
    }
    ids.add(row.id);
    counts[row.status]++;
  }
  if (!ids.size) throw new Error('未收到用例结果');
  return counts;
}

for (const suite of suites) {
  const dir = join(root, 'tests/e2e', suite);
  let files;
  try {
    files = readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.mjs') && !entry.name.startsWith('_'));
    if (!files.length) throw new Error('套件目录没有可执行脚本');
  } catch (e) {
    crashed++;
    console.error(`[${suite}] ${e.code || e.message}`);
    continue;
  }
  for (const { name } of files) {
    const label = `[${suite}/${name}]`;
    const r = spawnSync(process.execPath, [join(dir, name)], { cwd: root, encoding: 'utf8', timeout: 900000 });
    try {
      if (r.error || r.status === null) throw new Error(r.error?.code || r.signal || '子进程异常退出');
      const counts = countCases(r.stdout);
      for (const status of Object.keys(totals)) totals[status] += counts[status];
      console.log(`${label} exit=${r.status} pass=${counts.pass} fail=${counts.fail} blocked=${counts.blocked}`);
      if (r.status !== 0 && !counts.fail) throw new Error('脚本退出异常');
    } catch (e) {
      crashed++;
      console.error(`${label} exit=${r.status} ${e.message}。可单独运行该脚本定位。`);
    }
  }
}
console.log(`\n汇总：pass=${totals.pass} fail=${totals.fail} blocked=${totals.blocked} 脚本异常=${crashed}`);
process.exitCode = totals.fail || crashed ? 1 : 0;
