#!/usr/bin/env node
// CLI 入口：run.mjs --selftest | --fixture | <url|关键词> [--output] [--no-images] [--no-llm] [--idx] [--site-name]
// 自动识别：参数以 http(s):// 开头 → URL 模式（单次抓取）；否则 → 关键词模式（自主 Agent：发现→爬取→自愈）
const argv = process.argv.slice(2);

function has(flag) { return argv.includes(flag); }
function val(flag) { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; }

// B1（质量审计）：node:sqlite 在 22.13.0 / 23.4.0 才解除实验标志，更早的 22.x 裸跑会因
// 内置模块不可用直接崩溃。入口一次性探测并给中文指引，避免用户看到裸堆栈不知所措。
try {
  await import('node:sqlite');
} catch {
  console.error('✗ 当前 Node 版本缺少稳定的 node:sqlite 模块。请升级到 Node ≥22.13.0（或 ≥23.4.0，推荐 24）后重试。');
  process.exit(1);
}

if (has('--no-llm')) { process.env.LLM_API_KEY = ''; process.env.LLM_BASE_URL = ''; }
if (val('--output')) process.env.OUTPUT_DIR = val('--output');

// G3（质量审计）：--port 的值原来不在排除清单里，`node run.mjs --port 99999` 会把端口值
// 当成关键词目标启动自主爬虫——所有带值选项的值都必须从 target 探测中排除。
const target = argv.find(a => !a.startsWith('-') && a !== (val('--output') || '') && a !== (val('--idx') || '') && a !== (val('--site-name') || '') && a !== (val('--port') || ''));
const isUrl = target && /^https?:\/\//i.test(target);

