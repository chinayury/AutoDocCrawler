# 目标架构方案 v0.1.0（arch-spec）

- 日期：2026-10-04（R1 修订同日：独立评审 6 项全采纳，逐条落点见 §8.1）
- 输入：`docs/iteration-plan-v0.1.0.md`（五维审计合并后 61 项 F 条目，其中架构类 F-13/F-14/F-15/F-16/F-17/F-45 与跨域 F-42/F-43/F-47）+ 全量源码现状核对（本方案所有 file:line 均在本轮逐一读源验证）。
- 读者：**目录重构工程师**（先执行 §2/§3/§7 步骤 1–4）与**四域修复工程师**（后并行执行，靠 §5 所有权边界表零沟通协作）。
- 硬约束：零新增 npm 依赖；渐进式——每步落地后 `node run.mjs --selftest` 与 `node tests/smoke.mjs` 必须仍绿（本轮基线：Node v24.21.0 下 `node run.mjs --selftest` 通过，cheerio/turndown/tar/openai/playwright-core 全部可加载）。

---

## 0. 结论摘要

现状 `src/` 为「14 个平铺 .mjs + 3 个半成品子目录（channels/taskEngine/db/toc）」，三条结构性病灶与审计架构类发现一一对应：

1. **表现层无分层**：`src/adminServer.mjs` 单文件 924 行，`handle()` 一个函数内联 20+ 条路由（adminServer.mjs:338-887），鉴权/下载直链/维护/账号矩阵/任务 CRUD 全部同层（F-13）。
2. **层间反向依赖**：`taskEngine/pipeline.mjs:10` 静态 import `channels/base` 的命名工具，`channels/base.mjs:247` 又动态 import pipeline 作回退驱动，双向互锁（F-15/F-45）；`recon.mjs:11` 静态 import `db/store`，CLI 纯抓取被拖进控制面建库（F-16）。
3. **契约多副本**：dedupKey 规范化两份（manager.mjs:39-51 ≡ migrate.mjs:156-167）、旧状态词表两份（manager.mjs:21 ≡ adminServer.mjs:130）、行字段双读助手两份（manager.mjs:28 `pk` ≡ adminServer.mjs:88 `fld`）、sha256 四份（configStore.mjs:59、adminServer.mjs:90、store.mjs:17、migrate.mjs:21）（F-42）。

目标形态：`src/` 收敛为 **七目录五层**——`server/`（表现）、`engine/`+`channels/`+`crawler/`（业务）、`db/`（数据）、`core/`（跨域共享，零业务依赖）、`config/`（配置）；`adminServer` 拆为 9 个文件、`manager` 拆出镜像与 autoTune、`recon` 拆出 `httpInfra`。目录重排由重构工程师一次性完成（含 core/ 抽取与全部 import 修正），四域工程师随后在互不重叠的路径上并行修复。

---

## 1. 五层分层定义与调用方向

### 1.1 层定义

| 层 | 目录（重构后） | 职责 | 允许依赖 | 禁止依赖 |
|---|---|---|---|---|
| **L5 表现层** | `src/server/` | HTTP 编解码、路由分发、鉴权会话、入参白名单清洗、DB 行→API 形状组装。**不含任何业务决策**：所有任务操作一律透传 manager 契约 | L4（engine 契约面）、L3（store 只读访问器）、core、config | channels、crawler 内部实现（不得绕过 engine 直调通道） |
| **L4 业务层·引擎** | `src/engine/` | 任务/目标生命周期（submit/admission/claim/execute/resume/pause/cancel/refetch）、调度队列与限流、阶段化驱动 pipeline、完整性与对账 | L4·crawler（动态 import 执行体 orchestrator/autonomous）、L3（动态 import）、core、config | channels（F-15 清零后为硬规则） |
| **L4 业务层·采集** | `src/crawler/`（侦察/决策/内容处理）+ `src/channels/`（四通道适配器） | 侦察探测、LLM 决策、自愈循环、HTML→Markdown 转换、图片下载；四通道 stageAdapter | crawler/channels 互调（channels→crawler 方向）、core、config | db（F-16 后 crawler 零静态触库）、engine（唯一例外见 §1.2-E1） |
| **L3 数据层** | `src/db/` | 全仓唯一 `node:sqlite` 触点；类型化访问器；schema 迁移 | core（naming/hash/paths） | config、engine、channels、crawler、server |
| **L2 工具/契约层** | `src/core/` | 状态词表与 dedupKey 契约、错误类型、日志、命名规范、产物台账、路径推导、校验原语。**仅依赖 node 内置模块** | 仅 node 内置 | 任何其他 src 目录 |
| **L1 配置层** | `src/config/` | `configStore`（持久化/白名单/脱敏/管理员口令）+ `config`（运行时快照 settings/reload） | core（paths） | db 及以上 |

> L4 内部的 engine→crawler 动态 import（manager.mjs:321-322 执行体委托）是「引擎驱动采集」的正向语义，保留；channels→crawler（如 siteCrawl.mjs:12-14 引 converter/assets/extractor）同为正向。

### 1.2 调用方向规则

**规则 1（上层调下层）**：L5→L4→L3→core/L1 单向；同层内允许（engine 内 manager→queue、crawler 内 llmAgent→recon/webSearch）。
**规则 2（禁止反向）**：core/L1/L2 不得 import 任何 L3+ 模块；db 不得 import engine/channels/crawler/server；channels 不得 import engine 与 db。
**规则 3（跨层访问 L3 仅两条路径）**：L5 经 store 类型化访问器只读+维护写；L4 经动态 import 触库（queue.mjs:153/196、manager.mjs:112 的既有形态，DB 缺席可降级）。crawler 静态 import db 一律禁止（现状 recon.mjs:11 是唯一违规，F-16 拆分后消除）。
**规则 4（唯一豁免边 E1）**：`channels/base.mjs → engine/pipeline.mjs`（动态 import，通道运行入口 `runWithPipeline` 委托引擎驱动）。这是现行 §4.5「引擎驱动通道」的通道侧入口，**保留为全仓唯一一条 channels→engine 边**；随 F-45 删除 `runStagesLocal` 回退后，pipeline 对 channels 的依赖必须为零（F-15），双向互锁即告解除。
**规则 5（引擎是并发控制唯一权威）**：pause/resume/冻结解冻只允许存在于 engine（F-14：删除 adminServer.mjs:779-784 的 DB 兜底分支与 :723-728 的直写解冻）。解冻能力经 C-9 原语暴露给 resume 路由，`unfrozen` 响应字段保留（tests/e2e/taskEngine/t3-run.mjs:306 依赖之，tests 冻结不可改）。

### 1.3 方向验收 grep 门（重构工程师交付时执行，四域每次合并前复跑）

```powershell
# 1) engine 不得 import channels（期望 0 命中；F-15 修复的机器可查形态）
Select-String -Path src\engine\*.mjs -Pattern "from '\.\./channels/|import\('\.\./channels/"
# 2) channels 不得 import engine（期望仅 base.mjs 命中 pipeline 一处 = 豁免边 E1）
Select-String -Path src\channels\*.mjs -Pattern "engine/"
# 3) crawler 不得静态 import db（期望 0 命中；F-16）
Select-String -Path src\crawler\*.mjs -Pattern "^import .*db/store"
# 4) core/config/db 不得反向 import 上层（期望 0 命中）
Select-String -Path src\core\*.mjs,src\config\*.mjs,src\db\*.mjs -Pattern "from '\.\./(\.\./)?(engine|channels|crawler|server)/"
# 5) 路径推导唯一化（期望仅 core/paths.mjs 命中 import.meta.url）
Select-String -Path src\*\*.mjs,src\*.mjs -Pattern "fileURLToPath\(import\.meta\.url\)"
```

---

## 2. 目录重排精确清单

### 2.1 目标目录树（顶层条目）

```
auto-doc-crawler/
├── run.mjs                  # CLI/bin 入口（根级保留，package.json bin 指向不变）
├── package.json             # 零新增依赖；scripts 增加 test（见 §7）
├── Dockerfile / docker-compose.yml / .env.example / .dockerignore
├── public/admin.html        # 前端域（文件不动，改动归数据层×前端工程师）
├── fixture-site/            # 离线夹具（不动）
├── tests/                   # smoke.mjs / e2e-harness.mjs / bench.mjs / e2e/*
├── data/  output/  targets/ docs/  backup/
└── src/
    ├── server/              # L5 表现层（服务域）
    ├── engine/              # L4 引擎层（引擎域）
    ├── crawler/             # L4 采集层·侦察/决策/内容处理（采集域）
    ├── channels/            # L4 采集层·通道适配器（采集域，目录名沿用）
    ├── db/                  # L3 数据层（数据域，目录与文件名均不变）
    ├── core/                # L2 工具/契约层（重构工程师建基线）
    └── config/              # L1 配置层（服务域）
```

### 2.2 迁移映射表（每文件：现路径 → 新路径 → 理由）

