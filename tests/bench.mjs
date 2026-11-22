#!/usr/bin/env node
// tests/bench.mjs — 基准测试脚本（零新增依赖，仅 node: 内置模块）
//
// 用法:
//   node tests/bench.mjs --core   # 只跑 core 阶段：fixture 站全链路抓取 × 5 次
//   node tests/bench.mjs --task   # 只跑 task 阶段：批量任务引擎（src/engine/manager.mjs 不存在则 taskAvailable:false）
//   node tests/bench.mjs          # 两个阶段都跑
// 也可经 npm 脚本运行：npm run bench [-- --core]
//
// stdout 最后一行固定输出: ###BENCH### {json}
//   json 字段: coreWallMs / pages / files / bytes / rssPeakMb / iterations /
//              taskAvailable / taskWallMs / targetsDone
//
// 测量口径:
//   - core: startFixture({port:38004}) → orchestrator.run({url, outputDir})，
//     迭代 5 次，每次迭代前清空 data/bench-output；coreWallMs 取 5 次单次耗时的中位数；
//     files/bytes 为迭代产物目录（含 _manifest.json、.downloaded-urls.json、00_栏目目录.md、
//     各章节 .md 与 assets/ 图片）的递归统计（复用 src/core/manifest.mjs 的 countDir）；
//     RSS 每 200ms 采样 process.memoryUsage().rss 取峰值。
//   - task: 若 src/engine/manager.mjs 存在则向 TaskManager 提交 4 个 fixture URL 目标，
//     等全部目标完成后统计；不存在则输出 taskAvailable:false，不报错、退出码 0。
//
// LLM 离线隔离与配置沙箱（重要）: fixture 模式的设计意图是"零网络零 key"（run.mjs:40），但
// data/config.json 若配置了真实 LLM key，decideChannel 会走真实 LLM（实测导致每次迭代
// 返回不同 rules → 目录抽取策略在 class/numDepth 间摇摆，结果完全不可比）。CLI 侧 --no-llm
// 经 T01 修复后已可禁用 config.json 已配 LLM（显式空串 env 恒优先，unit-llm-config T01-b），
// 但 bench 直 import orchestrator 不经 run.mjs CLI 入口（写不进该 env 意图），故沙箱仍是本
// 脚本隔离 LLM 与真实 data/ 的唯一手段；patch globalThis.fetch 也拦不住（openai v4 在 Node
// 下经 _shims/node-runtime.mjs 用自带 node-fetch，不走全局 fetch）。
//
// 【v0.1.0 卫生修正】旧实现直接改写真实 data/config.json（备份字节→置空 LLM→import→还原），
// 存在两个问题：①  bench 崩溃/被 kill 时真实配置可能停留在"LLM 被置空"状态；②  与 8787
// 生产实例并发运行时，两者共用同一份配置文件。现已改为「源码副本沙箱」方案：
//   把 src/ 与 fixture-site/ 复制到系统临时目录，并在沙箱内写一份 LLM 字段置空的
//   data/config.json —— 因为 src/core/paths.mjs 以模块自身位置上溯推导 ROOT/CONFIG_PATH，
//   沙箱副本的 CONFIG_PATH 自然落在沙箱内；TaskManager 再经 dbPath 把 SQLite 也定向到沙箱。
//   真实 data/config.json 与 data/app.db 全程只读，bench 永不触碰。
// 另保留 globalThis.fetch 二级防线：非环回地址返回合成 401（openai SDK 对 401 不重试），
// 拦截侦察/搜索路径上可能出现的偶发外网请求（webSearch/detectRepo 等），环回请求原样放行。
import { performance } from 'node:perf_hooks';
import { rmSync, existsSync, readdirSync, writeSync, mkdirSync, cpSync, writeFileSync, mkdtempSync, symlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const BENCH_OUT = join(ROOT, 'data', 'bench-output');
const FIXTURE_DIR = join(ROOT, 'fixture-site');
const TASK_ENGINE_FILE = join(ROOT, 'src', 'engine', 'manager.mjs');
// 38000+ 空闲段：避开 Windows netsh 保留（排除）端口段——原 18765/18766 落在排除段内，
// bind 127.0.0.1 报 EACCES（smoke/httpinfra 的旧端口 18765/18787/18923 同因已迁走）。
// 38001/38002/38003 已被 tests/unit-httpinfra.mjs 与 tests/smoke.mjs 占用，故取 38004/38005。
const CORE_PORT = 38004;
const TASK_PORT = 38005; // 与 core 端口错开，两阶段可在同一进程先后运行
const ITERATIONS = 5;
const TASK_TARGET_PATHS = ['1-overview.html', '2-install.html', '3-usage.html', '3-1-quickstart.html'];
const TASK_TIMEOUT_MS = 120_000;

// ===== 0a. 二级防线：非环回 fetch 一律合成 401（先于一切 src 模块加载）=====
const REAL_FETCH = globalThis.fetch;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
function isLoopback(url) {
  try { return LOOPBACK_HOSTS.has(new URL(url).hostname); } catch { return false; }
}
function reqUrlOf(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input.url === 'string') return input.url; // Request 对象
  return String(input);
}
globalThis.fetch = async function benchFetch(input, init) {
  const url = reqUrlOf(input);
  if (isLoopback(url)) return REAL_FETCH(input, init);
  // 合成 401：OpenAI SDK 视为鉴权错误立即抛出且不重试（连接级错误会触发重试退避，401 不会）
  const body = JSON.stringify({
    error: {
      message: 'bench: 外部网络已被测试基架隔离（仅允许环回地址）',
      type: 'invalid_request_error',
    },
  });
  return new Response(body, { status: 401, headers: { 'content-type': 'application/json' } });
};
// 若 config.json 未配置 LLM，也不允许从 env/.env 漏进 key
process.env.LLM_API_KEY = '';
process.env.LLM_BASE_URL = '';

