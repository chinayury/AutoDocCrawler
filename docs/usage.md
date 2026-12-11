# 功能使用说明（v0.1.0）

适用版本 v0.1.0。管理后台默认地址 `http://127.0.0.1:8787/`。首次启动请通过 `ADMIN_PASSWORD` 设置至少 8 位管理员密码。部署与配置项见 [deployment.md](deployment.md)。

## 一、CLI

`run.mjs`是唯一入口。参数以 `http(s)://`开头走 URL模式，否则按关键词走自主模式。

```bash
node run.mjs admin #启动管理后台
node run.mjs admin --port 9000 #指定端口（1–65535，非法报错退出）
node run.mjs admin --tasks #启动前打印最近20条任务概要
node run.mjs admin --daemon #守护模式：常驻定时发布调度引擎（kv 心跳 + 停止标志优雅退出，无 HTTP 面）
node run.mjs --selftest #依赖 + LLM配置自检
node run.mjs --fixture #离线 fixture全链路（零网络零 Key）
node run.mjs <url> # URL模式：侦察 →决策 →执行，单次抓取
node run.mjs <关键词> #关键词模式：发现官网 →侦察 →决策 →执行 →自愈
#通用选项：--output <dir> --no-images --no-llm --idx <n> --site-name <name> --port <n>（admin 模式）--daemon（admin 模式）
```

参数校验（均直接报错退出，不静默回落）：

- `--idx`必须是 ≥1的整数；
- `--port`必须是1–65535的整数；
- `--site-name`不可为空串；
- `--output`的值不会被误当成抓取目标。

产物命名（`src/core/naming.mjs`、`src/channels/base.mjs`）：

```text
<outputDir>/<idx两位数>_<站名>/
├──00_栏目目录.md
├──0NN_<栏目名>/
│ ├──0NN.MMM_<章节名>.md
│ └── assets/ #本地化图片
└── _manifest.json
```

后台任务在 `<outputDir>/<taskId>_<任务名>/targets/<seq>_<站名>/`下再套上述站点目录，并额外写 `_task.json`与 `_manifest.json`。

## 二、登录与访问安全