| # | 现路径 | 新路径 | 理由 |
|---|---|---|---|
| 1 | `src/adminServer.mjs` | `src/server/`（拆 10 文件，逐文件映射见 §3.1） | F-13：路由表与业务解耦，924 行巨型文件拆分 |
| 2 | `src/orchestrator.mjs` | `src/crawler/orchestrator.mjs` | 单 URL 决策编排属采集域；与 recon/llmAgent 同层聚合 |
| 3 | `src/autonomous.mjs` | `src/crawler/autonomous.mjs` | 关键词自主循环属采集域（F-12 修复点同文件） |
| 4 | `src/llmAgent.mjs` | `src/crawler/llmAgent.mjs` | LLM 决策/发现/自愈/autoTune 属采集域 |
| 5 | `src/recon.mjs` | 拆两文件：`src/crawler/httpInfra.mjs` + `src/crawler/recon.mjs`（逐函数映射见 §3.3） | F-16：HTTP 基建（fetch 收口/浏览器池）与侦察业务分离；顺带消除 CLI 触库 |
| 6 | `src/webSearch.mjs` | `src/crawler/webSearch.mjs` | 联网搜索是侦察的输入，属采集域 |
| 7 | `src/assets.mjs` | `src/crawler/assets.mjs` | 图片下载是内容处理（F-07 收口点同文件） |
| 8 | `src/converter.mjs` | `src/crawler/converter.mjs` | HTML→Markdown 转换是内容处理（F-21 修复点同文件） |
| 9 | `src/toc/extractor.mjs` | `src/crawler/tocExtractor.mjs`（`src/toc/` 目录撤销） | 单文件目录无存在价值；导出名 `extractToc/extractTocMulti/pickTocContainer` 不变 |
| 10 | `src/feishuAuth.mjs` | `src/server/feishuAuth.mjs` | 审计归属域定义（iteration-plan §0.3）：飞书登录属服务层 HTTP/鉴权面；F-46 在此加 cookie 入参 |
| 11 | `src/config.mjs` | `src/config/config.mjs` | L1 配置层；**注意** `configStore` 在其下层同目录，`import { getConfigRaw } from './configStore.mjs'` 相对路径不变 |
| 12 | `src/configStore.mjs` | `src/config/configStore.mjs` | L1 配置层；CONFIG_PATH 改经 `core/paths.mjs`（见 §2.3） |
| 13 | `src/log.mjs` | `src/core/log.mjs` | 全域共享日志，零业务依赖 |
| 14 | `src/naming.mjs` | `src/core/naming.mjs` | **并吸收** `channels/base.mjs:15-23` 的 `siteDirName/sectionDirName/chapterFileName`（均为 pad+sanitize 纯函数，F-15） |
| 15 | `src/manifest.mjs` | `src/core/manifest.mjs` | 产物台账被 engine（镜像）/server（下载 meta）/channels（saveManifest）三方消费 |
| 16 | `src/channels/base.mjs` | `src/channels/base.mjs`（原位瘦身，见 §3.4） | F-15/F-45；目录名沿用减少四通道 import 噪音 |
| 17 | `src/channels/{apiClient,kbDownload,repoMirror,siteCrawl}.mjs` | 原位不动 | 通道适配器目录语义已正确；仅修正指向 core/crawler/config 的 import |
| 18 | —（新增） | `src/channels/registry.mjs` | F-17 中心通道注册表（骨架由重构工程师建，见 §6.1） |
| 19 | `src/db/store.mjs`、`src/db/migrate.mjs` | 原位不动 | 数据层目录语义已正确；migrate.mjs:13 的 `../naming.mjs` 改 `../core/naming.mjs` |
| 20 | `src/taskEngine/manager.mjs` | `src/engine/manager.mjs`（拆出 2 文件，见 §3.2） | 目录更名 taskEngine→engine（与 §1 层名对齐）；体积控制 |
| 21 | `src/taskEngine/{queue,pipeline,reconcile,integrity}.mjs` | `src/engine/` 同名迁移 | 同上；pipeline.mjs:10 的 base 命名 import 改 `../core/naming.mjs`（F-15） |
| 22 | —（新增） | `src/core/contract.mjs` | F-42：dedupKey/状态词表/行字段助手唯一实现 |
| 23 | —（新增） | `src/core/errors.mjs` | 统一错误类型与 HTTP 映射（§4.1） |
| 24 | —（新增） | `src/core/hash.mjs` | sha256Hex 唯一实现（消灭 4 副本） |
| 25 | —（新增） | `src/core/paths.mjs` | 全仓唯一 fs 路径推导点（§2.3） |
| 26 | —（新增） | `src/core/validate.mjs` | 参数校验原语入口（§4.3） |

### 2.3 路径推导唯一化（core/paths.mjs）——重构最高风险点

四处模块以自身位置上溯推导文件系统路径，目录深度变化后必须同步；收敛到 `core/paths.mjs` 后此类事故根除（本轮按门 5 模式实测命中 4 处：adminServer:30、configStore:12、migrate:15、store:12）：

| 现位置 | 现推导 | 移动后风险 | 改法 |
|---|---|---|---|
| `db/store.mjs:12-15` | `ROOT = resolve(__dirname,'..','..')`；`DB_PATH = join(ROOT,'data','app.db')` | db/ 不动则无风险，但统一改 | `import { DB_PATH } from '../core/paths.mjs'`，删除本地推导 |
| `configStore.mjs:12-13` | `CONFIG_PATH = resolve(__dirname,'..','data','config.json')` | **移入 `src/config/` 后 `'..'` 指向 `src/`，必炸** | `import { CONFIG_PATH } from '../core/paths.mjs'` |
| `adminServer.mjs:30-31` | `PUBLIC_DIR = resolve(__dirname,'..','public')` | 拆入 `src/server/` 后同上必炸 | `import { PUBLIC_DIR } from '../core/paths.mjs'` |
| `db/migrate.mjs:15-17` | `__dirname`/`ROOT`/`CONFIG_PATH = join(ROOT,'data','config.json')`（消费点 `readConfigJson` :53-55） | db/ 虽不动，但属第 4 处推导，S2 门 5 必 FAIL | `import { CONFIG_PATH } from '../core/paths.mjs'`（L3→core 方向合法），删除本地推导 |

`core/paths.mjs` 导出：`ROOT`（由 `src/core/` 上溯两级）、`DATA_DIR`、`DB_PATH`、`CONFIG_PATH`、`PUBLIC_DIR`、`OUTPUT_DIR`（默认 `ROOT/output`，仍受 config.outputDir 覆盖）。注意：`migrate.readOutputDir()`（migrate.mjs:56-59）解析的是 CWD 相对 `./output`（`resolve(c.outputDir || process.env.OUTPUT_DIR || './output')`），**不用 ROOT，不在本表范围、不改**。

### 2.4 外部入口适配（渐进式兼容的关键清单）

| 文件 | 现状 | 必要改动 |
|---|---|---|
| `run.mjs`（95 行，根级） | import 7 个 src 模块（store :27/:39、migrate :40、reconcile :44、manager :46、adminServer :49、orchestrator :55/:83、autonomous :87） | 逐行改：`./src/orchestrator.mjs`→`./src/crawler/orchestrator.mjs`；`./src/autonomous.mjs`→`./src/crawler/autonomous.mjs`；`./src/taskEngine/reconcile.mjs`→`./src/engine/reconcile.mjs`；`./src/taskEngine/manager.mjs`→`./src/engine/manager.mjs`；`./src/adminServer.mjs`→`./src/server/adminServer.mjs`；`./src/db/store.mjs`、`./src/db/migrate.mjs` 不变。启动链逻辑（migrate→reconcile→getManager→startAdminServer，run.mjs:39-52）逐字保留 |
| `tests/smoke.mjs:58-62` | 沙箱复制 `run.mjs/package.json/src/public/fixture-site` | **零改动**：`src` 为整目录递归复制，src 内部重排天然兼容；spawn `run.mjs admin`（smoke.mjs:69）不受影响 |
| `tests/e2e-harness.mjs:57-61` | 同上复制清单 | **零改动**（同 smoke） |
| `tests/bench.mjs`（4 处功能性路径 + 注释） | :148 `importModule(join(ROOT,'src','config.mjs'))`（isolateLlm 主隔离流程，bench.mjs:145-160）；:165/:166 orchestrator/manifest；:45 `TASK_ENGINE_FILE = join(ROOT,'src','taskEngine','manager.mjs')`（消费点 :217 existsSync、:226 importModule） | :148 改 `src/config/config.mjs`；:165 改 `src/crawler/orchestrator.mjs`；:166 改 `src/core/manifest.mjs`；:45 改 `src/engine/manager.mjs`。**漏改后果**：:148 漏 → isolateLlm 抛 ERR_MODULE_NOT_FOUND → main 兜底（bench.mjs:306-314）写空 `###BENCH###` 并置 exitCode 1，bench 全模式挂；:45 漏 → existsSync 恒 false → task 阶段**静默**降级 taskAvailable:false（不报错、退出码 0），S4 的 bench 验收不成立。:6/:19/:30 注释中的 `src/taskEngine/` 路径同步修正（F-47 口径） |
| `Dockerfile`（COPY src ./src） | 整目录复制 | **零改动** |
| `package.json` bin | `"doc-crawler": "run.mjs"` | **零改动** |
| README.md | 路径引用 | 结构段落补新目录说明（不阻塞） |

### 2.5 根目录卫生（并入重构交付，F-51）