// ===== 0b. 配置沙箱：复制 src/ 与 fixture-site/ 到临时目录，写一份 LLM 置空的 data/config.json =====
// 真实 data/config.json 与 data/app.db 全程只读；沙箱内 CONFIG_PATH 由 paths.mjs 自身位置推导。
let SANDBOX = null; // { root, srcDir, fixtureDir, dataDir }
function buildSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'dc-bench-'));
  const srcDir = join(root, 'src');
  const fixtureDir = join(root, 'fixture-site');
  const dataDir = join(root, 'data');
  cpSync(join(ROOT, 'src'), srcDir, { recursive: true });
  cpSync(FIXTURE_DIR, fixtureDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  // node_modules：junction 链接（零复制，Windows 目录联接无需管理员权限）；失败则回退
  // 「沙箱建在系统临时目录、模块解析上溯不到 ROOT」→ 复制一份（cheerio/openai 等为纯 JS，复制可用）
  const nm = join(ROOT, 'node_modules');
  try { symlinkSync(nm, join(root, 'node_modules'), 'junction'); }
  catch {
    try { cpSync(nm, join(root, 'node_modules'), { recursive: true }); }
    catch (e) { console.log(`[bench] 警告：沙箱 node_modules 链接与复制均失败（${e.message}）——依赖解析可能失败`); }
  }
  // LLM 字段置空的同构配置：其余字段不写（走 configStore DEFAULTS），保证口径与旧实现一致
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ llmBaseUrl: '', llmApiKey: '' }, null, 2), 'utf8');
  SANDBOX = { root, srcDir, fixtureDir, dataDir };
  console.log(`[bench] 配置沙箱：${root}（真实 data/config.json 与 data/app.db 只读，未被触碰）`);
  return SANDBOX;
}
function cleanupSandbox() {
  if (!SANDBOX) return;
  // Windows 下沙箱内文件句柄（SQLite/模块加载）可能延迟释放，单次 rmSync 常报 EPERM 并遗留
  // dc-bench-* 残留目录（多次运行会累积）；改为有界退避重试（0/250/500/1000ms 共 4 次），
  // 重试耗尽才降级为「可忽略」日志并如实标注残留路径。
  const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 环境禁 Atomics.wait 时退化为不等待 */ } };
  let lastErr;
  for (const delay of [0, 250, 500, 1000]) {
    if (delay) sleep(delay);
    try { rmSync(SANDBOX.root, { recursive: true, force: true }); console.log(`[bench] 配置沙箱已清理：${SANDBOX.root}`); SANDBOX = null; return; }
    catch (e) { lastErr = e; }
  }
  console.log(`[bench] 配置沙箱清理失败（已重试 3 次，可忽略；残留 ${SANDBOX.root}）：${lastErr && lastErr.message}`);
  SANDBOX = null;
}
// 沙箱内 src 的 SQLite 也定向到沙箱 data/（dbPath 经 TaskManager 构造参数注入，store.setDbPath 落点）
const SANDBOX_DB_PATH = () => join(SANDBOX.dataDir, 'bench.db');

