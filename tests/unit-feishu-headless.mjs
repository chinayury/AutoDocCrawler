// 飞书登录 headless 判定单元测试（finding #48③ 回归）——纯函数注入 platform/env，无浏览器/网络依赖
// 运行：node tests/unit-feishu-headless.mjs；断言失败即非零退出。
// 为什么不起浏览器：本单元钉死的是「要不要弹扫码窗口」的判定口径；浏览器能否启动由
// loginFeishu 真实链路（playwright launch）另行验证。判定提取为 resolveFeishuHeadless({platform,env})
// 纯函数后，注入即可复现任意「平台 × 环境变量」组合，不依赖运行测试的真实进程环境。
// 覆盖：
//   正常——win32/darwin 桌面无 DISPLAY 恒弹窗；linux 有 DISPLAY/WAYLAND_DISPLAY 弹窗；
//           linux 无显示环境（无头服务器/Docker）才 headless；
//   边界——FEISHU_HEADLESS 覆盖优先于平台缺省（=1 强制 headless、=0 强制有头）；
//           空串与非精确值回落平台缺省，不静默解释；
//   回归——旧判定（!!(DISPLAY||WAYLAND_DISPLAY)，无平台维度）在 win32 上误判 headless，
//           导致扫码窗口不可见、180s 超时报「飞书扫码登录失败」；win32→false 即该缺陷杀伤断言
//           （附旧实现对照，实测旧写法可被杀死）；源码级断言 loginFeishu 确实接线该函数（防死代码）。
import { resolveFeishuHeadless } from '../src/server/feishuAuth.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ok - ${msg}`); }
  else { failed++; console.error(`  FAIL - ${msg}`); }
}
function eq(actual, expected, msg) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(a === e, `${msg}${a === e ? '' : `（期望 ${e}，实际 ${a}）`}`);
}

// 只放用例显式声明的键：不继承 process.env，保证任何机器上跑同一矩阵都得同一 verdict
const env = (over = {}) => ({ ...over });

// ============ 1. 正常：平台缺省口径 ============
console.log('\n== 1. 正常：平台缺省口径 ==');
eq(resolveFeishuHeadless({ platform: 'win32', env: env() }), false,
  'win32 无 DISPLAY → 弹窗（Windows 桌面恒有 GUI，DISPLAY 是 X11 专有变量恒未设置）');
eq(resolveFeishuHeadless({ platform: 'darwin', env: env() }), false,
  'darwin 无 DISPLAY → 弹窗（macOS 同理）');
eq(resolveFeishuHeadless({ platform: 'linux', env: env({ DISPLAY: ':0' }) }), false,
  'linux 有 DISPLAY → 弹窗');
eq(resolveFeishuHeadless({ platform: 'linux', env: env({ WAYLAND_DISPLAY: 'wayland-0' }) }), false,
  'linux 有 WAYLAND_DISPLAY → 弹窗');
eq(resolveFeishuHeadless({ platform: 'linux', env: env() }), true,
  'linux 无 DISPLAY/WAYLAND_DISPLAY → headless（无头服务器/Docker，finding #48① 原语义保留）');

// ============ 2. 边界：FEISHU_HEADLESS 覆盖优先 ============
console.log('\n== 2. 边界：FEISHU_HEADLESS 覆盖优先 ==');
eq(resolveFeishuHeadless({ platform: 'win32', env: env({ FEISHU_HEADLESS: '1' }) }), true,
  'win32 + FEISHU_HEADLESS=1 → 强制 headless（覆盖优先于平台缺省）');
eq(resolveFeishuHeadless({ platform: 'linux', env: env({ DISPLAY: ':0', FEISHU_HEADLESS: '1' }) }), true,
  'linux 有 DISPLAY + =1 → 覆盖仍生效');
eq(resolveFeishuHeadless({ platform: 'linux', env: env({ FEISHU_HEADLESS: '0' }) }), false,
  'linux 无显示环境 + =0 → 强制弹窗（覆盖优先于平台缺省）');
eq(resolveFeishuHeadless({ platform: 'linux', env: env({ FEISHU_HEADLESS: '' }) }), true,
  'linux 空串 → 回落平台缺省（headless）');
eq(resolveFeishuHeadless({ platform: 'win32', env: env({ FEISHU_HEADLESS: '' }) }), false,
  'win32 空串 → 回落平台缺省（弹窗）');
eq(resolveFeishuHeadless({ platform: 'win32', env: env({ FEISHU_HEADLESS: 'true' }) }), false,
  '非精确 "1"/"0"（如 true）→ 回落平台缺省，不静默解释');

// ============ 3. 回归：本缺陷杀伤断言（旧写法实测可杀） ============
console.log('\n== 3. 回归：win32 误判 headless 缺陷 ==');
// 旧实现（修复前）：const hasDisplay = !!(env.DISPLAY || env.WAYLAND_DISPLAY); headless = FEISHU_HEADLESS==='1' ? true : (==='0' ? false : !hasDisplay)
const oldImpl = (e) => {
  if (e.FEISHU_HEADLESS === '1') return true;
  if (e.FEISHU_HEADLESS === '0') return false;
  return !(!!(e.DISPLAY || e.WAYLAND_DISPLAY));
};
eq(oldImpl(env()), true, '（对照）旧实现在 win32 无 DISPLAY 时确实误判 headless');
ok(resolveFeishuHeadless({ platform: 'win32', env: env() }) === false,
  '新实现修复该误判：win32 无 DISPLAY → false（扫码窗口可见，用户可完成扫码）');

// ============ 4. 源码级：判定已被 loginFeishu 接线（防导出成死代码） ============
console.log('\n== 4. 源码级：loginFeishu 接线检查 ==');
let src = '';
try {
  src = readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server', 'feishuAuth.mjs'),
    'utf8'
  );
} catch { src = ''; }
ok(src.length > 0, 'feishuAuth.mjs 可读');
ok(/const headless = resolveFeishuHeadless\(\)/.test(src),
  'loginFeishu 以 resolveFeishuHeadless() 决定 headless（而非内联旧判定）');
ok(!/const hasDisplay = !!\(process\.env\.DISPLAY \|\| process\.env\.WAYLAND_DISPLAY\)/.test(src),
  '旧的无平台维度判定已移除');

// ============ 结果 ============
console.log(`\n结果：${passed} 通过 / ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