删除本轮 `dir /a` 实测确认的残骸：0 字节文件 `!u(G).includes(p)).join('`、目录 `-p`、根级 0 字节 `app.db`；删除 `data/` 下 `app.db.bak/-shm.bak/-wal.bak` 与 `tmp-accounts/tmp-e2e-*`/`tmp-smoke`（测试沙箱自建自清，重构前一次性清扫）。`.dockerignore` 追加 `backup/`、`app.db`、`*.bak`、`tests/`、`docs/`（F-50 的一半，与重构同窗口）。

---

## 3. 高耦合拆分方案

### 3.1 adminServer 拆分（F-13 主战场）：924 行 → 10 文件

现行号 → 新文件逐段映射（行号为本轮读源实测）：

| 现行号（adminServer.mjs） | 内容 | 新文件 |
|---|---|---|
| :36-56 | readBody / send / decodePath | `server/httpKit.mjs` |
| :152-156 | needEngine 守卫 | `server/httpKit.mjs`（改为 ctx 守卫） |
| :88-90 | fld / jparse / sha256Hex | fld 与 jparse→`server/views.mjs`；sha256Hex→`core/hash.mjs`。**fld 不与 manager `pk` 合并**——两者回退语义不等价（见 §3.5），入 contract 仅作单一出处 |
| :92-127 | normTask / normTarget / summaryShape | `server/views.mjs` |
| :129-132 | STATUS_MAP / mapStatus / OLD_TO_RAW | 词表→`core/contract.mjs`；mapStatus→`server/views.mjs` |
| :134-150 | loginFails / authCtx | `server/auth.mjs`（F-01/F-55/F-56/F-59/F-61 落点） |
| :58-85 | tree / findTaskDir | `server/views.mjs`（磁盘视图） |
| :158-168 | normAccountText / normSiteSuffix | `routes/accounts.routes.mjs`（域内清洗） |
| :170-210 | feishuLoginAndUpsertAccount / checkFeishuWithCookies | `server/feishuService.mjs`；checkFeishuWithCookies **删除**，改调 `feishuAuth.checkFeishuLogin({ cookies })`（F-46） |
| :212-231 | submitAndGetTask（轮询反推任务句柄） | `routes/tasks.routes.mjs` 暂存；F-05 落地后整段删除 |
| :233-245 | PARAM_NUM / PARAM_BOOL / sanitizeParams | `server/paramsWhitelist.mjs`（F-09：PARAM_BOOL 增加 autoTune） |
| :247-335 | listTargetsLite(Merged) / conflictTaskIdOf / targetWithConflict / listSyntheticTargetsSafe / syntheticToTarget / mergedTargets / waitForTargetsSettled | `server/views.mjs`；listSyntheticTargetsSafe 按 F-44 简化（删重复名数组与模块级探测，**含 :295 的 `await import('./taskEngine/manager.mjs')`**；S1 纯移动期间该行若仍在须一并改 `'../engine/manager.mjs'`）；waitForTargetsSettled 随 F-05 删除 |
| :344-351, :410-412, :886 | 静态页 / 全局鉴权闸 / 404 兜底 | `server/app.mjs` |
| :354-369, :415-419 | /api/login、/api/logout | `routes/auth.routes.mjs` |
| :371-407 | 三轨下载直链 | `routes/download.routes.mjs`（F-57/F-58 落点） |
| :422-440 | /api/config GET/POST | `routes/config.routes.mjs`（F-48/F-60/F-61 落点） |
| :443-488 | /api/maintenance/clear | `routes/maintenance.routes.mjs` |
| :492-511 | /api/auth/feishu-* | `routes/feishu.routes.mjs` |
| :513-577 | /api/accounts CRUD | `routes/accounts.routes.mjs` |
| :580-635 | /api/crawl、/api/jobs、/api/jobs/:id | `routes/jobs.routes.mjs`（F-28 落点） |
| :638-643 | /api/output | `routes/output.routes.mjs`（F-31 决策：保留待前端接入） |
| :646-884 | /api/tasks 全部（列表/批量/详情/resume/pause/stop/events/targets/refetch） | `routes/tasks.routes.mjs` |
| :889-924 | startAdminServer | `server/adminServer.mjs`（仅剩启动装配；F-01 条件化密码打印在此）。**:904 兜底懒加载 `await import('./taskEngine/manager.mjs')` 必改 `'../engine/manager.mjs'`**——漏改则 import 失败被 :906 catch 吞掉 → engine=null → 引擎接口全 503；run.mjs:51/smoke/e2e-harness:113 均传 manager，冒烟不暴露此静默破坏（动态 import 不炸模块加载，S1 全量修正最易漏项，须逐条核对 §3.1 全部 `./taskEngine/` 引用） |

**router.mjs 设计**（新增，路由表机制）：

```js
// src/server/router.mjs —— 表驱动；handler 抛 AppError 由 app.mjs 统一映射（§4.1）
// route = { method, match: 'literal' | RegExp, auth: 'public'|'download'|'admin', handler(ctx) }
// ctx   = { req, res, url, params, ip, token, engine }   // params 为正则捕获组解码结果（内部统一 decodePath，杜绝 URIError→500，adminServer.mjs:53-56 语义上移）
```

匹配顺序：**字面量路由优先于正则路由**——结构性消灭「/api/accounts/feishu-login 必须先于 :id 匹配」的顺序脆弱性（adminServer.mjs:543 注释自证）；正则路由按声明序。每个 routes 文件导出 `register(router)`；`server/adminServer.mjs` 装配：`router.register(authRoutes); ... ; startAdminServer(port,{manager})` 保持了 `startAdminServer(port,{manager})` 外部签名不变（run.mjs:51、smoke 沙箱、e2e-harness:113 均依赖）。

### 3.2 manager 体积控制：785 行 → ≤650 行，拆出 2 文件

| 现行号（manager.mjs） | 内容 | 新文件 | 说明 |
|---|---|---|---|
| :29-33, :658-675 | asManifest / #buildSummary | `engine/taskMirror.mjs` | 纯聚合（无 IO），`buildSummary(rows)` 同步契约保留（finishTargetAndTask 事务回调依赖同步返回，manager.mjs:659 注释） |
| :734-771 | #writeTaskMirror | `engine/taskMirror.mjs` | 签名改 `writeTaskMirror({ store, task, rows, synthetic })` 依赖注入；合成条目 seq 直接沿用 `s.seq`（F-19 删除 `rows.length+i+1` 位置编号，manager.mjs:766） |
| :430-484 | #autoTune | `engine/autoTune.mjs` | `runAutoTune({ store, event, target, manifest, params, integrity, error })`；信号门/10s 超时/静默降级语义原样搬运 |

manager.mjs 保留：submit/准入/领取/执行/错误收敛、resume/refetch/cancel/**pause（F-14 新增契约）**/stats/stop/waiters。F-03/F-18/F-29 的生命周期语义统一设计仍在本文件（引擎域内聚）。`pk/safeJsonParse/normalizeDedupKey/OLD_STATUS_MAP/TASK_TERMINAL/TARGET_TERMINAL` 改从 `core/contract.mjs` import（manager.mjs:21-28 现地删除）。

### 3.3 recon 拆分（F-16）：390 行 → httpInfra + recon

| 现 recon.mjs 行号 | 函数 | 去向 |
|---|---|---|
| :17-30 | timedFetch（统一 fetch 收口） | `crawler/httpInfra.mjs`（内置 F-02 SSRF 闸） |
| :153-248 | getPlaywright / 浏览器池 / acquireBrowser / setBrowserPoolSize | `httpInfra.mjs`（F-38：池上限改「活跃 run 最大值」，废除 per-run 覆写全局） |
| :250-300, :302-320 | fetchHtmlRendered / fetchHtmlSmart（fetchHtml :153 同批） | `httpInfra.mjs`（F-24：launch/newContext 全 try/catch 返回 null） |
| :14 | DEFAULT_UA 模块顶层快照 | `httpInfra.mjs` 改函数内现读 `settings.userAgent`（F-35；TIMEOUT 同） |
| :32-48 | probe TTL 缓存 | `crawler/recon.mjs`（probeUrl 专用） |
| :50-151 | probeUrl / probeBatch / detectRepo / detectApi / detectKbDownload | `recon.mjs`（setProbeCacheTtl 接线或删除随 F-30 采集侧处置） |
| :322-362 | looksSpa / detectApiViaBrowser | `recon.mjs`（detectApiViaBrowser 经 import acquireBrowser 用池） |
| :364-390 | recon() | `recon.mjs` |

**SSRF 闸（F-02，采集域第一优先）落点**：`httpInfra.mjs` 导出纯校验 `assertPublicUrl(url)`（私网/环回/链路本地/169.254 元数据段拒绝；重定向后与 DNS 解析后复检）——timedFetch 内置调用；`engine/pipeline.mjs` 的 binary/image（pipeline.mjs:105/:125 裸 fetch）与 `crawler/assets.mjs:32` downloadImage 改经 httpInfra 收口或调用 assertPublicUrl（engine→crawler 为合法向下方向，pipeline.mjs:8 本就 import recon）。`llmAgent.mjs:66/:116` 的裸 fetch 改 `timedFetch`（F-39）并过闸。**执行顺序**：httpInfra 落地即先实现本闸，再做本域其余 fetch 触点改动（iteration-plan §2.1-2）。