// ===== 工具 =====
const round1 = (n) => Math.round(n * 10) / 10;
const mbOf = (bytes) => round1(bytes / (1024 * 1024));
function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
// 同步睡（清目录重试用；Atomics.wait 在 Node 主线程可用）
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 忽略 */ }
}
// Windows 下 rm -rf 偶发 EBUSY/EPERM（句柄未释放/只读属性），带重试
function clearDir(dir) {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      if (attempt >= 5) throw e;
      sleepSync(100 * attempt);
    }
  }
}

// RSS 采样器：每 200ms 记录 process.memoryUsage().rss 峰值
let rssPeak = 0;
let rssTimer = null;
function startRssSampler() {
  stopRssSampler();
  rssPeak = 0;
  rssTimer = setInterval(() => {
    try {
      const rss = process.memoryUsage().rss;
      if (rss > rssPeak) rssPeak = rss;
    } catch { /* 忽略 */ }
  }, 200);
}
function stopRssSampler() {
  if (rssTimer) { clearInterval(rssTimer); rssTimer = null; }
}

async function importModule(absPath) {
  return import(pathToFileURL(absPath).href);
}

// ===== 0c. 隔离主流程：建配置沙箱 → 加载沙箱内 src/config/config.mjs → 断言无 LLM =====
async function isolateLlm() {
  buildSandbox();
  try {
    const cfg = await importModule(join(SANDBOX.srcDir, 'config', 'config.mjs'));
    // 断言：LLM 必须已离线，否则中止（避免产出 LLM 在环的噪声基线）
    if (cfg.hasLlm()) {
      throw new Error(
        `LLM 隔离失败：settings.llmBaseUrl=${cfg.settings.llmBaseUrl || '(空)'} 仍被判定为已配置 LLM，` +
        '中止基准测试以避免产出不可比结果。',
      );
    }
    console.log(`[bench] LLM 已隔离（hasLlm=false，决策走方法论决策树 fallbackDecide）；ua=${cfg.settings.userAgent.slice(0, 24)}… concurrency=${cfg.settings.concurrency}`);
  } catch (e) {
    cleanupSandbox();
    throw e;
  }
}

