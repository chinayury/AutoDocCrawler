# 环境部署教程（v0.1.0）

本文覆盖从零部署、配置、Docker、反向代理、验证与回滚。所有命令与配置键均可在最终代码中核实：

- 配置默认值与校验：`src/config/configStore.mjs`
- 启动链：`run.mjs`（`admin`分支）
- 监听地址：`src/server/adminServer.mjs`（`process.env.HOST || '127.0.0.1'`）
- 环境变量模板：`.env.example`

## 一、环境要求

|项 |要求 |
|---|---|
| Node.js | **≥22.13.0或 ≥23.4.0**，推荐24。更早的22.x缺少稳定的 `node:sqlite`，`run.mjs`启动时会探测并给出中文提示后退出 |
|操作系统 | Windows / Linux / macOS |
|磁盘 |至少预留产物目录空间；单站点章节数与图片量决定实际占用 |
|浏览器渲染（可选） |系统 Chromium + `playwright-core`（已列为可选依赖）。仅 JS重渲染站点需要；缺失时回退静态抓取 |
|外部服务（可选） | OpenAI兼容 LLM端点（智能链路 /生图）、WordPress5.6+（发布）、MinIO或 S3兼容存储（图床） |

`package.json`的 `engines.node`为 `>=22.13.0 || >=23.4.0`。Node24是 Docker镜像基线，也是推荐运行版本。

## 二、安装

```bash
cd AutoDocCrawler-自动文档爬取器

#按 package-lock.json安装，确保依赖版本可复现
npm ci

#（可选）复制环境变量模板；只填确实需要的项
cp .env.example .env
```

说明：

- 依赖全部为纯 JS，无原生编译；`playwright-core`为 optionalDependency，安装失败不影响静态站抓取。
- `.env`由 `src/config/config.mjs`中的 `process.loadEnvFile()`加载，文件不存在属正常情况。
- `.env`含真实密钥时禁止提交到版本库或打入交付包；仓库只保留 `.env.example`占位符。

## 三、启动

```bash
npm run admin #等价于 node run.mjs admin
#或
node run.mjs admin --port 9000 --tasks
```

启动链（`run.mjs`）：

1. `store.getDb()`打开 SQLite单例，打开即执行幂等迁移；
2. `migrate.ensureMigrated(db)`显式执行迁移；
3. 清理过期会话；
4. `reconcileOnStartup()`把残留 running/queued目标标记为 `interrupted`，清理僵尸租约；
5. `getManager({})`启动常驻引擎单例；
6. 再次幂等对账，覆盖引擎 boot窗口；
7. `startAdminServer(port)`开始监听。

监听地址由 `HOST`决定：缺省 `127.0.0.1`（仅本机），Docker /局域网部署设 `HOST=0.0.0.0`。端口优先级：`--port` > `config.adminPort` > `8787`。

### 守护模式（定时发布调度）

```bash
node run.mjs admin --daemon
```

守护模式**不启动 HTTP 面**，仅常驻调度引擎：每 15 秒写 kv 心跳（`wp:schedule:<scope>`），并轮询停止标志优雅退出。与常规 `admin` 实例可并存——由任一 `admin` 实例提供调度观测端点：

```bash
curl -fsS http://127.0.0.1:8787/api/schedule/heartbeat #调度器存活状态与最后活动时间
curl -fsS -X POST http://127.0.0.1:8787/api/schedule/stop #设置停止标志，守护进程本轮优雅退出
```

管理界面入口：发布中心 →「定时发布调度」卡（存活徽章、最后活动时间、一键停止）。

### 首次登录

浏览器打开 `http://127.0.0.1:8787/`。首次启动请通过 `ADMIN_PASSWORD` 设置至少 8 位管理员密码；未设置时仅建议本机回环演示。

- 使用默认密码时，**非回环来源**访问除 `/api/config`、`/api/logout`外的接口会返回403（首登强制改密门，`src/server/auth.mjs`的 `GATE_EXEMPT`）。
- 回环地址（127.0.0.1 / ::1）不受该门限制，便于本机首次配置。
- 首次登录后进入「参数中心 →访问与安全」修改密码；保存后门自动解除，其他旧会话被吊销。
- 反向代理部署时，若未配置 `trustedProxy`，所有远端在服务端看来都是代理 IP（通常是127.0.0.1），首登门与登录限流会失效。必须配置 `trustedProxy`（当前管理台页面未提供该输入项，经 `POST /api/config` 写入或手工编辑 `data/config.json`）。