- 所有 `/api/*`接口默认要求 `Authorization: Bearer <token>`；仅 `POST /api/login`、`GET /api/health`公开，下载直链可使用 Bearer或 `?token=`。
- 登录成功返回32字节随机 token，会话落 SQLite `sessions`表；改密后其他会话立即吊销。
- 密码使用 scrypt加盐哈希，比较走 `timingSafeEqual`。
- 登录失败限流：单 IP指数退避（计数落库）+账号级硬阈值（15分钟窗口累计失败达到阈值即锁定登录15分钟）。
- Host / Origin白名单防 DNS rebinding：经域名访问需配置 `ADMIN_ALLOWED_HOSTS`。
- 首登强制改密门：仍为出厂密码时，非回环来源除 `/api/config`、`/api/logout`外的接口返回403。
- 后台响应带 CSP、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`等安全头。

## 三、管理后台五个页签

页面标签以 `public/admin.html`为准：

|页签 |页头标题 |用途 |
|---|---|---|
|参数中心 |参数总控台 |全部可调配置：大模型接入、采集引擎、WordPress发布、对象存储（MinIO / S3）、访问与安全、数据维护 |
|采集发起 |采集发射台 |提交单任务 /批量 /多任务，查看实时日志 |
|任务看板 |任务观测台 |任务列表（每6秒刷新）、详情抽屉、事件日志、产物与下载、发布入口 |
|发布中心 |内容发布台 |单篇发布、文章检索与更新、媒体与图床、定时发布调度、连接体检 |
|凭据库 |凭据保险库 |账号矩阵：登记 /修改 /删除站点 Cookie，飞书扫码登录 |

视觉体系 V5「曜岩·暖纸」（顶部液态指示条导航、暖纸底 + 墨曜主按钮 + 五分区强调色、每页签渐变色带页头；页签切换粒子喷发、页头 WebGL 流体色带、面板交叉淡入淡出；`prefers-reduced-motion` 或禁用 WebGL 时自动退化为静态）。旧文档中的「发起采集 /任务队列 /发布助手 /凭据管理」分别对应现名「采集发起 /任务看板 /发布中心 /凭据库」（历代页头更名见 `docs/开发日志.md`）。

### 3.1参数中心

六张折叠卡，保存后立即生效：

1. **大模型接入**：供应商（`sensenova` / `minimax` / `custom`）、API Base URL、API Key、文本模型、生图模型、视频模型（占位）、生图比例、「无特色图时生图当特色图」。
 - API Key只写不读，回显为 `••••••••`；留空保存表示不修改。
 - 「获取模型」调用 `POST /api/llm/models`，用当前输入框的 Base URL / Key拉取列表。
 - 生图模型留空 =不生图；视频模型仅保存，无调用链。
2. **采集引擎**：输出目录、并发、浏览器渲染池、重试、每 host限流与突发、事件批量与冲刷间隔、autoTune、User-Agent、robots模式、分页预算。
3. **WordPress发布**：站点地址、用户名、应用密码、新文章默认状态、递增排程起始日期、定时发布策略（模式 /每天篇数 /定点时刻列表 /随机时段 /起始时刻）、按站点名自动建分类、采集后自动发布、连接测试。
4. **对象存储（MinIO / S3）**：Endpoint、桶、Access Key、Secret Key、对象键前缀、冲突策略、外链方式、预签名有效期、对象键模板、连接测试。
5. **访问与安全**：后台端口、修改管理员密码（`trustedProxy` 当前无页面输入项，经 `POST /api/config` 或 `data/config.json` 配置）。
6. **数据维护**：清理采集数据（任务记录 +产物目录，运行中任务先协停）或恢复默认配置（保留密码与端口）。操作不可恢复。

### 3.2递增排程

`wpScheduleStart`（`YYYY-MM-DD`）配合文章状态 `publish`生效：

- 只有 `publish`占排程槽位；`draft` / `private` / `pending`不排程、不占位。
- 首篇为起始日 `00:00:00`，之后逐篇顺延1天。
- 游标落 kv `wp:schedule:<scope>`：单篇发布助手用 `assistant`，任务批量发布用 `task:<taskId>`，序列互不穿插，重启不归零。
- 手填日期（请求体 `date`或 front-matter `date`）优先，且不占槽位。
- 发布失败会归还本次新分配的槽位；若期间同序列已被推进则不归还，避免两篇撞同一天。
- 试运行不分配槽位；已发布文章改内容重发沿用原时间。
- 定时发布策略（`wpScheduleMode`）设为 `fixed` / `random` 后，篇内时刻由策略生成，见 §3.3；`off`（默认）即本节口径。

### 3.3定时发布策略

「定时发布策略」决定 `publish` 状态文章**当天内的发布时间**（起始日期仍由 §3.2 的 `wpScheduleStart` 决定）。入口：**参数中心 → WordPress 发布**，即「递增排程起始日期」下方的策略下拉及其按模式显隐的三组子区块。策略是全局配置：任务批量发布与发布助手共用同一份策略，但各自独立计数（沿用现有 scope 隔离），重启续增。

|配置项 |取值 |说明 |
|---|---|---|
| `wpScheduleMode` | `off` / `fixed` / `random` | 策略模式：`off`=每日一篇（默认，改造前行为逐字节兼容）；`fixed`=定点时刻列表；`random`=随机时段 |
| `wpSchedulePerDay` | 1–100 的整数 | 每天发布篇数 N。`fixed` 循环取用定点列表，`random` 在时段内取 N 个互不重复分钟点 |
| `wpScheduleFixedTimes` | 逗号分隔 `HH:MM` 列表 | `fixed` 必填，保留输入顺序；篇数多于时刻数时在列表内循环复用（如 `09:00,15:00` + 每天 3 篇 → 09:00、15:00、09:00）。列表内重复项保存时直接拒绝（不做静默去重） |
| `wpScheduleRandomFrom` / `wpScheduleRandomTo` | `HH:MM` / `HH:MM` | `random` 必填，闭区间 `[起,止]`（分钟容量 = 止 − 起 + 1）；起始必须早于结束，不支持跨零点窗口 |
| `wpScheduleStartTime` | `HH:MM` 或空 | 起始时刻。**仅 `off`（每日一篇）生效**：首篇 = 起始日期 + 该时刻，之后每日同刻顺延；留空 = 00:00。需与 `wpScheduleStart` 配套（只填时刻不填日期，保存时 400）；定点 /随机模式下不生效（当日时刻由策略生成） |

三种模式口径：

- **每日一篇（`off`）**：从起始日（留空 = 今天）起每日一篇，首篇时刻取起始时刻（留空 00:00），之后每篇顺延 1 天。
- **定点（`fixed`）**：每天按「每天篇数」依次取用定点列表；同日同时刻重复是策略本身允许的形态（跨天日期仍严格递增）。
- **随机（`random`）**：每天在时段闭区间内随机抽取 N 个互不重复的分钟点并**升序分配**；时段分钟容量不足 N 时按容量截断并返回告警——任务链路写 `warn` 任务事件，发布助手在 HTTP 响应 `warnings` 中以「定时发布策略：」前缀透出。

通用规则：

- 仅 `status=publish` 占排程槽位，`draft` / `private` / `pending` 不排程、不占位；手填日期（请求体 `date` 或 front-matter `date`）优先且不占槽位。
- **补发不快进**：起始日期早于今天时，游标逐槽推进，历史日期与当日已过时刻的槽位照样按原时间逐个提交，由 WordPress 立即发布——不会「跳到今天」，也不会静默跳过。
- **WP 原生定时**：未来时间原样以 `YYYY-MM-DDTHH:MM:SS` 随 `status=publish` 提交（`src/publisher/wpClient.mjs` 的 `date` 字段），WordPress 会把未来时间的 `publish` 文章自动转为 `future`，到期由 wp-cron 发布；因此已排下的定时不依赖本机进程常驻，关机 /重启不影响到期发布。
- 配置中途变更：当日已生成的剩余槽位按旧配置用完，次日生效。
- 坏配置一律显式报错，**不静默降级**为每日一篇：定点列表缺失 /含非法时刻 /含重复项、随机时段起≥止或缺失、`perDay` 非 1–100 正整数（保存时中文 400；绕过配置层直接改 `data/config.json` 时由策略解析 throw 中文提示，该发布单元按失败上报）。
- 游标落 kv `wp:schedule:<scope>`（任务 `task:<taskId>` / 助手 `assistant`），每分配一篇即落库，重启续增；发布失败且游标仍停在本篇之后时归还槽位（重试复用同一天），已被后续分配推进则不归还（宁跳日不撞期）。

## 四、发起采集

### 4.1三种提交方式

- **单任务**：关键词自主或指定 URL；可勾选“仅文本，跳过图片”。
- **批量**：目标列表一行一个，URL与关键词可混排，自动识别。
- **多任务**：动态添加任务组，每组独立目标集，共用高级参数。

限制（`src/server/routes/tasks.routes.mjs`）：单次提交合并后最多200个目标；旧前端 `urls`追加通道最多500条；仅接受 `http/https`目标；`maxAttempts`必须1–10。

同一 URL /关键词已有未终态目标时，新目标标记 `skipped`并注明冲突任务号，不影响同批其他目标。

### 4.2高级参数

任务级参数必须放在 `body.params`嵌套对象中（目标级放 `targets[i].params`）；白名单外的键会被丢弃并写服务端日志。可用键来自 `src/server/paramsWhitelist.mjs`：

|类型 |键 |
|---|---|
|数值 | `concurrency`、`targetConcurrency`、`retries`、`retryBaseMs`、`requestTimeoutMs`、`ratePerMinute`、`rateBurst`、`batchSize`、`flushIntervalMs`、`maxDepth`、`browserPoolSize`、`integrityMaxAgeDays`、`probeCacheTtlMs`、`rearchiveIntervalMs`、`paginationBudget` |
|布尔 | `noImages`、`autoTune`、`secretsScan`、`autoPublish`、`revalidate`、`rawHtml` |
|字符串 | `robotsMode`（`log` / `enforce` / `off`）、`sitemapUrl`（仅 `http/https`） |

零值语义：`rearchiveIntervalMs=0`不周期、`paginationBudget=0`关闭翻页、`ratePerMinute=0`不限流。其余数值键必须 >0。布尔键只认 `true` / `'true'`，字符串 `'false'`不会被当成真。

注意：`browserPoolSize`、`batchSize`、`flushIntervalMs`的消费方是进程级单例，任务级传值等同全局设置，不按任务隔离。

接口示例：

```bash
curl -X POST http://127.0.0.1:8787/api/tasks \
 -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
 -d '{"targets":["https://docs.example.com"],"name":"示例站","params":{"targetConcurrency":2,"ratePerMinute":60,"robotsMode":"log"}}'