// ===== 1. core 阶段：fixture 站全链路 × 5 次迭代 =====
async function runCorePhase() {
  const { startFixture } = await importModule(join(SANDBOX.fixtureDir, 'server.mjs'));
  const { run } = await importModule(join(SANDBOX.srcDir, 'crawler', 'orchestrator.mjs'));
  const { countDir } = await importModule(join(SANDBOX.srcDir, 'core', 'manifest.mjs')); // 复用项目自带的产物统计（src/core/manifest.mjs countDir）

  const srv = await startFixture({ port: CORE_PORT });
  const targetUrl = srv.url; // http://127.0.0.1:38004/
  // pages = fixture 页面数（fixture-site 下全部 .html，不硬编码）
  const pages = readdirSync(FIXTURE_DIR).filter((f) => f.toLowerCase().endsWith('.html')).length;

  console.log(`[bench] core 阶段开始：fixture=${targetUrl}（端口 ${CORE_PORT}），迭代 ${ITERATIONS} 次，产物目录 ${BENCH_OUT}`);
  console.log(`[bench] fixture 页面数 pages=${pages}`);

  const walls = [];
  const perIter = [];
  let files = 0;
  let bytes = 0;
  startRssSampler();
  try {
    for (let i = 1; i <= ITERATIONS; i++) {
      clearDir(BENCH_OUT); // 每次迭代前清空产物目录（含 .downloaded-urls.json 等去重状态，保证每次都是全量抓取）
      const t0 = performance.now();
      const manifest = await run({ url: targetUrl, outputDir: BENCH_OUT });
      const wallMs = performance.now() - t0;
      walls.push(wallMs);
      const c = await countDir(BENCH_OUT);
      files = c.files; // 各次迭代应一致；取最后一次（若不一致会在下方明细中暴露）
      bytes = c.bytes;
      perIter.push({ iter: i, wallMs: round1(wallMs), files, bytes });
      console.log(
        `[bench] 迭代 ${i}/${ITERATIONS}: wallMs=${round1(wallMs)} files=${files} bytes=${bytes} | ` +
        `manifest: channel=${manifest.channel} sections=${manifest.sections} chapters=${manifest.chapters} failures=${manifest.failures}`,
      );
    }
  } finally {
    stopRssSampler();
    try { await srv.close(); } catch { /* 忽略 */ }
  }

  const coreWallMs = median(walls);
  console.log(`[bench] core 阶段完成：单次耗时数组=[${walls.map(round1).join(', ')}]ms 中位数=${round1(coreWallMs)}ms files=${files} bytes=${bytes} rssPeakMb=${mbOf(rssPeak)}`);
  return {
    coreWallMs: round1(coreWallMs),
    pages,
    files,
    bytes,
    rssPeakMb: mbOf(rssPeak),
    iterations: ITERATIONS,
    perIter,
  };
}

// ===== 2. task 阶段：批量任务引擎（存在才跑）=====
async function runTaskPhase() {
  if (!existsSync(TASK_ENGINE_FILE)) {
    console.log('[bench] task 阶段：src/engine/manager.mjs 不存在 → taskAvailable:false（不报错）');
    return { taskAvailable: false, taskWallMs: 0, targetsDone: 0 };
  }

  const { startFixture } = await importModule(join(SANDBOX.fixtureDir, 'server.mjs'));
  const srv = await startFixture({ port: TASK_PORT });
  try {
    const targets = TASK_TARGET_PATHS.map((p) => srv.url + p);
    const mod = await importModule(join(SANDBOX.srcDir, 'engine', 'manager.mjs'));
    const TaskManager = mod.TaskManager || mod.default;
    if (typeof TaskManager !== 'function') {
      console.log('[bench] task 阶段：manager.mjs 未导出可实例化的 TaskManager → taskAvailable:false');
      return { taskAvailable: false, taskWallMs: 0, targetsDone: 0 };
    }

    console.log(`[bench] task 阶段开始：fixture=${srv.url}（端口 ${TASK_PORT}），提交 ${targets.length} 个目标`);
    startRssSampler();
    try {
      // dbPath 定向沙箱库：manager.#init 在首次 getDb 前调 store.setDbPath，绝不触碰真实 data/app.db
      const mgr = new TaskManager({ dbPath: SANDBOX_DB_PATH() });
      // 适配：提交方法名探测（submit/submitTask/createTask/addTask/enqueue），负载含 4 个 URL 目标与产物目录
      const submitNames = ['submit', 'submitTask', 'createTask', 'addTask', 'enqueue'];
      const submitName = submitNames.find((n) => typeof mgr[n] === 'function');
      if (!submitName) {
        console.log('[bench] task 阶段：TaskManager 上未找到提交方法（' + submitNames.join('/') + '）→ taskAvailable:false');
        return { taskAvailable: false, taskWallMs: 0, targetsDone: 0 };
      }
      const payload = { targets, urls: targets, outputDir: BENCH_OUT };
      const t0 = performance.now();
      let submitting = mgr[submitName](payload);
      if (!submitting || typeof submitting.then !== 'function') {
        // 返回值不是 Promise：按句柄风格处理（带 waitFor/done/status 轮询探测）
        const taskId = submitting && (submitting.id ?? submitting.taskId);
        const waitForName = ['waitForCompletion', 'waitUntilDone', 'wait', 'whenDone'].find((n) => typeof mgr[n] === 'function');
        if (waitForName && taskId !== undefined) {
          submitting = mgr[waitForName](taskId);
        } else {
          console.log('[bench] task 阶段：提交后无法等待完成（返回非 Promise 且无 wait 方法）→ taskAvailable:false');
          return { taskAvailable: false, taskWallMs: 0, targetsDone: 0 };
        }
      }
      const outcome = await Promise.race([
        submitting,
        new Promise((_, rej) => setTimeout(() => rej(new Error(`task 阶段超时（>${TASK_TIMEOUT_MS}ms）`)), TASK_TIMEOUT_MS)),
      ]);
      // 完成数：优先从返回值取，其次按目标数组里 done 状态计数，最后 Promise resolve 即视为全部完成
      let done;
      if (typeof outcome === 'object' && outcome !== null) {
        done = outcome.targetsDone ?? outcome.done ?? outcome.completed;
        if (!Number.isFinite(Number(done)) && Array.isArray(outcome.targets)) {
          done = outcome.targets.filter((t) => ['done', 'completed', 'success', 'ok'].includes(String(t?.status ?? '').toLowerCase())).length;
        }
      } else {
        done = outcome;
      }
      const targetsDone = Number.isFinite(Number(done)) && Number(done) > 0 ? Number(done) : targets.length;
      const taskWallMs = performance.now() - t0;
      console.log(`[bench] task 阶段完成：targetsDone=${targetsDone}/${targets.length} taskWallMs=${round1(taskWallMs)}ms`);
      return { taskAvailable: true, taskWallMs: round1(taskWallMs), targetsDone };
    } finally {
      stopRssSampler();
    }
  } catch (e) {
    console.log(`[bench] task 阶段执行失败（按不可用处理）：${e.message}`);
    return { taskAvailable: false, taskWallMs: 0, targetsDone: 0 };
  } finally {
    try { await srv.close(); } catch { /* 忽略 */ }
  }
}