### 优雅停机

`admin`模式监听 `SIGINT` / `SIGTERM`：停止轮询、等待在途目标、冲刷事件缓冲后退出；15秒未完成则强制退出。Docker `stop`会正常触发。

## 四、配置

### 4.1配置文件

主配置：`data/config.json`，由管理后台写入，保存即生效（`configStore`刷新缓存并 `reload()`运行时快照）。安装依赖时不要跳过 npm 生命周期脚本；如确需 `npm ci --ignore-scripts`，必须随后手动执行 `node scripts/patch-cheerio-select.mjs`。

- `.env`只作为回退源；同名键在 `config.json`有值时以 `config.json`为准。
- 敏感字段（`llmApiKey`、`feishuCookies`、`wpAppPassword`、`minioSecretKey`）在 `GET /api/config`回显时统一脱敏为 `••••••••`；提交占位符不会覆盖已存值。
- 设置 `CONFIG_CRYPTO_KEY`后上述字段以 AES-256-GCM（`enc:v1:`前缀）加密落盘；账号矩阵 Cookie使用独立的 `DC_CREDENTIAL_KEY`。

### 4.2全部配置键

|键 |类型 /范围 |默认 |说明 |
|---|---|---|---|
| `adminPort` | int1024–65535 | `8787` |后台端口；`--port`优先 |
| `outputDir` | string | `./output` |产物根目录；必须位于工作区内 |
| `concurrency` | int1–64 | `4` |目标内章节级并发 |
| `requestTimeout` | int ≥1000 | `20000` |单请求超时（毫秒） |
| `userAgent` | string |内置 Chrome UA |抓取请求 User-Agent |
| `retryMax` | int0–10 | `2` |单元级重试次数 |
| `rateLimitPerMin` | int0–100000 | `120` |每 host每分钟请求数；`0` =不限流 |
| `rateBurst` | int1–1000 | `5` |令牌桶容量 |
| `browserPoolSize` | int1–8 | `1` | SPA渲染并发 |
| `batchSize` | int1–10000 | `100` |事件批量缓冲条数 |
| `flushIntervalMs` | int50–60000 | `500` |事件缓冲冲刷间隔 |
| `autoTuneEnabled` | bool | `true` |任务完成后按异常自动调参；无 LLM Key时静默降级 |
| `robotsMode` | `log` / `enforce` / `off` | `log` | robots.txt策略；仅站点抓取通道生效 |
| `paginationBudget` | int0–10000 | `100` |列表分页展开页数预算；`0` =关闭 |
| `llmBaseUrl` | string |空 | OpenAI兼容端点，需含 `/v1`路径（按供应商实际） |
| `llmApiKey` | string |空 | LLM密钥；只写不读 |
| `llmModel` | string | `gpt-4o-mini` |文本模型 |
| `llmProvider` | `sensenova` / `minimax` / `custom` | `custom` |供应商预设；不影响已保存的 Base URL |
| `llmImageModel` | string |空 |生图模型；留空 =不生图 |
| `llmVideoModel` | string |空 |**占位键**：只保存与回填，无视频调用链 |
| `llmImageAspectRatio` | string | `1:1` |生图比例；仅 MiniMax请求体使用 |
| `wpAutoFeaturedImage` | bool | `false` |无特色图时生图并上传 WP媒体库作为特色图 |
| `wpSiteUrl` | string |空 | WordPress站点根地址，如 `https://blog.example.com` |
| `wpUsername` | string |空 | WP登录名（不是邮箱） |
| `wpAppPassword` | string |空 | WP应用密码（后台“用户 →资料 →应用密码”生成） |
| `wpDefaultStatus` | string | `draft` | `draft` / `publish` / `private` / `pending` |
| `wpConflictPolicy` | `skip` / `overwrite` | `skip` |发布冲突策略：`skip` 遇远端漂移跳过写入并出 warn 事件（防覆盖人工编辑）/ `overwrite` 覆盖远端继续更新；入口在参数中心 · WordPress发布通道 |
| `wpScheduleStart` | `YYYY-MM-DD` /空 |空 |递增排程起始日；空 =立即发布。仅 `publish`占槽位 |
| `wpScheduleMode` | `off` / `fixed` / `random` | `off` |定时发布策略：`off` 每日一篇（默认）/ `fixed` 定点时刻 / `random` 随机时段；任务批量发布与发布工作台共用同一策略、各自独立计数 |
| `wpScheduleStartTime` | `HH:MM` /空 |空 |起始时刻，仅 `off`（每日一篇）生效：首篇 =起始日期 +该时刻，留空 =00:00；须与 `wpScheduleStart` 配套 |
| `wpSchedulePerDay` | int1–100 | `1` |每天篇数，仅 `random` 生效：在时段内生成 N个不重复分钟点升序发布 |
| `wpScheduleFixedTimes` |时刻列表 /空 |空 |定点时刻列表（如 `09:00,15:00`），`fixed` 必填、不允许重复 |
| `wpScheduleRandomFrom` / `wpScheduleRandomTo` | `HH:MM` /空 |空 |随机时段起止，`random` 必填、起 <止（闭区间） |
| `wpCategoryEnabled` | bool | `true` |按站点名自动建 /用 WP分类 |
| `wpAutoPublish` | bool | `false` |采集任务完成后自动发布；任务级 `autoPublish`可覆盖 |
| `wpDedupeMode` | `off` / `title` / `slug` / `both` | `both` |单篇发布查重依据 |
| `wpImageTarget` | `minio` / `media` / `none` | `minio` |正文内联 `data:image`转存目标 |
| `wpTimeoutMs` | int5000–300000 | `60000` | WP请求超时 |
| `minioEndpoint` | string |空 | MinIO / S3兼容端点；空=未配置，部署时填写自己的地址 |
| `minioBucket` | string |空 |图床桶；空=未配置 |
| `minioAccessKey` | string |空 |对象存储 Access Key |
| `minioSecretKey` | string |空 |对象存储 Secret Key；只写不读 |
| `minioPrefix` | string | `wp-media` |对象键前缀 |
| `minioConflictPolicy` | `rename` / `overwrite` / `skip` | `rename` |同名对象处理策略 |
| `minioUrlMode` | `public` / `presign` | `public` |外链形态；预签名会过期 |
| `minioPresignTtlSec` | int60–604800 | `3600` |预签名有效期（秒） |
| `minioKeyTemplate` | string | `{prefix}/{yyyy}{mm}/{sha1}.{ext}` |对象键模板；空 =改用内置短键规则 |
| `trustedProxy` | string |空 |受信代理 IP列表（逗号分隔）。空 =忽略所有 `X-Forwarded-For` |
| `feishuCookies` | string |空 |飞书全局兜底 Cookie；按站点精确配置请用账号矩阵 |