```

### 4.3四通道

通道决策按 `src/channels/registry.mjs`的优先级：`api` > `kb` > `repo` > `crawl` > `gated`。

|通道 |适用 |行为 |
|---|---|---|
| `api` |侦察到 OpenAPI / Swagger / JSON接口，或浏览器 XHR抓到数据接口 |按 `single_call` / `direct_url_list` / `recursive_tree`策略取数据；递归树可配 `childParam` / `idField` / `urlField` / `textField` / `childrenField` / `maxDepth` |
| `kb` |页面存在 zip / tar.gz / tgz / pdf / epub下载位 |下载原件并解包，收集归档内 Markdown；多顶层 /单包裹 /扁平包均可处理 |
| `repo` | GitHub / Gitee文档仓库且 tarball可达 |下载 codeload tarball，`tar`解包，按路径分组章节 |
| `crawl` |静态可达 HTML文档站 |抽目录树 →逐章节抓取 →正文转 Markdown →图片本地化；支持 robots、sitemap、分页展开 |
| `gated` |不可达或需要授权 |不抓取，如实标记原因 |

站点抓取合规细节：

- `robotsMode=log`：只记事件，不改变抓取行为（默认）；
- `robotsMode=enforce`：命中 Disallow即跳过；
- `robotsMode=off`：完全不请求 robots.txt；
- 目录抽取为空时自动从 robots.txt的 `Sitemap:`行与常见路径发现 sitemap；任务参数 `sitemapUrl`可显式指定（最多500 URL、同 host、只导入不跟随）；
- `paginationBudget`控制 `?page=N` / `/page/N`列表页展开页数，默认100，`0`关闭。

## 五、任务看板（任务队列）

### 5.1状态

任务：`queued` → `running` → `completed` / `failed` / `canceled`，异常中断为 `interrupted`。

目标：`pending` → `running` → `done` / `failed` / `skipped` / `canceled` / `interrupted`。

### 5.2操作

- **详情抽屉**：目标级状态、attempt、完整性结果、产物文件、事件日志、发布入口。
- **续跑**：只补未完成目标；已完成目标依据完整性证据跳过。
- **暂停 /恢复**：暂停冻结调度，恢复继续。
- **取消**：终态目标不再复活；周期归档任务被取消后不会被周期重新拉起。
- **目标级重抓**：整个目标重跑，或指定 URL精确补抓。
- **事件日志**：游标增量轮询（`GET /api/tasks/:id/events`），大任务不冻结。
- **产物浏览**：`GET /api/output?path=<相对子路径>`，超过20000文件截断并返回 `truncated:true`。

### 5.3下载

`GET /api/tasks/:id/download`返回 tar.gz：

- 任务创建响应返回 `downloadToken`明文一次；
- 直链可用 `?token=`，有效期24小时（从任务 `createdAt`起算）；
- 也接受 Bearer头；
- 凭据无效或过期统一401，不区分任务是否存在；
- 下载流在客户端断开时销毁，不继续压缩。

### 5.4完整性校验与周期归档

- 完整性五类校验逐目标回填：记录条数、必需字段、内容截断、分页完整性、时间范围。
- 周期归档：任务参数 `rearchiveIntervalMs`取值 `0`或60000–31536000000毫秒（1分钟–365天）。目标完成后登记 `next_run_at`，到期由引擎自动重抓并将 attempt重置；无需外部 cron。
- `autoTune`（全局 `autoTuneEnabled` +任务级 `autoTune`）可在任务完成后按异常自动调参；无 LLM Key时静默降级。
- `revalidate=true`：源端条件重校验（304保留本地、200重新转换），默认关。
- `rawHtml=true`：原始 HTML存证到 `assets/_raw/`，默认关。
- `secretsScan`默认开：repo / kb通道落盘前扫描已知凭据形态，命中拒收该文件；误报可按任务关闭。

## 六、发布到 WordPress

### 6.1任务产物批量发布

`POST /api/tasks/:id/publish`，请求体字段（`src/publisher/publish.mjs`）：

|字段 |取值 |说明 |
|---|---|---|
| `merge` | `chapter` / `single` |逐章节成文 /整站合并成一篇 |
| `includeIndex` | bool |是否发布 `00_栏目目录.md`，默认否 |
| `status` | `draft` / `publish` / `private` / `pending` |文章状态；缺省按 front-matter /全局默认 / `draft` |
| `dryRun` | bool |只预演，不写远端，不分配排程 |
| `categoryMode` | `site` / `none` |是否按站点名归入 WP分类 |
| `force` | bool |忽略哈希比对强制全量重发 |
| `diffRemote` | bool |发布前逐篇 GET远端比对，返回 `remoteDiff` |
| `upsert` | bool，默认 `true` |重复发布=更新；显式 `false`才允许再建一篇 |

规模上限：单次最多300章节、500张图片。

重复发布语义：

- 发布台账 kv `wp:publish:<taskId>`记录每章节 /每站的 `wpId`与内容哈希；
- 内容未变跳过，已变更新原文章，台账外新建；
- 台账丢失时按确定性 slug `dc-<内容指纹12位>`复联既有文章，避免重复建文；
- 源文件哈希 +转换器版本（含章节 `contentVersion`）双层跳过，未命中再走 HTML内容哈希。

### 6.2采集后自动发布

- 全局 `wpAutoPublish`（默认关）；
- 任务参数 `autoPublish`三态覆盖：`true`强制开、`false`强制关、未设置沿用全局；
- 产物指纹幂等：内容未变零 WP流量；
- 每个任务终身自动发布一次；失败只写任务事件，可在任务详情手动重发，成功后写回指纹，后续不再重复发布。

### 6.3发布中心（发布助手）

**单篇发布**（`POST /api/wp/publish`）：

- 正文支持 front-matter：`title` / `categories` / `tags` / `date` / `status` / `slug` / `excerpt`；
- 标题留空时取正文一级标题；
- 分类 /标签支持 ID与名称混排（逗号分隔），名称不存在时自动创建；
- `uploadImages=true`时把内联 `data:image`转存到图床（目标由 `wpImageTarget`决定：`minio` / `media` / `none`）；远程图片不抓取，避免 SSRF；
- `imageBaseDir`（可选）：粘贴含**本地图片引用**（如 `![图](./assets/x.png)`）的采集正文时，填写章节 `.md` 所在目录（须在产物根 `output/` 内）——这些图片上传 MinIO 后以公网直链替换原引用；仅 `wpImageTarget=minio` 时上传，`media`/`none` 记跳过并告警。篇内同文件只上传一次；`..` 逃逸 /越界 /UNC 引用拒绝读取并告警；单图失败保留原引用、不阻断发布；
- `dedupe=true`时按 `wpDedupeMode`查重，命中则更新原文；
- 单篇图片（内联 +本地合计）最多50张，单图20MB；
- 状态与日期双重校验：状态白名单、日期 `YYYY-MM-DDTHH:MM:SS`。

> 任务产物的批量 /自动发布链路（§6.2）本就具备本地图上传能力（沙箱为任务产物目录）；发布助手的 `imageBaseDir` 补上「直接发一篇文章」场景的同款能力（沙箱为产物根 `output/`）。两者链接形态均为 `minioUrlMode=public` 公网直链（需桶允许匿名读）。

**文章检索与更新**：

- `GET /api/wp/posts`：关键词 +状态筛选、分页；超过5000篇标记截断；
- `GET /api/wp/posts/:id`：载入单篇；
- `POST /api/wp/posts/:id`：按 ID更新；
- `POST /api/wp/posts`：新建；
- `GET /api/wp/dedupe`：标题全站查重。

**媒体与图床**：

- `POST /api/wp/media`：上传 WP媒体库（单文件20MB，返回 media ID，可设特色图）；
- `POST /api/wp/minio/upload`：上传 MinIO（返回外链）；
- `POST /api/wp/minio/presign`：为已存在对象生成预签名临时链接；
- 预签名链接会过期，正式发文请用公开直链。

**连接诊断**：

- `GET /api/wp/probe`：两步探测 REST入口可达性 →凭据与权限；
- 失败返回中文原因与修复建议，不回显密钥 /堆栈。

### 6.4特色图

- 请求可传 `featuredMedia`（媒体 ID）；
- 开启 `wpAutoFeaturedImage`且配置了生图模型时，无特色图的文章会生成一张、上传 WP媒体库并回填为特色图；生成失败只告警，不阻断发布；
- WP特色图必须是媒体库附件 ID，因此生图特色图走媒体库，不走 MinIO外链。

## 七、凭据管理（账号矩阵）

- 登记项：名称、站点域名后缀、Cookie；
- 爬取时按目标域名后缀匹配启用账号并自动携带 Cookie，静态抓取、kb / repo归档下载、浏览器渲染路径均生效；
- Cookie回显统一脱敏为 `••••••••`；
- 飞书扫码登录：`POST /api/accounts/feishu-login`，成功后自动写入对应站点账号；依赖 `playwright-core`；
- `FEISHU_HEADLESS=0`强制有头，`1`强制 headless；不设时仅 Linux 无显示环境（无 DISPLAY/WAYLAND_DISPLAY）默认 headless，Windows/macOS 桌面恒弹窗、扫码窗口可见；headless 下扫码页不可见，建议手动粘贴 Cookie；
- 状态查询：`GET /api/auth/feishu-status`。

## 八、归档、校验与下载

- 每个站点目录写 `_manifest.json`：站点、来源、通道、栏目 /章节 /文件 /字节计数、失败列表、抓取时间，以及 `layoutVersion:1`；
- 任务目录写 `_task.json`（任务元数据与直链兼容信息）；
- 产物布局版本、期望文件清单与转换指纹用于“下载成功却没写盘”这类缺口检测；
- 远端归档一致性：`POST /api/maintenance/archive-check`对 MinIO对象做存在 /大小探测，只读不写；
 - 入参二选一：`keys:[]`或 `report:{urls:[{key,size}]}`；
 - 单次最多500个对象键，键长 ≤512；
 - MinIO未配置时返回 `configured:false`，全部 `skipped`（200，不算失败）；
- 数据维护：`POST /api/maintenance/clear`清理任务记录与产物，执行期间新建任务返回409。

## 九、HTTP接口清单

所有接口默认 admin鉴权；下表“公开”与“下载”为特例。

|方法 |路径 |用途 |
|---|---|---|
| GET | `/api/health` |公开存活探针（布尔 +版本） |
| POST | `/api/login` |公开登录，返回 Bearer token |
| POST | `/api/logout` |注销当前会话 |
| GET / POST | `/api/config` |读取 /保存配置（首登门期间豁免） |
| POST | `/api/crawl` |旧兼容单任务入口 |
| GET | `/api/jobs`、`/api/jobs/:id` |旧兼容任务列表 /详情 |
| GET / POST | `/api/tasks` |任务列表（筛选 /分页）/批量创建 |
| GET | `/api/tasks/:id` |任务详情（含 `effectiveParams`） |
| GET | `/api/tasks/:id/events` |事件增量轮询 |
| POST | `/api/tasks/:id/resume` |续跑 |
| POST | `/api/tasks/:id/pause` |暂停 |
| POST | `/api/tasks/:id/stop`、`/api/tasks/:id/cancel` |停止 /取消 |
| GET | `/api/tasks/:id/targets/:targetId` |目标详情 |
| POST | `/api/tasks/:id/targets/:targetId/refetch` |目标级重抓 |
| GET | `/api/tasks/:id/download` |下载 tar.gz（Bearer或 `?token=`） |
| GET | `/api/output` |浏览产物树，可带 `?path=` |
| GET / POST | `/api/accounts` |账号列表 /新增 |
| PATCH / DELETE | `/api/accounts/:id` |修改 /删除账号 |
| POST | `/api/accounts/feishu-login` |飞书扫码登录并写入账号 |
| POST | `/api/auth/feishu-login`、GET `/api/auth/feishu-status` |飞书登录 /状态 |
| POST | `/api/llm/models` |按当前 Base URL / Key拉模型列表 |
| POST | `/api/maintenance/clear` |数据清理 |
| POST | `/api/maintenance/archive-check` |远端归档一致性校验 |
| GET | `/api/schedule/heartbeat` |定时发布调度存活探针（存活状态 +最后活动时间） |
| POST | `/api/schedule/stop` |设置停止标志，守护进程优雅退出 |
| POST | `/api/tasks/:id/publish` |任务产物发布到 WP |
| POST | `/api/publish/test-wp`、`/api/publish/test-minio` |发布渠道连接测试 |
| GET | `/api/wp/probe` |两步连接诊断 |
| GET | `/api/wp/posts`、GET `/api/wp/posts/:id` |文章检索 /详情 |
| POST | `/api/wp/posts`、POST `/api/wp/posts/:id` |新建 /按 ID更新文章 |
| POST | `/api/wp/publish` |单篇 Markdown发布 |
| POST | `/api/wp/media` |上传 WP媒体库 |
| GET | `/api/wp/taxonomies` |分类 /标签列表 |
| GET | `/api/wp/dedupe` |标题查重 |
| POST | `/api/wp/minio/upload`、`/api/wp/minio/presign` |图床上传 /预签名 |

错误响应统一为 `{error: "安全文案"}`；5xx不返回堆栈或内部细节。

## 十、常见问题

|现象 |处理 |
|---|---|
|登录后除配置外接口403 |仍为出厂密码且来源非回环：先在“参数中心 →访问与安全”改密 |
|经域名访问403 |设置 `ADMIN_ALLOWED_HOSTS`，或改用回环 /IP访问 |
|批量提交返回400 |检查目标数 ≤200、URL协议为 http/https、`maxAttempts`为1–10整数、任务参数放在 `params` |
|目标长期 `skipped` |同一 URL /关键词已有未终态任务；先处理冲突任务号对应任务 |
|任务一直 `queued` |检查并发 /限流配置与引擎是否正常运行；吞吐受 `rateLimitPerMin`每 host限制 |
|任务重启后变 `interrupted` |正常对账结果，点“续跑”只补未完成目标 |
|robots导致章节缺失 |确认 `robotsMode`；`enforce`会跳过 Disallow路径，日志中有事件记录 |
|sitemap没导入 |检查 `sitemapUrl`协议、同 host限制与500 URL上限 |
|发布报“发布未配置” |先在参数中心填齐 WordPress三元组与 MinIO四项 |
|测试连接报 REST不可访问 |站点禁用 REST插件或地址填错（应形如 `https://blog.example.com`） |
|测试连接报认证失败 |用户名用登录名而非邮箱；应用密码而非登录密码；纯 HTTP站点需 WP端 `WP_ENVIRONMENT_TYPE=local` |
|发布413 |调大 WP `upload_max_filesize` / `post_max_size`，或减小单篇图片 |
|发布429 |WP限流，降低批量频率后重试 |
|定时发布没生效 |日期格式 `YYYY-MM-DDTHH:MM:SS`；仅 `publish`排程；未手填时检查 `wpScheduleStart` 与 `wpScheduleMode`（`off` / `fixed` / `random`）——定点模式需填 `wpScheduleFixedTimes`，随机模式需填起止且时段容量足够 |
|填了视频模型但没生成视频 |视频模型本期为占位键，仅保存配置，无调用链 |
|图片直链403 | MinIO桶需允许匿名读；预签名链接过期同样403 |
|预签名图片过几天失效 |预签名仅用于临时分享；正式文章改用 `minioUrlMode=public` |
|下载直链401 | token超过24小时或已篡改；重新从任务列表获取 |
