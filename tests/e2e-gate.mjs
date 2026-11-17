// v0.1.0 收口三轮：e2e 五套件回归门（常驻 tests/，供后续复跑）
// 运行：node tests/e2e-gate.mjs
//
// 判失败的三类口径（防止「假绿」与「无法定位」）：
//   ① 用例失败：CASE-RESULT 里 status:"fail" → 计入 fail，门禁失败；
//   ② 脚本异常：exit 非 0 且无 fail 用例（超时/未捕获异常/建沙箱失败）→ 计入 crashed，门禁失败；
//      【本轮改进】异常时把 stdout/stderr 尾部一并打出来——否则只看到一个「脚本异常」字样，
//      无法定位真实原因（本轮实测到的 EBUSY 就是靠直跑脚本才看出来的）；
//   ③ 零产出：脚本 exit=0 且【既无 CASE-RESULT，也没有任何用例结果行】→ 计为 crashed——
//      避免脚本被改坏后静默什么都不产出却仍然 exit=0 的假绿。
//      注：五个套件的产出格式并不统一（persist-resume 用 CASE-RESULT；config/legacy-compat/
//      auth-session/taskEngine 用 ✓/PASS/BLOCKED 行 + 自定义「合计」行），故零产出判定不能只看
//      CASE-RESULT 计数，必须同时看用例结果行与「合计/通过/失败」汇总行。
import { readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const suites = ['config', 'legacy-compat', 'auth-session', 'taskEngine', 'persist-resume'];
let totalPass = 0, totalFail = 0, totalBlocked = 0, crashed = 0;
const TAIL = 1200; // 异常时打印的输出尾部长度

// 套件产出「有结果」的判据：CASE-RESULT 行，或用例结果行（✓/✗/PASS/FAIL/BLOCKED），或自定义汇总行
function hasOutput(out, caseLines) {
  if (caseLines.length) return true;
  if (/^\s*(✓|✗|PASS|FAIL|BLOCKED)\s/m.test(out)) return true;
  if (/(合计|通过\s*\d|失败\s*\d)/.test(out)) return true;
  return false;
}

for (const s of suites) {
  const dir = join(root, 'tests/e2e', s);
  let files = [];
  try { files = readdirSync(dir).filter(f => f.endsWith('.mjs') && !f.startsWith('_')); } catch { /* 目录不存在 */ }
  for (const f of files) {
    const p = join(dir, f);
    const r = spawnSync(process.execPath, [p], { cwd: root, encoding: 'utf8', timeout: 900000 });
    const out = (r.stdout || '') + (r.stderr || '');
    const caseLines = out.split(/\r?\n/).filter(l => l.startsWith('CASE-RESULT'));
    const pass = caseLines.filter(l => /"status":"pass"/.test(l)).length;
    const failN = caseLines.filter(l => /"status":"fail"/.test(l)).length;
    const blocked = caseLines.filter(l => /"status":"blocked"/.test(l)).length;
    totalPass += pass; totalFail += failN; totalBlocked += blocked;
    // exit 非 0 但无 fail 用例 = 脚本自身崩了（超时/未捕获异常），与「用例失败」区分开报
    if (r.status !== 0 && failN === 0) {
      crashed++;
      console.log(`[${s}/${f}] exit=${r.status} ⚠️ 脚本异常（非用例失败）`);
      console.log(`  ── 输出尾部（定位用）──\n${out.slice(-TAIL)}`);
    } else if (r.status === 0 && !hasOutput(out, caseLines)) {
      // 零产出：不放过（防止脚本被改坏后静默什么都不产出却 exit=0 的假绿）
      crashed++;
      console.log(`[${s}/${f}] exit=0 ⚠️ 零产出（无任何用例结果，不计假绿）`);
      console.log(`  ── 输出尾部（定位用）──\n${out.slice(-TAIL)}`);
    } else console.log(`[${s}/${f}] exit=${r.status} pass=${pass} fail=${failN} blocked=${blocked}`);
  }
}
console.log(`\n汇总：pass=${totalPass} fail=${totalFail} blocked=${totalBlocked} 脚本异常=${crashed}`);
process.exit(totalFail === 0 && crashed === 0 ? 0 : 1);