### 3.4 base.mjs 瘦身（F-15/F-45）：481 行 → ≈250 行

1. 删 `siteDirName/sectionDirName/chapterFileName`（:15-23，移 core/naming）；全仓改 import：`pipeline.mjs:10`、`autonomous.mjs:10`（:10 同时保留 `makeEmitHook` 对 base 的 import）。
2. 删 `STAGE_CODE_DEFAULTS`（:236-241，与 queue.mjs:19-34 逐字重复）与 `runStagesLocal` 及配套 `withTimeout/fbAttempt/buildFallbackFetchCtx`（:236-481，实战死代码且已缺协停检查点）。
3. `runWithPipeline`（:254-258）简化为直调 pipeline（豁免边 E1，§1.2）；import 失败直接 throw（不再回退）。
4. `makeEmitHook/runStageAdapter/ALS runScope/ledger/walkMd/writeTocDoc/writeChapter` 原样保留（四通道契约面）。

### 3.5 跨域契约抽取（F-42，重构工程师在移动同窗完成）

`core/contract.mjs` 导出（全部零依赖）：

```js
export function normalizeDedupKey(type, target)   // manager.mjs:39-51 ≡ migrate.mjs:156-167 唯一实现
export const OLD_STATUS_MAP                        // manager.mjs:21 ≡ adminServer.mjs:130
export const TASK_TERMINAL = ['completed','failed','canceled','interrupted']
export const TARGET_TERMINAL = ['done','failed','skipped','canceled']
export function pk(row, ...keys)                   // manager.mjs:28 原样：跳过 null 值键继续找下一键；全缺返回 undefined（引擎内部消费）
export function fld(row, ...keys)                  // adminServer.mjs:88 原样：命中即返回；键缺失/undefined 回退 null（HTTP 响应字段恒在）
export function safeJsonParse(s, fb)               // manager.mjs:26 ≡ queue.mjs:36
```

**pk 与 fld 语义不等价，禁止互相替换或合并为单函数**：normTask/normTarget（adminServer.mjs:92-120）全部字段经 fld，DB NULL 列（error/finishedAt/downloadToken 等）现状输出 `"key": null`；若换 pk，null/缺失键将从 JSON 响应中消失——违反 adminServer.mjs:121「summary 字段名/口径冻结（admin.html 渲染契约）」与 :304「响应契约仅增不删」，也破坏 S3「行为逐字保留」。F-42 的收敛对象是**逐字相同的副本**（dedupKey/OLD_STATUS_MAP/safeJsonParse/sha256 四类）；pk 与 fld 各自本就是唯一实现，入 contract 只为单一出处，签名与回退语义逐字冻结。

`core/hash.mjs`：`sha256Hex(s)`（configStore.mjs:59、adminServer.mjs:90、store.mjs:17、migrate.mjs:21 四副本收敛）。消费方（manager/migrate/adminServer/store/configStore/queue）改 import，现地副本删除；store.mjs:283 注释所述「避免 import 环」——contract/hash 无任何 src 依赖，环不存在。

---

## 4. 统一规范

### 4.1 错误处理（core/errors.mjs）

```js
export class AppError extends Error { constructor(code, message, { details } = {}) } // code 即 HTTP 语义键
export class ValidationError        extends AppError // → 400 入参非法/校验失败
export class AuthError              extends AppError // → 401 未登录/token 失效
export class ForbiddenError         extends AppError // → 403 Host/Origin 白名单外（F-56）
export class NotFoundError          extends AppError // → 404 任务/目标/账号/路由不存在
export class ConflictError          extends AppError // → 409 预留（撞键类升级用）
export class EngineUnavailableError extends AppError // → 503 引擎未就绪（needEngine 语义，adminServer.mjs:153-156）
export function httpStatusOf(err)  // AppError→自映射；JSON/URI 解析类→400；其余一律 500
```

规则：
1. **未预期异常统一 500**（F-48：现状同因不同码——adminServer.mjs:596/:709/:486/:532 各自决定状态码）。路由 handler 只允许 throw，不允许自行 send(5xx)；`app.mjs` 全局 catch 按 `httpStatusOf` 映射并 `log.err`。
2. **入参校验失败一律 400**、资源缺失一律 404、引擎缺席一律 503；登录限流 429 保留现状（auth.mjs 内聚）。
3. **engine 内部错误不跨层**：目标执行失败走 `#handleTargetError` 收敛为状态行+事件（manager.mjs:363-395）；`HttpError(status,msg,url)`（pipeline buildFetchCtx 现用）并入 `core/errors.mjs` 导出，engine/crawler 共用同一形状（`.status/.nonRetryable/.timeout` 字段冻结，isRetryableError 依赖之）。
4. **掩码占位符常量化**：`core/contract.mjs` 导出 `MASK = '••••••••'`（F-48：现状 GET 用 8 圆点 :424、POST 用 8 问号 :436 两种并存）。

### 4.2 日志口径（core/log.mjs，级别集合不变，语义冻结）

| 级别 | 语义 | 典型事件 | 入 task_events |
|---|---|---|---|
| err | 操作失败/异常终态 | 目标失败、请求处理异常、打包失败 | ✓ |
| warn | 可自愈/降级/告警 | 重试、撞键 skip、完整性未过、配置缺失降级 | ✓ |
| info | 过程里程碑 | 决策结果、完整性通过、autoTune 应用 | ✓ |
| ok | 成功里程碑 | 目标完成、任务完成 | ✓ |
| step | 阶段切换 | ▶ 目标开始、↻ 续跑入队 | ✓ |
| head | 任务级标题 | 任务创建、CLI 起服横幅 | ✓ |
| dim | 细节噪音 | 重复合并、跳过原因明细 | ✓ |
| progress / raw | CLI 交互面 | 进度条、原样输出 | 仅 progress（经 EventBuffer 回解 {i,n}，queue.mjs:235-239） |

规则：`src/**` 禁止 `console.log`（grep 门：`Select-String -Path src\*.mjs,src\*\*.mjs,src\*\*\*.mjs -Pattern "console\.log"` 仅 core/log.mjs 命中）；一个事件一行、消息不含换行堆栈（堆栈取 `e.stack` 首行或 `e.message`）；带任务上下文的日志自动入 task_events 的机制（logContext ALS，queue.mjs:15）不变；跨文件注释引用**只写符号名不写行号**（F-47）。

### 4.3 参数校验入口（三层白名单，各司其职）

| 层 | 入口 | 职责 |
|---|---|---|
| L5 任务参数 | `server/paramsWhitelist.mjs` `sanitizeParams` | PARAM_NUM/PARAM_BOOL 白名单外键丢弃并 log.warn（F-09：autoTune 进 PARAM_BOOL；系统保留键 forceUrls/forceAll/forceReason/autoTuned 永不可注入，adminServer.mjs:233 冻结） |
| L1 系统配置 | `config/configStore.mjs` SCHEMA | 类型/min/max/mask 校验 + 脱敏占位符跳过（F-60：outputDir 增加 resolve 后必须位于 ROOT 内的约束） |
| L4 参数合成 | `engine/queue.mjs` `CODE_DEFAULTS` + `globalParams()` | 参数链基底：任务覆盖 > 全局 tunables > 代码默认（manager `#resolveParams`，manager.mjs:360-362）；F-26 的来源标记（maxDepthExplicit）在 L5 sanitizeParams 产生 |

`core/validate.mjs` 原语（零依赖）：`assert(cond, msg, ErrCtor=ValidationError)`、`requireString/requireInt({min,max})/requireBool/requireUrl/optionalXxx`——routes 层与 manager.submit 的目标规范化统一用它抛 ValidationError，替代散落的 `if (!x) { send(400) }` 样板。**校验只发生在 L5 入口与 engine submit 规范化两处；store 信任内层不做校验**（写入面收敛）。

### 4.4 命名约定

- 文件/目录 camelCase（`configStore.mjs`、`tocExtractor.mjs`）；路由文件后缀 `.routes.mjs`；常量 UPPER_SNAKE；类 PascalCase；私有方法 `#`；导出一律命名导出（**禁 default export**，第三方包互操作除外）。
- 契约函数改名即破坏性变更：`submit/listSyntheticTargets/resume/cancel/refetchTarget/getManager/startAdminServer` 签名冻结，新增能力一律 additive（新方法/新可选参数），删除须回写本 spec。
- 事件类型字符串复用 log 级别词表（§4.2），不得私造第四态。

### 4.5 参数分层 / 收敛判定 / 目标键 / 产物安全四项契约（v0.1.0 收口二轮，2026-10-10）

本轮对 ArchiveBox / Crawlee / Scrapy / Crawl4AI / repomix / simplecrawler 等同类项目做调研后落地。四项均为**契约钉死**（先立约定，再谈实现），实现现状逐条标注。

#### 4.5.1 参数分层：稀疏覆盖 + 冻结快照（借鉴 ArchiveBox）

参数链为 `CODE_DEFAULTS → globalParams() → task.params → target.params`（manager `#resolveParams`）。在此基础上钉死三条纪律：