管理员密码首次启动可通过 `ADMIN_PASSWORD` 注入；运行后统一在「访问与安全」中修改。底层使用 scrypt加盐哈希与 `timingSafeEqual`比较。

### 4.3环境变量

|变量 |作用 |
|---|---|
| `HOST` |监听地址；缺省 `127.0.0.1`，容器 /局域网设 `0.0.0.0` |
| `ADMIN_PASSWORD` |首次启动管理员密码，至少 8 位；设置后请在后台修改并妥善保管 |
| `ADMIN_ALLOWED_HOSTS` | Host/Origin白名单补充域名，逗号分隔。经域名或反代访问后台必须设置 |
| `CHROMIUM_PATH` |系统 Chromium可执行文件；不设时用 `playwright-core`自带通道 |
| `CONFIG_CRYPTO_KEY` | `data/config.json`敏感字段 AES-256-GCM密钥；不设则明文落盘并告警 |
| `DC_CREDENTIAL_KEY` |账号矩阵 Cookie加密密钥；轮换后旧密文不可解，需要重新录入 |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | LLM回退配置；`config.json`有值时以页面配置为准 |
| `OUTPUT_DIR` |产物根目录回退值 |
| `CONCURRENCY` |并发回退值（非法值回退默认并告警） |
| `REQUEST_TIMEOUT` |请求超时回退值（≥1000） |
| `USER_AGENT` | User-Agent回退值 |
| `FEISHU_COOKIES` |飞书 Cookie全局兜底 |
| `FEISHU_HEADLESS` |飞书扫码浏览器模式：`0`强制有头、`1`强制 headless；不设按平台推导（仅 Linux 无 DISPLAY/WAYLAND_DISPLAY 才 headless，Windows/macOS 恒弹窗） |
| `WP_CONFLICT_POLICY` |（无此环境变量）发布冲突策略仅经 `data/config.json` 的 `wpConflictPolicy` 配置（`skip` 默认 / `overwrite`），模板与文档不再设占位 |
| `FETCH_ALLOW_LOOPBACK` | `0`收紧 SSRF闸，拒绝环回目标；默认放行以支持 fixture |
| `FETCH_ALLOW_PRIVATE` | `1`放开内网 /保留地址段校验；默认 `0` |

