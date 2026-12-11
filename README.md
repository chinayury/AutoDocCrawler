# AutoDocCrawler

[![License: AGPL-3.0-or-later](https://img.shields.io/badge/License-AGPL--3.0--or--later-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933.svg)](https://nodejs.org/)
[![Tests](https://github.com/chinayury/AutoDocCrawler/actions/workflows/ci.yml/badge.svg)](https://github.com/chinayury/AutoDocCrawler/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/chinayury/AutoDocCrawler?include_prereleases&style=flat-square)](https://github.com/chinayury/AutoDocCrawler/releases)

**把文档站变成可维护的知识资产。**

输入 URL 或产品关键词，自动完成「侦察 → 采集 → 转换 → 校验 → 归档」，并可一键发布到 WordPress、将正文图片转存到 MinIO / S3。支持官方 API、知识库下载、repo 镜像和 HTML 站点四通道采集，内置任务续跑、完整性校验、定时发布与凭据保险库。

| 管理后台 | WordPress 发布工作台 |
|---|---|
| ![AutoDocCrawler 管理后台](docs/assets/admin-dashboard.png) | ![AutoDocCrawler WordPress 发布工作台](docs/assets/admin-publish.png) |

![AutoDocCrawler 工作流演示](docs/assets/workflow-demo.gif)

> 截图与动画来自隔离 Demo 实例，仅用于展示界面与操作流程。

## 适用场景

- **文档站镜像**：把产品文档、API 参考、教程站转为可浏览、可下载的 Markdown 知识库。
- **内容迁移**：从旧文档站、知识库或 repo 镜像迁移内容到 WordPress。
- **批量发布**：定时、幂等地发布章节文章，自动处理图片、分类、链接与冲突。
- **RAG / 企业知识库**：生成结构化 Markdown 与清单文件，作为后续向量化或归档输入。

## 目录

- [技术栈](#技术栈)
- [核心能力](#核心能力)
- [快速开始](#快速开始)
- [Docker](#docker)
- [配置](#配置)
- [测试](#测试)
- [常见问题](#常见问题)
- [路线图与贡献](#路线图与贡献)
- [负责任使用](#负责任使用)
- [文档](#文档)
- [许可与信息](#许可与信息)

## 技术栈

- 运行时：Node.js ESM，`node:sqlite` 为硬性依赖（**Node ≥22.13.0 或 ≥23.4.0**，推荐 24）
- 依赖：纯 JS，无原生编译；`playwright-core` 为可选依赖（仅 SPA 渲染需要）
- 版本：以 `package.json`（权威）与 `VERSION`（打包/部署脚本读取）为准，运行时通过 `GET /api/health` 动态返回

## 核心能力

|能力 |说明 |
|---|---|
|任务 /目标两级模型 |单任务、批量目标、多任务组统一入队；目标级状态、优先级、租约与重试；撞键目标标记 `skipped`，不阻塞同批其他目标；URL 变体（www / http(s) / 尾斜杠 / index.html）归一为同一去重键，同页不同拼写不再重复抓取发布 |
|五阶段引擎 | `plan → download → convert → store → record`（`src/engine/pipeline.mjs`），四通道共用；每 host令牌桶限流、指数退避、事件批量落库；失败按原因分类计数（超时 /429 限流 /渲染回退 /解析失败各设上限），单类失败不再耗尽任务级重试额度 |
|持久化与续跑 |任务 /目标 /事件落 SQLite（WAL）；进程崩溃后启动对账把残留标记为 `interrupted`，`resume`只补未完成目标；僵尸租约按条件 SQL 一次取齐回收 |
|周期重新归档 |任务参数 `rearchiveIntervalMs`：目标完成后登记下次重跑时间，到期由引擎自动重抓，无需外部 cron；`0` =不周期 |
|完整性校验 |逐目标校验记录条数、必需字段、内容截断、分页完整性、时间范围；并列 `content_fidelity` 转换保真门禁（纯文本字数损失率 + 围栏/表格守恒，损失 >15% 记 ERROR 警报） |
|四通道采集 | `api`（官方 API）> `kb`（知识库归档下载）> `repo`（repo镜像 tarball）> `crawl`（HTML站点抓取）；注册表 `src/channels/registry.mjs`是通道清单与兜底决策的唯一来源 |
|站点抓取合规 | robots.txt（RFC9309，`log` / `enforce` / `off`，默认 `log`；采集页显著提示当前模式与后果）、sitemap发现或显式导入（lastmod 三段合理性校验：epoch 占位 /「now 戳」/ 超未来值回落全量对比）、列表分页展开、抓取范围 `includePaths` / `excludePaths` 白黑名单；目标站 429 按 `Retry-After` 全域暂停退让，`enforce` 模式消费 `Crawl-delay` 节律；200 状态反爬挑战页内容级检测（cloudflare / awswaf / Incapsula 特征表）按软失败分流重试 |
|转换质量 | `cheerio`抽正文 + `turndown` / GFM转 Markdown；代码围栏写入语言标注（data-language / language-*）、WordPress 块形态互逆规则（wp-block-code / iframe 缩略图降级）、表格 colspan/rowspan 钳制 + 数据表/布局表判分、主内容提空自动回退全文、H1 前残留内容后置 `---`、≥8 条链接的列表折叠 `<details>`、五因子复合剪枝（opt-in）、相邻块去重、转换指纹 `contentVersion` |
|凭据保险库 |账号矩阵保存站点 Cookie，按域名后缀自动匹配携带；Cookie可选 AES-256-GCM加密（`DC_CREDENTIAL_KEY`）；账号健康度状态机：错误分计分（成功自愈衰减）、达阈值自动退役停用，凭据页展示健康度徽章 |
| LLM智能链路（可选） |关键词自主模式：发现官网 →侦察 →决策 →执行 →自愈；未配置 Key时退化为规则决策树。文本模型与生图模型独立，供应商支持 SenseNova / MiniMax /自定义 OpenAI兼容端点 |
| WordPress发布（可选） |任务产物批量发布（逐章节 /站点合一、草稿 /发布 /私密 /待审、试运行、远端漂移对账）+ 发布工作台单篇发布、文章检索与按 ID更新、标题/slug查重、媒体库上传、两步连接体检、定时发布；发布正确性四件套：正文图片上传失败判整体失败（fail-closed，指纹不落下次自动重发）、远端 sha 幂等闸（远端已是本版本跳过无谓重写）、双侧变更冲突拦截（`wpConflictPolicy: skip` 默认跳过 / `overwrite` 覆盖，防覆盖人工编辑）、章节间站内链接自动改写为已发布文章 permalink；图片 sidecar（内容 hash→mediaId）防跨发布重复上传媒体库 |
| 定时发布策略 | `publish` 文章的发布时间排布策略：`off` 每日一篇（默认，逐字节兼容）/ `fixed` 定点时刻 / `random` 随机时段；入口在**参数中心 · WordPress 发布通道**（策略下拉 + 每天篇数 + 定点列表 /随机时段 + 起始时刻），任务批量发布与发布工作台共用同一份策略、各自独立计数，仅 `publish` 排程、手填日期优先、重启续增；未来时间交由 WordPress 原生定时（自动转 `future`，wp-cron 到期发布） |
|守护调度（可选） | `node run.mjs admin --daemon` 常驻守护模式：每 15s 写 kv 心跳、轮询停止标志优雅退出（无 HTTP 面）；发布中心「定时发布调度」卡实时展示「调度器存活 / 最后活动时间」，一键停止调度 |
| MinIO / S3图床 |正文图片按内容哈希去重上传；冲突策略 `rename` / `overwrite` / `skip`；外链支持公开直链或预签名；连接自检自动建桶（桶缺失时 PUT 创建，`public` 外链附带尝试公读桶策略）；endpoint 支持反代子路径前缀 |
|安全面 | Bearer会话（DB持久化、改密吊销旧会话、token 以 sha256 摘要入库）、首登强制改密门、登录限流与账号级阈值（锁定期延迟惩罚）、Host/Origin白名单、受信代理 XFF 右起解析（客户端不可伪造）、SSRF闸（私网/环回/云元数据、重定向逐跳复检、浏览器渲染路径覆盖、生图外链下载复检）、下载直链24h TTL +常数时间比较、安全响应头 |

## 架构

```
CLI / admin HTTP
 │
src/server/ L5表现层：路由、鉴权、HTTP封装、视图与参数白名单
 │
src/engine/ L4引擎：manager（调度/租约）/ queue（限流/事件）/ pipeline（五阶段）
 │ reconcile（启动对账）/ integrity（完整性校验）
src/crawler/ L4采集：recon / orchestrator / autonomous / httpInfra / converter
 │ robotsTxt / robotsGate / sitemap / pagination / metadata / assets
src/channels/ L4通道：registry / base / apiClient / kbDownload / repoMirror / siteCrawl
src/publisher/ L4发布：markdownToWp / wpClient / wpPublishFlow / wpDiagnose
 │ minioStore / imageGen / wpFeaturedImage / schedule / autoPublish / publish
src/db/ L3数据：store（唯一触库层）/ migrate（schema与迁移，当前 v5）
src/core/ L2工具：log / naming / manifest / paths / secrets
src/config/ L1配置：config（运行时快照）/ configStore（持久化、脱敏、可选加密）
```

分层规则：上层只调下层；`core`仅依赖 Node内置；`db`是唯一 `node:sqlite`触点；`crawler` / `channels`零静态触库；暂停、续跑、租约语义只存在于 `engine/`。完整设计见 [文档索引中的架构规格](docs/README.md)。

## 目录

|路径 |职责 |
|---|---|
| `run.mjs` |唯一入口：`admin`（含 `--daemon` 守护模式）/ `--selftest` / `--fixture` / URL /关键词 |
| `src/server/` | admin HTTP服务、`routes/*.routes.mjs`、鉴权、错误映射、参数白名单 |
| `src/engine/` |任务生命周期、队列、五阶段流水线、启动对账、完整性校验 |
| `src/crawler/` |请求与限流、robots、sitemap、分页、目录抽取、HTML→Markdown、LLM与自主链路 |
| `src/channels/` |四通道适配与注册表 |
| `src/publisher/` | WordPress客户端与发布编排、MinIO图床、生图、排程 |
| `src/db/` | SQLite访问层与迁移 |
| `src/core/` |路径、命名、台账、日志、凭据扫描等纯工具 |
| `src/config/` |配置默认值、校验、持久化与脱敏 |
| `public/admin.html` |管理后台单页（登录 +五个页签，视觉体系 V5「曜岩·暖纸」，含纯表现层动效脚本） |
| `fixture-site/` |离线夹具站，`--fixture`零网络验证用 |
| `tests/` |冒烟、单元、e2e、golden、bench |
| `data/` |运行时：`config.json`、`app.db`（勿手改） |
| `output/` |采集产物（默认） |

## 快速开始

```bash
#1.安装依赖（版本已锁定在 package-lock.json）
npm ci

#2.自检依赖是否可用
npm run selftest

#3.启动管理后台（首次启动建议设置至少 8 位管理员密码）
export ADMIN_PASSWORD='<至少8位密码>'   # macOS / Linux
# PowerShell: $env:ADMIN_PASSWORD='<至少8位密码>'
npm run admin
```

浏览器打开 `http://127.0.0.1:8787/`。**首次登录后立即在「参数中心 · 访问与安全」改密**：使用初始密码时，非回环来源访问除 `/api/config`、`/api/logout` 外的接口会被首登门拒绝（403），改密后自动解除，并吊销其他旧会话。

离线验证（零网络、零 Key）：

```bash
npm run fixture
#产物落在 output/01_Fixture示例站/：目录 Markdown、章节 Markdown、本地化图片、_manifest.json
```

示例产物结构：

```text
output/01_Fixture示例站/
├── 00_目录.md
├── 01_快速开始.md
├── 02_核心功能.md
├── assets/
│   └── diagram.svg
└── _manifest.json
```

不启动后台也可直接用 CLI：

```bash
node run.mjs <url> # URL模式：侦察 →决策 →执行
node run.mjs <关键词> #关键词模式：自主发现 →爬取 →自愈
node run.mjs --selftest #依赖与配置自检
node run.mjs --fixture #离线全链路
node run.mjs admin --port 9000 --tasks
node run.mjs admin --daemon #守护模式：常驻调度引擎（kv 心跳 + 停止标志优雅退出，无 HTTP 面）
#通用选项：--output <dir> --no-images --no-llm --idx <n> --site-name <name> --port <n>
```

`--idx`必须 ≥1的整数、`--port`必须1–65535、`--site-name`不可为空串；非法值直接报错退出，不静默回落。`--output` 指定目录、`--no-llm` 关闭 LLM 链路均为显式意图：显式 env（含 CLI 写入的 `OUTPUT_DIR`/清空的 `LLM_*`）优先于 `data/config.json` 中的同名配置，不被配置文件静默压过。

## Docker

```bash
export ADMIN_PASSWORD='<至少8位密码>'   # macOS / Linux
# PowerShell: $env:ADMIN_PASSWORD='<至少8位密码>'
docker compose up -d --build
#访问 http://127.0.0.1:8787/
```

- 镜像基于 `node:24-slim`，内置系统 Chromium，`CHROMIUM_PATH=/usr/bin/chromium`
- `./data`与 `./output`绑定挂载，重建容器不丢配置、任务库与产物
- 生产部署务必在 compose的 `environment`（或宿主机 `.env`）中设置 `ADMIN_PASSWORD`、`CONFIG_CRYPTO_KEY`、`DC_CREDENTIAL_KEY`；否则初始口令风险与敏感字段明文落盘风险都会增加
- 经域名或反向代理访问后台时设置 `ADMIN_ALLOWED_HOSTS`，并配置受信代理白名单 `trustedProxy`（`data/config.json` 配置键；当前管理台页面未提供该输入项，见 docs/deployment.md §六）

完整步骤、全部配置项与故障排查见 [docs/deployment.md](docs/deployment.md) 与 [文档索引中的环境部署教程](docs/README.md)。

## 配置

运行时配置以 `data/config.json`为主源，由管理后台写入；`.env`仅作回退。常用键：

|键 |默认 |说明 |
|---|---|---|
| `adminPort` | `8787` |后台端口（1024–65535） |
| `outputDir` | `./output` |产物根目录，限制在工作区内 |
| `concurrency` | `4` |章节级并发（1–64） |
| `requestTimeout` | `20000` |单请求超时毫秒（≥1000） |
| `retryMax` | `2` |单元级重试次数（0–10） |
| `rateLimitPerMin` | `120` |每 host每分钟请求数（0 =不限流） |
| `rateBurst` | `5` |令牌桶容量 |
| `browserPoolSize` | `1` | SPA渲染并发（1–8） |
| `robotsMode` | `log` | `log` / `enforce` / `off` |
| `paginationBudget` | `100` |分页展开预算，`0` =关闭 |
| `nativeMarkdown` | `false` |站点抓取原生 Markdown 直采：章节请求带 `Accept: text/markdown` 协商，命中（WP 协商插件 / Cloudflare 等）免转换直采，未命中回退现有管线（任务参数 `nativeMarkdown` 可覆盖） |
| `autoTuneEnabled` | `true` |任务完成后按异常自动调参（无 Key静默降级） |
| `wpSiteUrl` / `wpUsername` / `wpAppPassword` |空 | WordPress连接三元组 |
| `wpDefaultStatus` | `draft` | `draft` / `publish` / `private` / `pending` |
| `wpConflictPolicy` | `skip` |发布冲突策略：`skip` 遇远端漂移跳过写入并出 warn 事件（防覆盖人工编辑）/ `overwrite` 覆盖远端继续更新；入口在参数中心 · WordPress 发布通道 |
| `wpScheduleStart` |空 |递增排程起始日 `YYYY-MM-DD`，空 =立即发布；早于今天时已过槽位按原时间补发 |
| `wpScheduleMode` | `off` |定时发布策略：`off` 每日一篇（现状）/ `fixed` 定点时刻 / `random` 随机时段；参数中心 · WordPress 发布通道配置，任务发布与发布工作台共用 |
| `wpScheduleStartTime` |空 |起始时刻 `HH:MM`，仅 `off`（每日一篇）生效：首篇=起始日期+该时刻，留空 =00:00；须与 `wpScheduleStart` 配套 |
| `wpSchedulePerDay` / `wpScheduleFixedTimes` / `wpScheduleRandomFrom` / `wpScheduleRandomTo` | `1` /空 /空 /空 |每天篇数（1–100）、定点时刻列表（如 `09:00,15:00`，`fixed` 必填、不允重复）、随机时段起止（`random` 必填、起<止、闭区间） |
| `wpAutoPublish` | `false` |采集完成自动发布（任务级 `autoPublish`可覆盖） |
| `minioEndpoint` / `minioBucket` / `minioAccessKey` / `minioSecretKey` | — |图床连接；部署时改为自己的端点与桶 |
| `minioPrefix` | `wp-media` |对象键前缀 |
| `llmBaseUrl` / `llmApiKey` / `llmModel` |空 /空 / `gpt-4o-mini` | OpenAI兼容端点与文本模型 |

部署级环境变量：`HOST`、`ADMIN_ALLOWED_HOSTS`、`CHROMIUM_PATH`、`CONFIG_CRYPTO_KEY`、`DC_CREDENTIAL_KEY`、`FETCH_ALLOW_LOOPBACK`、`FETCH_ALLOW_PRIVATE` 等，逐项说明见 [.env.example](.env.example)与 [docs/deployment.md](docs/deployment.md)；发布冲突策略（`wpConflictPolicy`）无环境变量，仅经 `data/config.json` 配置。

## 测试

|命令 |覆盖 |
|---|---|
| `npm run selftest` |依赖加载（cheerio / turndown / tar / openai / playwright-core）与 LLM配置 |
| `npm test` |冒烟：登录、单任务、批量、暂停续跑、崩溃恢复（沙箱内跑） |
| `npm run test:unit` |门禁链十套件：HTTP基础设施 / 命名规范 / 排程 / 排程策略 / 配置布局契约 / 飞书 headless / 第三轮借鉴回归 / 管理员密码注入 / Cheerio ESM-CJS 兼容 / 非回环默认口令拒启 |
| `npm run test:publisher` | Markdown→Gutenberg、WP客户端、图床签名、发布编排（含发布正确性四件套与链接改写） |
| `npm run test:wp-assistant` |发布工作台：分页、查重归一、multipart、定时、诊断、预签名、冲突策略、本地图转存 |
| `npm run test:r2-borrow` | robots尾斜杠补判 + Markdown skip锚清理 |
| `npm run bench` |性能基线（非门禁） |

`tests/`下另有按域单元套件（转换器 / 资产链 / 站点抓取 / 队列 / 引擎 / 存储 / 迁移 / 完整性保真 / 健康度 / 对账等）、`a4-secrets-cleanup.mjs`、`a5-rearchive.mjs`、`e2e-gate.mjs`、`tests/e2e/`，可按脚本头部注释单独运行。

> **本机 Windows 保留端口段说明**：本机存在 `netsh` 保留（排除）端口段，原 `tests/smoke.mjs` 的 admin/fixture 端口（18787 / 18765）、`tests/unit-httpinfra.mjs` 的端口（18923）与 `tests/bench.mjs` 的 core/task 端口（18765 / 18766）落在排除段内，`bind 127.0.0.1` 报 `EACCES`。上述端口已于 2026-11-10 迁至 38000+ 空闲段（smoke admin 38002 / fixture 38003、unit-httpinfra 38001、bench core 38004 / task 38005），端口语义与测试行为不变。冒烟全量验收与真实 WordPress 联调仍需在无端口预留的环境下完整执行。

## 安全

项目在首次发布前完成全量回归、依赖扫描与15项 HTTP渗透探测，覆盖 SQL注入、鉴权绕过、路径穿越、SSRF、信息泄露、逻辑绕过六类攻击面。2026-12-11 依赖审计结果：**0 vulnerabilities**；历史审查记录与残余风险见 [文档索引中的安全审查报告](docs/README.md)。

交付前建议动作：

1. 通过 `ADMIN_PASSWORD` 初始化至少 8 位管理员密码，并保持 `HOST=127.0.0.1`或置于 TLS反向代理之后；非回环默认口令会拒绝启动；
2. 生产环境设置 `CONFIG_CRYPTO_KEY`与 `DC_CREDENTIAL_KEY`；
3. 把 `data/app.db`按凭据级资产保护（会话 token 已改 sha256 摘要入库、Cookie 可选加密，但库内仍有凭据密文与配置，见安全报告）；
4. 不要把 `.env`、`data/`、`output/`提交到版本库或打入公开交付包。

## 常见问题

**支持哪些 Node.js 版本？**

需要 Node.js ≥22.13.0 或 ≥23.4.0，推荐 Node 24；`node:sqlite` 是硬性依赖。

**SPA 页面能抓吗？**

可以。安装可选依赖 `playwright-core` 并配置系统 Chromium 后启用浏览器渲染；普通静态站点无需该依赖。

**必须配置 WordPress 或 MinIO 吗？**

不必。核心采集与 Markdown 归档可独立运行；WordPress、MinIO/S3、LLM 均为可选模块。

**数据保存在哪里？**

默认保存在 `data/config.json`、`data/app.db` 和 `output/`。Docker 部署通过卷持久化，重建容器不会丢失。

**更多问题？**

见 [使用说明](docs/usage.md) 与 [部署教程](docs/deployment.md)。

## 路线图与贡献

- 查看计划中的改进方向：[Roadmap](ROADMAP.md)
- 参与开发、提交 Issue 或 PR：[贡献指南](CONTRIBUTING.md)
- 安全漏洞请私下报告：[安全策略](SECURITY.md)

欢迎提交真实使用场景、失败样本和可复现问题；新增采集通道或发布平台前请先创建 Issue 讨论。

## 负责任使用

本项目仅用于你有权访问的公开文档、授权知识库或自有站点。使用前请确认目标站点的 robots.txt、服务条款与访问频率限制；生产环境建议将 `robotsMode` 设为 `enforce`，并合理配置并发、限流与重试。禁止用于未授权抓取、凭据收集、绕过访问控制或侵犯第三方权益。

## 文档

[部署教程](docs/deployment.md) · [使用说明](docs/usage.md) · [架构、安全与历史文档索引](docs/README.md) · [变更记录](CHANGELOG.md)

如果这个项目帮你节省了文档整理时间，欢迎点一个 Star 支持后续维护。

## 许可与信息

开发者：智维ITMSKY
版权：Copyright (C) 2026 智维ITMSKY
官网：http://www.itmsky.com
许可证：GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later，见 LICENSE）
SPDX-License-Identifier: AGPL-3.0-or-later

> 本程序是自由软件：你可以遵照 GNU Affero 通用公共许可证第3版或后续版本的规定，重新分发和/或修改它。
> 本程序旨在广泛共享，但不提供任何担保；甚至不包含适销性和特定用途适用性的默示保证。详情请参阅 GNU Affero General Public License。
> 如果你修改本程序并通过网络向公众提供服务（SaaS、Web、API等在线服务），你必须向该服务的使用者提供对应修改后的完整源代码。
> 你应当随本程序一同收到 GNU Affero General Public License 的副本；如未收到，详见 <https://www.gnu.org/licenses/>。