| 纪律 | 内容 | 现状 |
|---|---|---|
| **稀疏覆盖** | 上层只存与下层的差异项，不存全量副本。落库的 `task.params_json` 即用户显式提交的覆盖（sanitizeParams 产物），非合并后的全量参数 | 已符合（tasks.routes.mjs:142-150 存 `sp.params`） |
| **冻结/实时二分** | 参数按「任务创建时即应定稿」与「每次执行都应取最新」分两类：身份类（UA、超时、重试、限流）随任务冻结；凭据类（账号矩阵 Cookie）与路径类（CHROMIUM_PATH）必须实时解析，不得冻结进任务行 | 部分符合：当前全部参数在任务行冻结；账号 Cookie 已实时解析（`cookieHeaderForUrl`），CHROMIUM_PATH 经 settings 现读 |
| **来源标记** | 用户显式设置的参数须带来源标记（F-26 的 `maxDepthExplicit`），使「用户显式 5」与「代码默认 5」可区分，下游以存在性判断替代数值哨兵 | 已落地（paramsWhitelist.mjs:22） |

> 落地提示：若后续新增凭据类或轮换类参数，按「冻结/实时二分」归入实时侧，并在 `#resolveParams` 注释中标注归类理由——这是 ArchiveBox 踩过坑后写在文档里的原话：「persona 的凭据轮换必须能到达后续 snapshot」。

#### 4.5.2 收敛判定：绝不假阳性，允许假阴性（借鉴 Crawlee）

Crawlee `RequestQueue.isFinished()` 的文档承诺是「可能偶尔返回假阴性，但绝不会返回假阳性」（因底层存储分布式）。本项目的对等物是**任务/目标终态收敛判定**（`#finishTaskIfTerminal` / `#judgeTerminalFromRows` / `#convergeTargetAndTask`），钉死同一方向：

- **允许**：漏判一次收敛，下一轮轮询/事件再收敛（T7-11 实测「resume 已 completed 任务后 12s 内自行收敛」即此类的良性表现）。
- **禁止**：在仍有未终态目标时判定任务终态——那会跳过未执行目标，属数据丢失。
- 推论：`claimTarget` 只领 `status='pending'` 且任务在 `queued/running` 的行；`interrupted` 目标永不被自动领取，只能经 resume 对账显式 requeue。这是「不误判完成」在数据侧的落地形态。

#### 4.5.3 目标键：uniqueKey 而非原始 URL（借鉴 Crawlee）

去重键 `dedupKey` 是唯一性判据（`uq_targets_inflight` 部分唯一索引只约束未终态实例），**不是** URL 本身。含义：

- 同一 URL 在不同键下可合法并存（如不同深度、不同 force 语义的重抓实例）；
- refetch 的 `forceUrls`/`forceAll` 走「同键目标置 pending 重跑」而非「建新键」——因此补抓不会与在跑实例撞键；
- 提交期撞键 → 合成 `skipped` 条目 + `conflictTaskId`，不 fail 整个任务（§6.1）。

#### 4.5.4 产物安全：临时目录清理 + 凭据形态扫描（借鉴 repomix，v0.1.0 收口二轮新增）

**缺口（修复前）**：repo/kb 通道把归档完整解包到站点目录内的 `_src`/`_kb`（含 `.md` 之外的全部文件：`.env`、配置、私钥），而产物直链打包的是**整个站点目录**（download.routes.mjs `tar.c({cwd: dir}, ['.'])`）——持 24h 直链者可获得原始仓库全部内容。这是信息泄露，非理论风险。

**修复（两段，均已在位）**：

1. **临时目录清理**：`pipeline.runStages` 增加 `ctx.tempDirs` 登记位（与 `planCtx` 共享同一数组），通道在 plan 期 push 解包目录与归档本体，`runStages` 以 `try/finally` 统一 `rm -rf`——**异常与协停路径同样清理**（失败任务若留下完整解包内容，与成功任务同样会进产物包）。kb 通道仅 tar 分支登记归档本体；zip/pdf/epub 分支的归档即交付件本身（章节说明件引用 `./知识库.zip`），删掉会破坏产物自描述，故不登记。
2. **凭据形态扫描**：`core/secrets.mjs` 在 repo/kb 的 `download` 阶段对文件内容扫描已知凭据格式，命中即抛错（按 pipeline 契约「通道阶段失败必须 throw」，由驱动计 `failures` 并发事件）。

扫描器的三条纪律（改动前必读）：

- **绝不回传匹配原文**：命中信息只含形态 id 与行号。错误消息会进 `task_events` 与日志，回传原文等于把凭据复制到第二个位置——与安全复审 S-02「API 面脱敏」同源，**脱敏必须在所有出口一致**。
- **高置信/通用二分**：固定前缀与私钥块（`sk-`/`AKIA`/`ghp_`/`xox`/`LTAI`/`AIza`/JWT/`-----BEGIN`）一律命中；`key: value` 通用赋值形态要求值长 ≥16、含数字、非占位符。要求「含数字」是为放过 `api_key: abcdefghijklmnop` 这类纯字母词，同时不漏 16 位纯数字口令。
- **可关**：任务级 `secretsScan`（PARAM_BOOL，默认 true）供误报时按任务关闭；误报代价是一个文件被拒 + 明确提示，漏报代价是密钥随产物包分发——按此不对称性定阈值。

覆盖边界（如实记录）：扫描接入 repo/kb 两个**文件型**通道；siteCrawl 产出来自公开网页正文，误报面更大且泄露面不同，**未接入**。

回归：`node tests/a4-secrets-cleanup.mjs`（扫描器 22 例 + 临时目录清理正常/异常两路径，共 26 项断言）。

#### 4.5.5 周期重新归档：调度写在 done 行的 next_run_at（借鉴 ArchiveBox，v0.1.0 收口二轮新增）

ArchiveBox 把 schedule 存进数据库、由常驻 orchestrator 到点物化为 Crawl 记录，明确「不再需要 host cron、用户 crontab 或独立 scheduler 容器」。本项目采用同构思路，但**不新增调度器进程**，而是复用既有 `next_run_at` + `claimTarget` 机制。

**核心设计：状态保持 `done`，只把下次时刻写进 `next_run_at`。**

| 方案 | 为何不选 |
|---|---|
| 完成即把状态改回 `pending` | ① `pending` 占 `uq_targets_inflight` 部分唯一索引，同 URL 会被其他任务提交挡成 skipped——周期监控不应锁死该 URL；② `#touchProgress` 的 done 计数归零，观测台显示「一个目标五种状态都不算」；③ 任务永不收敛 |
| 扩展 `claimTarget` 的 WHERE 让它领 done 行 | claimTarget 无语义上下文判断「是否为周期调度」，且任务状态门要求 queued/running，completed 任务领不到——仍需外部翻状态 |
| **done 行 + next_run_at + 到期 sweep** | 采用。done 不占唯一索引；progress/summary 语义不变；崩溃后 schedule 天然在库 |

- **登记**：目标完成时 `#scheduleRearchive` 写 `nextRunAt = now + rearchiveIntervalMs`（状态仍 done），并记事件。
- **到期**：`#sweepRearchive` 每 30s 调 `store.listDueRearchiveTargets`，把到期的 done 行翻回 `pending` + `nextRunAt=0` + 清租约；任务已终态则一并翻 `queued` 并清 `finishedAt`（与 `refetchTarget` 的终态复活同口径，T7-07 同源：旧 `finished_at` 会把完整性校验 [5a] 的时间窗上界停在过去，本轮新产物必误判失败）。
- **判定口径**：`status='done' AND next_run_at IS NOT NULL AND next_run_at <= now`。「done 且 next_run_at 非空」是 `#scheduleRearchive` 独有的写入形态（其他路径改写 done 行都不写 next_run_at），故无需 JOIN `params_json` 做字符串匹配。
- **取消不复活**：`canceled` 任务的目标永不入队（store 查询层排除 + sweep 双检）——finding #23：取消是显式终止意图。
- **崩溃后不提前**：`planResume` 的 `requeue` 对「pending 且 next_run_at 在未来」的行保留原时刻，不再一律重置为 0——resume 是用户显式续跑，不应把还没到点的周期调度提前触发。
- **参数**：`rearchiveIntervalMs`（PARAM_NUM，默认 0=不周期；API 层校验 0 或 60000～31536000000ms，越界 400）。引擎侧对越界值 clamp 到边界并记 warn 事件——静默丢弃会让用户以为「配了没生效」。
- **attempt 语义（P2 修复 2026-10-15 收口三轮）**：sweep 翻行时重置 `attempt=0`。周期重跑是「新一轮采集」而非「同一轮的重试」；不重置则 attempt 随轮次累计，达到 maxAttempts（API 层限 1-10）后目标被判 attempt_exhausted 永久 failed、`#scheduleRearchive` 不再登记，**周期调度静默停摆**——用户看到「监控跑了几轮就再也不跑」。观测周期重跑不得再用 attempt 计数（每轮都是 1），应以「目标开始执行事件翻倍」或 finishedAt 变化判定。
- **resume 不提前周期调度**：`planResume` 对「pending 且 next_run_at 在未来」的行返回 `keepSchedule` 集合，`manager.resume` 对集合内行跳过 `nextRunAt=Date.now()` 覆写——这些是失败重试的指数退避还没到点的行，resume 是用户显式续跑，不应把退避时刻提前。（P2 修复：原实现试图在 reconcile.requeue 内保留该时刻，但会被 manager.resume 无条件覆盖，属死代码；现改为判定结果上交。）
- **扫描周期 30s**：这是「到期 → 实际重跑」的最大延迟。间隔下限设 1 分钟即为此（避免扫描还没跑就到下一轮）。