密钥生成示例：

```bash
openssl rand -hex32
```

同一密钥必须在首次写入密文后保持不变；更换 `CONFIG_CRYPTO_KEY`会导致存量 `enc:v1:`字段不可读，需要重新填写并保存。更换 `DC_CREDENTIAL_KEY`会导致账号 Cookie密文不可解，需要重新录入。

## 五、Docker部署

镜像：`node:24-slim` +系统 Chromium + tini；`EXPOSE 8787`；默认命令 `node run.mjs admin --port 8787`。

```bash
export ADMIN_PASSWORD='<至少8位密码>'
docker compose up -d --build
docker compose ps
docker compose logs -f doc-crawler
```

`docker-compose.yml`关键点：

- 端口 `8787:8787`；
- 卷：`./data:/app/data`（配置 + SQLite）、`./output:/app/output`（产物）；
- 环境：`TZ=Asia/Shanghai`、`HOST=0.0.0.0`、`ADMIN_PASSWORD`、`CONFIG_CRYPTO_KEY`、`DC_CREDENTIAL_KEY`；
- `restart: unless-stopped`。

生产部署前：

1. 在宿主机 `.env`或 compose中设置 `ADMIN_PASSWORD`（至少 8 位）与两个加密密钥；
2. 不要把 `data/`、`output/`打进镜像或提交到版本库；
3. 需要域名访问时设置 `ADMIN_ALLOWED_HOSTS=你的域名`；
4. 建议在容器前放 TLS反向代理；
5. 运行用户：当前镜像未显式切换非 root用户。若你的环境要求容器非 root，请自行在衍生镜像中创建用户并确保 `data/`、`output/`属主可写。

健康探针：

```bash
curl -fsS http://127.0.0.1:8787/api/health
```

该接口公开、只返回布尔与版本信息，不包含密钥、路径或任务数据。

## 六、反向代理

后台默认明文 HTTP。置于 Nginx / Caddy之后时：

1. 代理层终止 TLS，转发到 `127.0.0.1:8787`（或容器端口）；
2. 设置 `ADMIN_ALLOWED_HOSTS=后台域名`，否则 Host / Origin校验返回403；
3. 配置 `trustedProxy`（代理的出口 IP，逗号分隔）——当前管理台页面未提供该输入项，经 `POST /api/config` 写入或手工编辑 `data/config.json`；
4. 代理侧必须**改写或清洗** `X-Forwarded-For`，只保留可信链路；服务端按 XFF右起第一个非受信跳取客户端 IP（追加式代理把真实 IP 追加到链尾，右起取到的值客户端无法伪造），用于登录限流键与首登门判定；
5. 建议限制后台入口来源 IP，不要直接暴露到公网。

## 七、部署后验证

本地 npm部署（已执行 `npm ci`）：

```bash
npm run selftest #依赖加载 + LLM配置
npm run fixture #离线全链路，零网络零 Key
npm test #冒烟：登录、采集、批量、暂停续跑、崩溃恢复
```

Docker部署（宿主机没有 `node_modules`，在容器内执行）：

```bash
docker compose exec doc-crawler node run.mjs --selftest
docker compose exec doc-crawler node run.mjs --fixture
docker compose exec doc-crawler node tests/smoke.mjs
```

`npm run fixture`预期产物：`output/01_Fixture示例站/`，包含 `00_栏目目录.md`、按栏目分目录的章节 Markdown、`assets/`本地化图片与 `_manifest.json`台账；重复执行应幂等跳过。

> **幂等前提**：本次执行的 LLM 决策链路被禁用。配置了真实 LLM Key 时，每次执行的通道决策走
> 真实模型，返回的抽取规则可能逐次不同——产物文件集仍完整、完整性校验仍通过，但
> `00_栏目目录.md` 的栏目结构与完成行计数可能随规则变化重排（如栏目数变多、层级变平）。
> 需要稳定可复现的 fixture 结果时，加 `--no-llm` 执行（显式空串优先级恒压过 `data/config.json`
> 的 LLM 键，不改配置文件）：`node run.mjs --fixture --no-llm`；或清空 LLM 配置后再执行。