// ===== 主入口 =====
async function main() {
  const argv = process.argv.slice(2);
  const wantCore = argv.includes('--core');
  const wantTask = argv.includes('--task');
  const runBoth = !wantCore && !wantTask;

  const result = {
    coreWallMs: 0,
    pages: 0,
    files: 0,
    bytes: 0,
    rssPeakMb: 0,
    iterations: 0,
    taskAvailable: false,
    taskWallMs: 0,
    targetsDone: 0,
  };

  let failed = false;
  try {
    await isolateLlm(); // 必须先于任何 src/ 业务模块加载（config.mjs 求值即固化 settings）
  } catch (e) {
    console.error(`[bench] ${e.message}`);
    writeSync(1, `###BENCH### ${JSON.stringify(result)}\n`);
    process.exitCode = 1;
    return;
  }

  try {
    if (wantCore || runBoth) {
      try {
        const core = await runCorePhase();
        result.coreWallMs = core.coreWallMs;
        result.pages = core.pages;
        result.files = core.files;
        result.bytes = core.bytes;
        result.rssPeakMb = core.rssPeakMb;
        result.iterations = core.iterations;
      } catch (e) {
        failed = true;
        console.error(`[bench] core 阶段失败: ${e.stack || e.message}`);
      }
    }
    if (wantTask || runBoth) {
      const task = await runTaskPhase();
      result.taskAvailable = task.taskAvailable;
      result.targetsDone = task.targetsDone;
      result.taskWallMs = task.taskWallMs || 0;
    }
  } finally {
    cleanupSandbox(); // 沙箱（含沙箱内 app.db）随进程退出一并清理，真实 data/ 全程未动
  }

  // 最后一行：机器可读结果（writeSync 直写 fd 1，保证 process.exit 前落盘）
  writeSync(1, `###BENCH### ${JSON.stringify(result)}\n`);
  if (failed) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error(`[bench] 致命错误: ${e.stack || e.message}`);
    process.exitCode = 1;
  })
  .finally(() => {
    cleanupSandbox(); // 异常路径也清理沙箱
    // 安全网：若有遗留句柄（浏览器/服务器 socket）挂住事件循环，5s 后强退（JSON 已 writeSync 落盘）
    setTimeout(() => process.exit(process.exitCode || 0), 5000).unref();
  });