回归：`node tests/a5-rearchive.mjs`（真实沙箱端到端：登记 → 到期重跑 → 两轮均收敛 completed → 同 URL 重提不被挡 → 越界 400）。

**踩坑记录（实现期实录，保留供后续维护者对照）**：sweep 的 setInterval 回调最初写成 `.catch(() => {})`，把 `store` 访问器名笔误（`all` 未定义，正确的是 `query`）吞得干干净净，表现为「周期归档配了却永远不重跑」且无任何线索。已改为 `log.dim` 记错下轮重试。**教训：后台定时任务的错误处理不得静默**——没有日志的定时任务等于没有定时任务。

#### 4.5.6 站点抓取合规与覆盖扩展：robotsTxt / sitemap / pagination 三模块（2026-10-31 审计轮新增）

本轮新增三个**纯函数模块**（零网络、零依赖、零 IO——网络与缓存全部留在接线层，模块只回答「给定输入 → 结构/判定」）与一个接线层，全部落在 `src/crawler/`。契约先行钉死如下；实现现状逐条标注。

**① `crawler/robotsTxt.mjs`——RFC 9309 robots.txt 纯解析/评估**

```js
parseRobots(text) → { groups:[{agents,allow,disallow,crawlDelay}], sitemaps }   // null/非字符串/空 → 空解析；畸形行跳过；绝不抛异常
evaluate(parsed, url, agent='*') → { allowed, rule, groupMatched }              // 畸形输入一律放行（fail-open，由调用方记账）
```

- 组选择：UA token 精确匹配（大小写不敏感，**未采用 RFC 的前缀扩散**——语义决策已写入代码注释并有测试固定）；多组命中取 token 最长（精确匹配下等长退化为文档序先者）；无命中回退 `*` 组；连 `*` 组都没有 → `groupMatched=false` 且放行。
- 规则匹配：路径取 pathname+search（hash 剔除、query 参与）；最长匹配优先、等长 Allow 优先（Google 姿态）；`*` 通配与 `$` 锚（逐段回溯取最深匹配前缀，10000 步回溯预算防畸形模式）；空 Disallow 保留为放行全部规则。
- 防御性：>8192 字符行截断、CRLF/LF/CR 混用、指令大小写混用、UA 行多 token 取首个（截到 RFC product-token 字符）、`#` 注释、UTF-8 BOM、crawl-delay 非法值 → null、未知指令静默忽略、顶层兜底 try/catch 绝不抛。
- 单测：`node tests/unit-robots.mjs`（29 通过 / 0 失败，2026-10-31 实测复跑）。

**② `crawler/sitemap.mjs`——sitemap.xml 纯解析**

```js
parseSitemapXml(text, opts?) → { urls:[{loc,lastmod}], children:[string], isIndex, truncated }   // 一律不抛异常
// opts 可选 { maxUrls = 500, base = '' }；base 仅在 loc 为相对地址时生效
```

- urlset → urls（lastmod 缺省 null；去重保序，重复 loc 不消耗 maxUrls 容量，超出置 truncated）；sitemapindex → children（**不递归**，children 同样经 base 解析并去重，下钻策略由调用方定）。
- **语义裁定（模块头注释声明）**：`truncated` 仅表达 maxUrls 上限截断；输入物理截断以空结构（truncated=false）表达——一词一义，避免与调用方自做的响应体大小截断混淆。
- 容错：命名空间前缀/标签大小写/CDATA/属性顺序/BOM/XML 声明/DOCTYPE/注释/实体解码（无分号与未知实体原样保留）；HTML 错误页、垃圾、物理截断文本一律返回空结构；手写单趟扫描器线性复杂度（正则仅一处锚定单字符类，无灾难性回溯）。
- 单测：`node tests/unit-sitemap.mjs`（20 通过 / 0 失败，2026-10-31 实测复跑）。

**③ `crawler/pagination.mjs`——分页模板识别（本文件是分页模板规范的唯一出处）**

```js
matchPageUrl(url) → { kind:'query'|'path', page, template } | null   // 识别两类模式：查询串型 ?page/?p/?pg（优先，键序 page > p > pg）与路径型 /page/N[/]
pageUrl(template, n) → string                                        // 第 n 页 URL；n 非 ≥1 安全整数抛 RangeError；非本模块产出格式返回 null
findRelNext(items) → string|null                                     // items 形如 [{href,rel}]，rel 按空白分词精确匹配（nexts/next-page 不误伤）
sameTemplate(a, b) → boolean                                         // 模板判同
```

- 模板约定：完整 http(s) URL，页码数字整体替换为 `{n}`（恰好一个）；查询串按参数名稳定排序（同口径 `naming.normalizeDedupKey`），同名页码键多次出现仅首个代换；hash 剥离、host/默认端口经 URL origin 规范化；userinfo 剥离复用 `httpInfra.stripUrlCredentials`（不重复实现）；除页码数字外原文保留（`/Page/2 → /Page/{n}/`）。
- 单测：`node tests/unit-pagination.mjs`（28 通过 / 0 失败，2026-10-31 实测复跑）。

**接线层 `crawler/robotsGate.mjs` 与三个功能的调用点**：

- **robots.txt 遵循**：接线层持有 run 作用域（进程级单槽，任务级有效，host 缓存 + 在途去重）；模式解析 `resolveRobotsMode` = 任务参数 robotsMode > 全局配置 robotsMode > `'log'`。作用域激活点仅两处——`recon()` 入口（`recon.mjs:253-260`，orchestrator/autonomous 透传 params）与 siteCrawl 通道 run 入口（`base.mjs:243`，仅 `adapter.channel==='crawl'`；api/kb/repo 三通道为 no-op）。评估点四处——`timedFetch` 首跳（`httpInfra.mjs:319`）与每个重定向跳（`:355`）、`fetchHtmlRendered` page.goto 前（`:565`）、`detectApiViaBrowser` 入口（`recon.mjs:204`）。robots.txt 自取走 `timedFetch`（超时 min(requestTimeout,10s)、`readCapped` 64KB、`robotsBypass` 防递归）。模式语义：`log` 仅记事件（前缀 `robots_skip`/`robots_unavailable`，落 task_events，同 host 同规则首次）；`enforce` 命中抛 `RobotsBlockedError`（nonRetryable，按失败单元计数，不重试）；robots.txt 4xx=无限制；5xx/网络错误=enforce 禁止、log 仅记录；`off` 不建作用域完全不请求。
- **sitemap 发现导入**（siteCrawl.plan，`siteCrawl.mjs:25-33,54-110,246-258`）：触发 = empty_toc 自动发现（robots.txt `Sitemap:` 行经 `getRobotsInfo` 复用 run 缓存 + `/sitemap.xml` + `/sitemap_index.xml`，共享 ≤3 次抓取预算；`off` 模式不请求 robots.txt 仅回退常见路径）或任务参数 `sitemapUrl` 显式导入（独立 ≤3 预算，TOC 非空也生效）。≤500 URL、children 最多下钻一层、全部限同 host（防跨站抓取放大）；导入为「Sitemap 导入」独立栏目章节，`unit.params={fromSitemap:true}` 只导入不跟随；导入成功后 empty_toc/no_chapters 异常按导入后状态判定。
- **列表分页展开**（siteCrawl.plan，extractToc 与 seenUrls 过滤之后，`siteCrawl.mjs:133-215,260-267`）：抽取链接经 `matchPageUrl` 识别模板、`sameTemplate` 判同；从第 2 页起展开（rel=next 优先——`<a rel>`/`<link rel>` 经 `findRelNext` 精确分词，否则 `pageUrl(template, n+1)`），收割新章节（含扁平列表页落在栏目级的链接）追加到模板归属栏目、写入 `00_栏目目录.md` 并逐页落账本（与完整性校验「TOC 声明=账本数」同语义）；预算 = `paginationBudget`（默认 100，0=关闭），跨模板共享一个全局计数器；抓取失败/回环/无新链接即止损。
- **参数与配置**：全局 `robotsMode='log'`（SCHEMA 枚举 log/enforce/off）、`paginationBudget=100`（int 0–10000）落在 `configStore.mjs:34-35,70-71`；`queue.mjs CODE_DEFAULTS:36-37` 映射进参数链；任务参数白名单 `paramsWhitelist.mjs` 增 `PARAM_STR=['robotsMode','sitemapUrl']`（sitemapUrl 仅 http/https 放行）与 `PARAM_NUM` 增 `paginationBudget`（0 合法）；`admin.html` 采集引擎参数卡片新增 cfg_robots 下拉与 cfg_paginationBudget 输入。

---

## 5. 四域实施所有权边界表（并行协作的核心）

### 5.1 协作协议（零沟通的五条规则）