async function main() {
  if (has('--selftest')) {
    const { selftest } = await import('./src/crawler/orchestrator.mjs');
    const ok = await selftest();
    process.exit(ok ? 0 : 1);
  }
  if (has('--admin') || target === 'admin') {
    // 单管理员启动链：migrate.ensureMigrated → 启动对账（running→interrupted、僵尸租约清理、过期会话清理）
    //   → 引擎 init（getManager 常驻单例，构造时自带幂等对账与调度循环）→ startAdminServer（仅起服）
    if (has('--tasks')) {
      // 可选：启动 adminServer 前打印任务概要表（读 DB；失败不影响启动）
      try {
        const store = await import('./src/db/store.mjs');
        store.getDb(); // 打开即 ensureMigrated（幂等）
        const { tasks } = store.listTasks({ limit: 20 });
        console.log('任务概要（最近 20 条）：');
        if (!tasks.length) console.log('  （暂无任务）');
        for (const t of tasks) {
          const created = t.created_at ?? t.createdAt ?? 0;
          const when = created ? new Date(created).toISOString().slice(0, 19).replace('T', ' ') : '-';
          console.log(`  ${t.id}  [${t.status ?? '-'}]  ${t.name ?? '-'}  ${when}`);
        }
      } catch (e) { console.error('任务概要读取失败（不影响启动）：' + e.message); }
    }
    const store = await import('./src/db/store.mjs');
    const migrate = await import('./src/db/migrate.mjs');
    const db = store.getDb();   // 打开进程级单例（打开即自动迁移；支持 setDbPath 定向临时库）
    migrate.ensureMigrated(db); // 幂等迁移主入口显式执行（重复调用零成本）
    try { const n = store.deleteExpiredSessions(); if (n > 0) console.log(`已清理过期会话 ${n} 个`); } catch { /* 对账亦会清理 */ }
    const { reconcileOnStartup } = await import('./src/engine/reconcile.mjs');
    await reconcileOnStartup(); // 预对账：running/queued → interrupted、僵尸租约清理（先于引擎，防新调度领取崩溃残留）
    const { getManager } = await import('./src/engine/manager.mjs');
    const manager = getManager({}); // 引擎常驻单例（构造即异步 boot，内含幂等对账）
    await reconcileOnStartup(); // 幂等二跑（覆盖引擎 boot 完成前的对账窗口）
    // P24（borrow:skycaiji Collect 后台常驻）：--daemon 守护模式——无 admin HTTP 面，仅调度引擎 + kv 心跳
    // + 停止标志轮询。每 tick 写 kv 'schedule:heartbeat'=时间戳（T25③ 面板读它展示「调度器存活/最后活动」）；
    // 轮询自查 kv 'schedule:stop'（写入口：T22④ admin API / T25③ 面板按钮），命中即清标志并对齐
    // manager.stop() 的完整停机链（停轮询→等在途目标→冲刷事件缓冲）优雅退出——避免 kill -9 留 interrupted
    // 任务给 reconcileOnStartup 收尾。轮询间隔固定 15s（skycaiji sleep(15) 同款；不新增 env/配置键）。
    if (has('--daemon')) {
      const { DAEMON_HEARTBEAT_KEY, DAEMON_STOP_KEY, DAEMON_TICK_MS, daemonTick } = await import('./src/engine/queue.mjs');
      console.log(`🛡 守护模式已启动：心跳键=${DAEMON_HEARTBEAT_KEY}，停止键=${DAEMON_STOP_KEY}，轮询 ${DAEMON_TICK_MS}ms（无 admin HTTP 面；写 kv ${DAEMON_STOP_KEY}=true 或 Ctrl+C 优雅退出）`);
      let daemonStopping = false;
      const tick = async () => {
        if (daemonStopping) return;
        const t = await daemonTick();
        if (t.stopRequested) {
          daemonStopping = true;
          try { (await import('./src/db/store.mjs')).kvSet(DAEMON_STOP_KEY, false); } catch { /* 标志清理失败不影响退出 */ }
          console.log('收到停止标志（schedule:stop），正在优雅停机（等在途目标、冲刷事件缓冲）…');
          Promise.resolve(manager.stop())
            .catch(e => console.error('停机清理异常：' + (e?.message || e)))
            .finally(() => {
              // 在途目标可能只剩 unref 的退避定时器；保留心跳句柄直至停机完成。
              clearInterval(timer);
              process.exit(0);
            });
        }
      };
      // 守护模式没有 HTTP 监听器，空队列靠心跳定时器保持进程存活。
      const timer = setInterval(() => { tick().catch(() => {}); }, DAEMON_TICK_MS);
      await tick(); // 启动即写一次心跳（面板立即见「存活」）
      let shuttingDown = false;
      const shutdown = (sig) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\n收到 ${sig}，正在优雅停机（冲刷事件缓冲、回收资源）…`);
        const forceTimer = setTimeout(() => { console.error('停机超时（15s），强制退出'); process.exit(1); }, 15000);
        forceTimer.unref?.();
        Promise.resolve(manager.stop())
          .catch(e => console.error('停机清理异常：' + (e?.message || e)))
          .finally(() => process.exit(0));
      };
      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
      return; // 持续运行
    }
    const { startAdminServer } = await import('./src/server/adminServer.mjs');
    // G3（质量审计）：--port 非法值原来 parseInt(...) || undefined 静默回落配置端口，用户无感知。
    // 显式给了 --port 就必须是合法端口号，否则报错退出（不静默换端口，避免用户连错实例都不知道）。
    let port;
    const portRaw = val('--port');
    if (portRaw !== undefined) {
      const n = Number(portRaw);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        console.error(`✗ --port 参数非法：「${portRaw}」，需要 1-65535 的整数`);
        process.exit(1);
      }
      port = n;
    }
    await startAdminServer(port, { manager });
    // E4（质量审计）：SIGINT/SIGTERM 优雅收尾——原来 Ctrl+C 直接杀进程，EventBuffer 最后
    // ≤500ms 的事件会丢（无人调 close），浏览器池/keep-alive Agent 也不回收。
    // manager.stop() 已实现完整停机链（停轮询→等在途目标→冲刷事件缓冲），此处接线即可。
    let shuttingDown = false;
    const shutdown = (sig) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`\n收到 ${sig}，正在优雅停机（冲刷事件缓冲、回收资源）…`);
      const forceTimer = setTimeout(() => { console.error('停机超时（15s），强制退出'); process.exit(1); }, 15000);
      forceTimer.unref?.();
      Promise.resolve(manager.stop())
        .catch(e => console.error('停机清理异常：' + (e?.message || e)))
        .finally(() => process.exit(0));
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    return; // 持续运行
  }
  if (has('--fixture')) {
    const { run } = await import('./src/crawler/orchestrator.mjs');
    const { startFixture } = await import('./fixture-site/server.mjs');
    const srv = await startFixture({ port: 8765 });
    try {
      await run({ url: srv.url, siteName: 'Fixture示例站', noImages: has('--no-images'), idx: 1 });
    } finally { await srv.close(); }
    return;
  }
  if (!target && !has('--admin')) {
    console.log(`用法:
  node run.mjs admin                    # 🎛️ 启动管理后台（推荐：所有配置在此前端完成）
  node run.mjs admin --daemon           # 🛡 守护模式：常驻调度引擎（kv 心跳 + 停止标志优雅退出，无 HTTP 面）
  node run.mjs --selftest               # 依赖与配置自检
  node run.mjs --fixture                # 离线 fixture 全链路（零网络零 key）
  node run.mjs <关键词>                  # 🤖 自主模式：自动发现官网文档→爬取→自愈
  node run.mjs <url>                    # URL 模式：对指定 URL 抓取
  选项: --output <dir> --no-images --no-llm --idx <n> --site-name <name> --port <n> --daemon
`);
    process.exit(1);
  }

  // G3（质量审计）：--site-name 显式给了空串原来会静默透传（下游按空名推导目录），
  // 显式意图必须有效，否则报错退出。
  const siteNameRaw = val('--site-name');
  if (siteNameRaw !== undefined && !String(siteNameRaw).trim()) {
    console.error('✗ --site-name 参数不能为空串');
    process.exit(1);
  }
  const opts = {
    siteName: siteNameRaw,
    noImages: has('--no-images'),
    // B2（质量审计）：--idx 非法值原来会产出 NaN 目录名（parseInt('abc')=NaN → pad(NaN)='NaN'），
    // 后续按序号排序/解析全线失真。显式校验：必须是 ≥1 的整数，否则报错退出（不静默回落，
    // 用户写了 --idx 就是明确意图，静默改 1 比报错更危险）。
    idx: (() => {
      const raw = val('--idx') || '1';
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        console.error(`✗ --idx 参数非法：「${raw}」，需要 ≥1 的整数`);
        process.exit(1);
      }
      return n;
    })(),
  };

  if (isUrl) {
    // URL 模式：单次抓取（侦察→决策→执行，不带自愈循环）
    const { run } = await import('./src/crawler/orchestrator.mjs');
    await run({ url: target, ...opts });
  } else {
    // 关键词模式：自主 Agent 全流程（发现官网→侦察→决策→执行→自愈）
    const { runAutonomous } = await import('./src/crawler/autonomous.mjs');
    await runAutonomous({ keyword: target, ...opts });
  }
}

main().catch(e => {
  console.error('\x1b[31m✗ 致命错误\x1b[0m', e.stack || e.message);
  process.exit(1);
});
