# AGENTS.md — AutoDocCrawler 协作约定

本文件同时是 Hermes worker 的项目协议和 Claude Code 的项目上下文（`CLAUDE.md` 通过 `@AGENTS.md` 引入）。

## 项目

自动文档爬取器：抓取站点文档 → 转 Markdown → 生成/补图 → 发布到 WordPress（可选 MinIO 归档），带 admin 面板管理任务、配置与凭据。

- 运行时：Node ESM（`.mjs`），Node v24，依赖极少（`package.json` 只有少量运行时依赖）。
- 无 git 仓库时：`git diff` 类审查不可用，审查改按"显式文件清单"执行。
- 包管理：npm（`package-lock.json` 已存在，不要换成 pnpm/yarn 重装）。

## 项目参数表（维护迭代以此为准）

| 项 | 值 |
|---|---|
| 语言栈与运行时 | Node.js ESM（`.mjs`），≥22.13.0 或 ≥23.4.0（`node:sqlite` 门槛，入口有探测），推荐 24 |
| 版本声明位置 | `package.json`（权威）+ `VERSION`（打包/部署脚本读取）；运行时经 `GET /api/health` 动态读取 package.json，登录页页脚实时读取探针——源码/文档/前端不硬编码版本副本 |
| 构建/安装命令 | `npm ci`（按 lock 安装；勿换 pnpm/yarn） |
| 验证命令 | `npm run selftest`；`npm test`（冒烟沙箱）；`npm run test:unit / test:publisher / test:wp-assistant / test:r2-borrow`；`node tests/unit-converter.mjs`（golden）；`node tests/e2e-gate.mjs`（e2e 五套件） |
| CI 配置 | `.github/workflows/ci.yml`（Linux Node 22/24 全量门禁、Windows 冒烟、源码包）；`.github/workflows/release.yml`（`v*` 标签自动创建 Release） |
| 打包入口 | `scripts/build-package.mjs`（校验版本及锁文件，生成并解压核验两种源码包；`--output-dir` 可指定输出目录，须支持硬链接） |
| 容器部署 | Docker：`docker-compose.yml`，服务 `doc-crawler`，端口 8787:8787，数据卷 `./data`、`./output`；测试机连接信息由用户本机凭据文件运行时提供，不回显、不入库 |
| Release 包名 | `AutoDocCrawler-<version>-win64.zip` / `-linux64.tar.gz`（按 build-package.mjs 输出为准） |
| 许可证 | MIT License（2026-12-16 起；历史版本 v0.2.10 及更早为 AGPL-3.0-or-later，归档正文见 `LICENSE-AGPL-3.0-archive`）|
| GitHub | `chinayury/AutoDocCrawler`，默认分支 `main`；推送/发布须先通过测试机落地验证；GitLab / Gitee 已弃用 |

## 目录

| 路径 | 职责 |
|---|---|
| `run.mjs` | 唯一入口：`crawl` / `admin` / `--fixture` / `--selftest` |
| `src/server/` | admin HTTP 服务、路由（`routes/*.routes.mjs`）、鉴权（`auth.mjs`、`feishuAuth.mjs`）、错误与响应封装 |
| `src/engine/` | 任务生命周期：`queue.mjs` `pipeline.mjs` `manager.mjs` `reconcile.mjs` `integrity.mjs` |
| `src/crawler/` | 抓取与转换：`httpInfra.mjs`（请求/限速）、`robotsGate.mjs`、`sitemap.mjs`、`pagination.mjs`、`tocExtractor.mjs`、`converter.mjs`、`assets.mjs`、`llmAgent.mjs`、`autonomous.mjs`、`recon.mjs` |
| `src/publisher/` | `wpClient.mjs` `markdownToWp.mjs` `autoPublish.mjs` `imageGen.mjs` `minioStore.mjs` `schedule.mjs` |
| `src/db/` | SQLite：`store.mjs`（访问层）、`migrate.mjs`（迁移） |
| `src/core/` | `config` `paths` `secrets` `log` `manifest` `naming` |
| `src/channels/` | 内容源适配：`siteCrawl` `repoMirror` `kbDownload` `apiClient` |
| `public/admin.html` | admin 单页界面 |
| `tests/` | `smoke.mjs`、`unit-*.mjs`、`e2e/*`、`golden/*`、`bench.mjs` |
| `fixture-site/` | 本地测试站点 |

## 验证命令（唯一可信的成功信号）

```bash
npm run test            # 冒烟：沙箱 + 子进程，最接近真实链路
npm run test:unit       # 单元
npm run test:publisher  # 发布链路
npm run test:wp-assistant
npm run test:r2-borrow
npm run bench           # 性能基线，非门禁
node run.mjs --selftest # 自检
```

改动面决定跑哪条：抓取/引擎 → `test`；转换 → `golden` + `test`；发布 → `test:publisher`；HTTP/鉴权 → `test` + `tests/e2e/auth-session`。

## 代码智能（先查图，再读文件）

本仓有 CodeGraph索引（`.codegraph/`，规模与更新时间见 `codegraph status`）。改动前先查图，别一上来就 grep全仓：

```bash
codegraph context "<任务描述>" #相关符号 +代码块，一次拿到上下文
codegraph node <symbol> #单个符号的源码 +调用链
codegraph impact <symbol> #谁依赖它 ——拆分卡片的依据
codegraph affected --depth=1 <file> #该跑哪些测试（必须显式给 depth）
codegraph status #索引是否过期；过期就 codegraph sync
```

`affected`的默认 `depth=5`会把全仓测试拉进来，**一律显式 `--depth=1`（必要时2）**。

## 红线

1. 不改 `data/`、`output/`、`docs-archive/`、`node_modules/`。
2. 不读、不打印、不提交 `.env` 与任何真实密钥；新增配置项只同步 `.env.example` 占位符。
3. 不为了让测试变绿而修改 `tests/golden/*.expected.md` 或删断言。
4. 不改 `tests/fixture-site` 的既有行为来迁就实现。
5. 一次任务只碰任务要求的文件；跨模块改动先拆任务。

## 可用子代理（`.claude/agents/`）

| 代理 | 何时用 |
|---|---|
| `architect` | 动手前定契约、拆任务（只读，写设计） |
| `node-developer` | 实现代码（写 + 自测 + 请求审查） |
| `code-reviewer` | 每次实现完成后强制审查（只读） |
| `security-reviewer` | 涉及外链抓取、凭据、文件写出、鉴权时 |
| `test-runner` | 补测试、跑回归、定位失败 |
| `doc-updater` | 功能/配置变更后同步 README、CHANGELOG |

实现类任务完成后必须先 `code-reviewer`，出现 CRITICAL/HIGH 就修完再收尾。

## 交付格式（worker 汇报）

```
改动文件：
验证命令与结果：
审查结论：（code-reviewer 的输出摘要）
未解决：
```