1. **时序**：目录重构工程师交付 §2+§3+§7 步骤 1–4 并通过 smoke 后，四域才开工；重构期间四域不动任何代码。
2. **路径即主权**：四域各自只允许修改 §5.2 表中「拥有」列的文件；`src/core/**`、`run.mjs`、`tests/**`、`docs/**` 为冻结区——改动需求一律走跨域评审（escalate 到总规划），不得擅改。
3. **契约先行**：跨域调用只允许调用 §5.3 钉死的签名；契约缺口（如需新 store 访问器）在钉死清单追加编号 C-xx 并同步双方，不得单侧实现私有接口。
4. **合并门**：每域交付前必跑 `node run.mjs --selftest` + `node tests/smoke.mjs`；触碰对方路径的 diff 直接拒绝合并。
5. **F 条目跨域拆分**：跨域条目（F-02/F-04/F-05/F-06/F-08/F-09/F-14/F-27/F-28/F-53/F-54/F-61）已按 §5.2 拆到文件粒度，各域只做自己名下的部分，接口靠 §5.3。

### 5.2 所有权边界表

| 域 | 拥有路径（重构后） | 文件清单 | 名下 F 条目（按文件拆分后归属） | 禁止触碰 |
|---|---|---|---|---|
| **服务层** | `src/server/**`、`src/config/**` | adminServer.mjs、app.mjs、router.mjs、auth.mjs、httpKit.mjs、views.mjs、paramsWhitelist.mjs、feishuAuth.mjs、feishuService.mjs、routes/×8；config/config.mjs、config/configStore.mjs | F-01（首登强制改密/compose 绑定/条件打印）、F-05 服务侧（删轮询改用 C-1）、F-10 服务侧（空串不覆盖已存 llmApiKey）、F-13（填充新结构）、F-14 服务侧（删 DB 兜底；pause 透传 C-2，resume 解冻透传 C-9，`unfrozen` 字段由 C-9 供给）、F-27 服务侧（过滤/分页下推 store + total）、F-28 服务侧（afterSeq）、F-31（路由决策）、F-46、F-48、F-53 服务侧、F-55/F-56/F-57/F-58/F-59/F-60、F-61 服务侧 | engine/crawler/channels/db/core/tests |
| **引擎层** | `src/engine/**` | manager.mjs、taskMirror.mjs、autoTune.mjs、queue.mjs、pipeline.mjs、reconcile.mjs、integrity.mjs | F-03、F-04 引擎侧（refetchTarget 状态拒绝）、F-05 引擎侧（C-1 create 句柄）、F-06 引擎侧（stats 节流改事件驱动）、F-08 引擎侧（buildFetchCtx 静态分支 cookie 注入）、F-09 引擎侧（任务级 autoTune 消费）、F-14 引擎侧（C-2 pause 契约 + C-9 unfreeze 原语）、F-18、F-19、F-22、F-29 引擎侧（canceled 目标入队语义）、F-30 引擎侧（EventBuffer 热更新）、F-40 | server/crawler/channels/db/core/tests |
| **采集层** | `src/crawler/**`、`src/channels/**` | httpInfra.mjs、recon.mjs、orchestrator.mjs、autonomous.mjs、llmAgent.mjs、webSearch.mjs、assets.mjs、converter.mjs、tocExtractor.mjs；registry.mjs、base.mjs、apiClient.mjs、kbDownload.mjs、repoMirror.mjs、siteCrawl.mjs | F-02（assertPublicUrl 全触点）、F-07、F-08 采集侧（kb/repo binary 传 cookieHeader）、F-12、F-17（注册表消费端）、F-20、F-21、F-23、F-24、F-25、F-26、F-30 采集侧（setProbeCacheTtl 接线或删）、F-34、F-35、F-37、F-38、F-39、F-43 采集侧死导出、F-47 采集侧注释 | server/engine/db/core/tests |
| **数据层×前端** | `src/db/**`、`public/admin.html` | db/store.mjs、db/migrate.mjs；public/admin.html | F-04 数据侧（claimTarget 租约校验）、F-06 数据侧（targets COUNT 访问器 C-3）、F-10 前端侧（llmApiKey 留空不提交）、F-11、F-27 前端侧（total 翻页约束）、F-28 前端侧、F-31 前端侧（output 入口）、F-32、F-33、F-36、F-41、F-53 数据侧、F-54、F-61 数据侧（deleteAllSessions C-4） | server/engine/crawler/channels/core/tests |

> 前端 admin.html 的 5 项（F-11/F-32/F-33/F-36 + F-27/F-28/F-31 的前端半）与数据层 2+4 项体量最小，故并为第四工程师；若排期冲突可再拆，但路径主权规则不变。

### 5.3 跨域契约钉死清单（并行期唯一合法接口面）

| 编号 | 契约签名 | 提供方→消费方 | 服务条目 |
|---|---|---|---|
| C-1 | `manager.create(payload) → Promise<{ taskId, downloadToken, name }>`（落库即 resolve，不 await 终态；`submit()` 语义不变） | 引擎 → 服务 | F-05 |
| C-2 | `manager.pause(taskId) → Promise<{ deferred: number }>`（任务级冻结，领取闸拒绝该任务目标；resume 清除）。**deferred 口径钉死**：返回值 = 引擎冻结登记的目标数，即路由响应的 `deferred` 字段；服务层不再做 next_run_at 远期启发式统计（adminServer.mjs:776-777 随 DB 兜底一并删除） | 引擎 → 服务 | F-14 |
| C-9 | `manager.unfreeze(taskId) → Promise<{ unfrozen: number }>`（resume 路由解冻原语：清除 C-2 冻结登记并返回数量；对 queued/running 的暂停场景任务不 throw——与 `manager.resume` :491 仅受理非进行中任务的语义分工）。resume 响应的 `unfrozen` 字段改由本契约供给，`resumable`/`skipped` 计数仍为服务层 DB 只读统计。**设 C-9 的理由**：现行 `unfrozen` 唯一生产点是 adminServer.mjs:722-728 直写解冻，F-14 删除该兜底后字段无来源；tests/e2e/taskEngine/t3-run.mjs:306 断言 `rs.json.unfrozen >= 1`（:292 断言 `deferred >= 1`），tests/** 为冻结区不可改，故字段必须保留且由引擎侧原语供给 | 引擎 → 服务 | F-14 |
| C-3 | `store.countTargets({ status }) → number`（SQL COUNT 聚合） | 数据 → 引擎 | F-06 |
| C-4 | `store.deleteAllSessions() → number`；`store.claimTarget` 对持活跃租约行不领取 | 数据 → 服务/引擎 | F-61/F-04 |
| C-5 | `httpInfra.assertPublicUrl(url) → void`（违规 throw `AppError('ForbiddenError')` 形态的 UrlPolicyError） | 采集 → 引擎（pipeline binary/image）、采集内部（assets/llmAgent） | F-02/F-39 |
| C-6 | `httpInfra.timedFetch/fetchHtml/fetchHtmlSmart/fetchHtmlRendered/acquireBrowser`（原 recon 导出名不变，仅模块位移） | 采集 → 引擎（pipeline.mjs:8 现有 import 改源）、采集内部 | F-16/F-35 |
| C-7 | `core/contract.mjs` 全部导出（§3.5）与 `core/hash.mjs sha256Hex`、`core/paths.mjs` 全部导出 | 重构基线 → 四域 | F-42 |
| C-8 | 事件级别词表与 `_task.json` 镜像形状（§4.2 / taskMirror 现形状 additive） | 引擎 → 服务/前端 | F-19/F-27/F-28 |

### 5.4 域间等待关系（唯一两处串行点，其余全并行）

1. **服务层 F-05/F-14 代码先行按 C-1/C-2 编写，联调等引擎交付**——服务侧先落路由表结构与其余 14 项不被阻塞。
2. **采集层 F-02 闸门先于本域一切 fetch 触点改动合入**（httpInfra 由重构工程师建文件骨架并留 assertPublicUrl 抛桩，采集域第一个 PR 填充实现）。
3. 数据层 F-54（token 哈希 schema）先行于服务层 F-57 直链改造（iteration-plan §2.1-5）；服务层直链三轨兼容轨在哈希迁移落地前不得删除。

---

## 6. 拓展预留

### 6.1 新通道注册点（F-17）：`src/channels/registry.mjs`

```js
// 重构工程师建骨架；采集域填充 description/heuristics 消费
import * as apiClient from './apiClient.mjs';
import * as kbDownload from './kbDownload.mjs';
import * as repoMirror from './repoMirror.mjs';
import * as siteCrawl from './siteCrawl.mjs';
export const CHANNELS = {
  api:   { module: apiClient,   description: '官方 API 直取',      heuristics: 'openapi/swagger/api 路径' },
  kb:    { module: kbDownload,  description: '知识库归档下载',     heuristics: 'zip/tarball/epub 下载位' },
  repo:  { module: repoMirror,  description: '文档源码仓库镜像',   heuristics: 'github/gitee docs 仓库' },
  crawl: { module: siteCrawl,   description: '站点抓取',           heuristics: 'HTML 目录树' },
};
export function resolveChannel(name) { return CHANNELS[name]?.module ?? null; }
export function channelPromptCatalog() { /* llmAgent SYSTEM_PROMPT 词表唯一来源 */ }
export function heuristicChannel(url, reconReport) { /* 无 key 兜底决策树唯一来源（llmAgent.mjs:254-268 现硬编码迁入） */ }
```

消费改造（采集域执行）：`orchestrator.mjs:24-31` 与 `autonomous.mjs:18-20` 的两份 pickChannel 删除，改 `resolveChannel(decision.channel)`；`llmAgent.mjs:157-161` prompt 词表与 :254-268 兜底树改从 registry 消费。**验收**：新增第五通道（如 rss）= 新建 `channels/rss.mjs`（stageAdapter+run）+ registry 一行注册，其余文件零改动。

### 6.2 参数扩展点（三处白名单 + 一条 reload 订阅）

- 新任务级参数：`queue.mjs CODE_DEFAULTS` 加键（引擎域）→ `paramsWhitelist PARAM_NUM/PARAM_BOOL` 加键（服务域）→ 需要 LLM autoTune 时在 `engine/autoTune.mjs` 增消费。
- 新全局 tunable：`configStore SCHEMA` 加条目 → `queue.mjs:52` 的键名映射表加一行。
- 配置热生效通道：`config/config.mjs` 增 `subscribeReload(fn)`（reload 时广播）；EventBuffer 的 batchSize/flushIntervalMs（queue.mjs:204-206 启动一次性读取，F-30）与 httpInfra 的 UA/timeout 现读（F-35）经此收敛。预留 `params` 来源标记字段位（F-26 的 maxDepthExplicit 在 sanitizeParams 产出，下游以存在性判断替代数值哨兵）。

### 6.3 多场景适配的接口位置

| 场景 | 现支撑 | 未来接入点（已钉位置，不实现） |
|---|---|---|
| **CLI**（run.mjs URL/关键词模式） | crawler 直驱、零 HTTP | F-16 后 CLI 纯抓取路径零 DB 依赖（现状 recon.mjs:11 静态触库会在 CLI 下静默建 data/app.db——拆分后消除）；CLI 参数解析集中在 run.mjs:3-13，新增旗标不进 server |
| **容器**（Dockerfile/compose） | HOST env、CHROMIUM_PATH、volume 挂 data/output | 全部 fs 路径经 `core/paths.ROOT`（容器内 `/app`）；F-01 的 compose 默认 `127.0.0.1:8787` 修订在部署面完成 |
| **未来多租户** | 单管理员模型（无租户概念遍布代码） | 预留三点：① `server/auth.mjs authCtx` 返回值加 `identity` 字段位（当前 `{token}`）；② `core/contract.normalizeDedupKey(type, target)` 加可选第三参 `scope`（键前缀）；③ `engine/manager #admission`（manager.mjs:119-130）为配额钩子位。schema 层面 tasks/task_targets 加 `tenant_id` 走 migrate v4，禁止提前建列 |