> 若设置了 `FETCH_ALLOW_LOOPBACK=0`，fixture访问的环回站会被 SSRF闸拒绝，表现为目标收敛为 `gated`、0章节。做 fixture验证前请临时移除该变量，验证后再按需加回。

发布渠道验证：

1. 「参数中心 → WordPress发布 →测试连接」应返回当前用户与角色；
2. 「参数中心 →对象存储 →测试连接」应返回端点与桶；
3. 「发布中心 →连接体检」可进一步区分 REST入口不可达与凭据 /权限问题；
4. 启用了守护模式（定时发布调度）时，`GET /api/schedule/heartbeat` 应返回调度器存活状态与最后活动时间。

## 八、升级与回滚

升级：

```bash
#1.备份运行数据（配置、任务库、产物）
cp -r data data.bak-$(date +%Y%m%d%H%M%S)
cp -r output output.bak-$(date +%Y%m%d%H%M%S)

#2.替换代码后重装锁定依赖并重启
npm ci
npm run selftest
npm run admin
```

Docker：

```bash
docker compose down
docker compose up -d --build
```

回滚：

1. 停止服务（`Ctrl+C`或 `docker compose down`，不要加 `-v`，避免删除卷数据）；
2. 恢复上一版本的代码目录、`package-lock.json`与 `node_modules`（或重新 `npm ci`）；
3. 恢复升级前的 `data/`备份（SQLite迁移为幂等向前迁移，降级前必须恢复同版本数据）；
4. 启动并执行 `npm run selftest`、`npm test`确认。

数据库结构由 `src/db/migrate.mjs`幂等迁移管理；不要在服务运行时手工修改 `data/app.db`。

## 九、故障排查

|现象 |排查与处理 |
|---|---|
|启动报“当前 Node版本缺少稳定的 node:sqlite模块” | Node低于22.13.0，升级到24 |
| `EADDRINUSE`端口占用 |换 `--port`或释放端口；启动失败会给出中文指引并 exit1 |
|登录后除配置外接口全403 |仍在出厂密码状态且来源非回环：先在「参数中心 →访问与安全」改密；或检查反代是否使客户端 IP失真 |
|经域名访问返回403 |未设置 `ADMIN_ALLOWED_HOSTS`，或 Host头不是回环 /IP字面量 |
|登录限流异常严格 /形同虚设 |反代未配置 `trustedProxy`；所有请求共享一个 IP桶 |
|配置保存后不生效 |确认保存的是 `data/config.json`（页面保存）；只改 `.env`时需保证 `config.json`中该键为空 |
|敏感字段显示“未设置” |更换了 `CONFIG_CRYPTO_KEY`导致旧密文不可解；重新填写并保存 |
|账号 Cookie失效 |更换了 `DC_CREDENTIAL_KEY`；重新录入账号，或恢复原密钥 |
|任务卡在 running |异常退出的残留由启动对账标记 `interrupted`，在任务详情点“续跑”；也可取消后重提 |
|产物目录为空 |检查 `outputDir`是否在工作区内、磁盘权限；`FETCH_ALLOW_LOOPBACK=0`时 fixture会被拒绝 |
|发布失败 |先用“连接诊断”定位 REST入口 /凭据；再检查 WP上传上限（413）、限流（429）与定时日期格式 |
|图片直链403 | MinIO桶策略未允许匿名读；预签名链接过期也会失效 |
| `npm audit`报 `[NOT_IMPLEMENTED]` |默认 registry镜像未实现 audit端点；改用 `npm audit --registry=https://registry.npmjs.org` |

## 十、部署检查清单

- [ ] Node ≥22.13.0（推荐24），`npm run selftest`通过
- [ ] `npm run fixture`产物完整、`_manifest.json`存在
- [ ] `npm test`通过
- [ ]已通过 `ADMIN_PASSWORD` 初始化并修改管理员密码
- [ ] `HOST`按需设置，公网部署位于 TLS反代之后
- [ ] `ADMIN_ALLOWED_HOSTS`、`trustedProxy`按部署形态配置
- [ ] `CONFIG_CRYPTO_KEY`、`DC_CREDENTIAL_KEY`已设置并妥善备份
- [ ] `data/`、`output/`已挂载持久化并纳入备份
- [ ] `.env`、`data/`、`output/`未进入版本库或交付包
- [ ] `/api/health`返回200