---

## 7. 渐进式落地步骤与验证（重构工程师执行；每步末两条命令必须绿）

| 步骤 | 内容 | 验证 |
|---|---|---|
| **S1 纯移动** | §2.2 全部位移 + §2.4 全部 import/路径修正 + §2.5 残骸清理。**零逻辑改动** | `node run.mjs --selftest`；`node tests/smoke.mjs` |
| **S2 core 建基线** | 新建 core/{paths,hash,contract,errors,validate,log,naming,manifest}；四处 __dirname 收敛（§2.3，含 migrate.mjs:15-17）；F-42 副本删除（pk/fld 双形态入 contract，语义逐字冻结）；F-15 命名移层 | 同上 + §1.3 五条 grep 门 |
| **S3 server 拆分** | §3.1 机械拆分（行为逐字保留，路由匹配顺序语义用「字面量优先」等价替换）；F-44/F-46 随拆分落 | 同上 |
| **S4 engine/crawler 拆分** | §3.2 manager 拆分、§3.3 recon 拆分（assertPublicUrl 先以抛桩占位）、§3.4 base 瘦身（F-45 删回退） | 同上 + bench `node tests/bench.mjs --task` 可选跑通（bench 4 处功能性路径 :45/:148/:165/:166 已在 S1 按 §2.4 适配；:45 漏改时本验收会**静默假绿**——existsSync 恒 false 走 taskAvailable:false 分支，须另查输出含「task 阶段开始」字样方为真跑） |
| **S5 四域并行** | 按 §5 所有权表与 §5.3 契约开工；每域合并门 = selftest + smoke + 本域 grep 门 | 全局回归按 iteration-plan §3.2 分域验收口径 |

兼容性承诺（验收即断言）：S1–S4 完成后，`node run.mjs admin`（smoke/e2e/compose 同链路）、`node run.mjs --selftest`、`node run.mjs --fixture`、`node tests/smoke.mjs` 全部保持可用且行为不变；`package.json` 依赖树零变化（`npm audit` 基线 `found 0 vulnerabilities` 复核）。

## 8. 本方案实证记录

- 全部 27 个 src 模块的 import/export 清单、四类契约副本行号、adminServer 路由行号段、manager/recon/base 拆分行号段：本轮逐一读源核对（`src/adminServer.mjs` 924 行全文、`src/taskEngine/manager.mjs` 785 行全文、`src/channels/base.mjs:228-327`、`src/recon.mjs:1-50`、`src/taskEngine/queue.mjs:1-70/196-240`、`src/taskEngine/pipeline.mjs:55-134`、`src/db/store.mjs:1-75`、`src/db/migrate.mjs:150-179`、`src/llmAgent.mjs:40-159`、`src/orchestrator.mjs`、`src/autonomous.mjs` 全文，及 tests 三文件与 run.mjs 全文）。
- 基线命令实测：`node --version` → v24.21.0；`node run.mjs --selftest` → 全部通过（cheerio/turndown/tar/openai/playwright-core 可加载，LLM 配置读取正常）。
- 未执行项（如实声明）：`node tests/smoke.mjs` 与 `tests/bench.mjs` 本轮**未运行**（smoke 会写 `data/tmp-smoke` 沙箱，重构基线由重构工程师在 S1 首步建立）；`npm audit` 本轮未复跑（沿用 iteration-plan §0.4 汇总员实测 `found 0 vulnerabilities`）。
- 评审轮新增实证：`tests/bench.mjs:40-50/:130-160/:210-231/:300-314`（:45 TASK_ENGINE_FILE、:148 isolateLlm import、:217/:226 消费点、:306-314 main 兜底）、`src/db/migrate.mjs:1-60`（:15-17 推导、:53-59 readConfigJson/readOutputDir）、`tests/e2e/taskEngine/t3-run.mjs:280-317`（:292 deferred 断言、:306 unfrozen 断言）；adminServer.mjs:88 fld 与 manager.mjs:28 pk 的回退语义差异出自既读全文。
- 门 5 复测命令与输出：`Select-String -Path src\*.mjs,src\*\*.mjs -Pattern 'fileURLToPath\(import\.meta\.url\)'` → 命中 4 处：adminServer.mjs:30、configStore.mjs:12、migrate.mjs:15、store.mjs:12（§2.3 据此补第 4 行）。

### 8.1 修订记录（v0.1.0-R1，独立评审 6 项全采纳）

| # | 评审发现 | 修订落点 |
|---|---|---|
| R1-1 | bench.mjs:148 config.mjs 功能性 import 遗漏（isolateLlm 挂 → ###BENCH### 空 + exitCode 1） | §2.4 bench 行补 :148 改 `src/config/config.mjs`，含漏改后果链 |
| R1-2 | bench.mjs:45 TASK_ENGINE_FILE 功能性路径遗漏（task 阶段静默 taskAvailable:false） | §2.4 bench 行补 :45 改 `src/engine/manager.mjs`；§7 S4 验收加「须查输出含『task 阶段开始』防静默假绿」 |
| R1-3 | §2.3 漏 migrate.mjs:15-17，且 readOutputDir 不用 ROOT 的错误指令；门 5 实测 4 命中 | §2.3 补第 4 行（migrate 改 import paths.CONFIG_PATH）；删除 readOutputDir 改 ROOT 的错误指令并注明其用 CWD 相对 `./output`；§7 S2 同步「四处」 |
| R1-4 | F-14 删 resume 直写解冻后 `unfrozen` 字段无生产点，t3-run.mjs:306 断言不可满足且 tests 冻结 | §5.3 新增 C-9 `manager.unfreeze(taskId)→{unfrozen}`（引擎冻结/解冻登记原语），C-2 补 deferred 口径钉死；§1.2 规则 5 与 §5.2 服务层/引擎层 F-14 行同步引用 |
| R1-5 | adminServer.mjs:904 兜底懒加载动态 import 未列入映射（漏改 → engine=null 全 503 且冒烟不暴露） | §3.1 :889-924 行明列 :904 改 `'../engine/manager.mjs'`；:247-335 行补 :295 同型引用的 S1 处置 |
| R1-6 | §3.1 pk/fld 合并指令语义不等价（fld null 回退 vs pk undefined 跳 null），换用将使 JSON 响应丢键 | §3.1 撤销合并指令；§3.5 contract 同时导出 pk/fld 双形态并逐字冻结各自语义，注明 F-42 收敛对象仅为逐字相同副本 |
