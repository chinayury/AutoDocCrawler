# CHANGELOG

> 只追加，不修改历史记录。条目格式：日期 | 改动类型 | 受影响文件 | 变更详情。
> 版本号与 `VERSION` 文件、`package.json` 保持一致（当前 v0.2.1）。

## [v0.2.1] 2026-11-24 · 管理后台 V5 视觉动效重构（曜岩·暖纸）

类型：界面重构（零功能变更、零依赖新增、业务脚本字节零变更）

### ① 变更内容

- `public/admin.html` 第五轮视觉体系换系：左侧栏 → 顶部液态指示条导航；暖纸底 + 墨曜主按钮 + 五分区强调色（每页签独立色相：赭金/朱红/青绿/品红/深紫）；页头升级为渐变色带 hero；配色/字体/间距/圆角/阴影全部重定义（详见 `docs/技术设计-管理后台V5视觉动效重构-V1.0-20261124.md`）。
- 新增三类动效：页签粒子喷发（Canvas 2D）、页头流体色带（WebGL fbm 域扭曲着色器，含无 WebGL 降级）、面板交叉淡入淡出 + 卡片分级浮现；gooey 液态页签指示条（SVG 滤镜）。
- 标题文案与图标重写：页头五题改为 参数总控台/采集发射台/任务观测台/内容发布台/凭据保险库；静态图标全量重绘（2px 描边）；README/usage 同步。

### ② 约束遵守

功能、交互逻辑、业务流程零变更（原业务脚本块 md5 前后一致）；单文件零依赖（CPI default-src 'self' 全内联）；仅浅色主题、无背景图；prefers-reduced-motion 下全部动效退化为静态。

### ③ 验证结论

静态契约三套件（34+126+249 断言）✓；selftest ✓；smoke ✓；e2e auth-session T1-01..18 全 PASS；其余 8 套件单测全绿；三档宽度逐页截图核对零溢出零截断；降级路径实测通过。

### ④ 测试机落地（2026-11-24 收口）

`public/admin.html` 经 `scripts/deploy69/` 三阶段部署到测试服务器 <test-server> 验证通过：probe/prep/build/verify 全 rc=0，容器 Up、health ok、首页 HTTP 200（217706 字节）、依赖自检 13 项全过、fixture 端到端 7/7、外网口 200。远端文件与本地字节数一致、业务脚本 md5 一致（66a2c6a6…），`.env` 与 `data/` 卷原样保留。访问地址：http://<test-server>:8787 。

## [v0.2.0] 2026-11-23 · 站点原生 Markdown 内容协商（P50 落地）

类型：新功能（opt-in 默认关，默认路径零漂移；无新增依赖）

### ① 功能内容

站点抓取通道支持原生 Markdown 直采：开启后章节请求携带 `Accept: text/markdown` 内容协商头，
站点（WordPress.org / 自建 WP 装协商插件 / Cloudflare「Markdown for Agents」/ Framer 等）命中时
直接采用服务端原生 Markdown——跳过 HTML→MD 五因子转换与保真风险，抓取体积约降 1/3；未命中
自动回退现有 HTML 管线。端点证据实测与竞品空白确认见
`docs/同类项目调研与可借鉴要点清单-[V0.1.0]-[20261117].md` P50 与
`docs/技术设计-站点原生Markdown内容协商-V1.0-20261123.md`。

### ② 实现要点（按设计 4 卡）

- **配置链**：全局键 `nativeMarkdown`（bool，默认 `false`，参数中心「采集引擎」卡勾选）+
  任务参数 `nativeMarkdown`（`PARAM_BOOL` 白名单；任务级 true/false 强制覆盖全局）。
- **请求协商**：`siteCrawl.download` 与 prepare 条件 GET 同带协商 Accept（etag/lastModified 与
  MD 资源一致，revalidate 裁决不漂移）；`pipeline.get` 消费 `accept` 扩展位（cookie/条件分支
  headers 注入 + 无 cookie 分支经 `fetchHtml` 新增 accept 位透传 timedFetch），响应
  `Content-Type` 透出供命中判定。渲染分支不协商（浏览器 Accept 不可控）。
- **命中直采**：跳过 converter 直写章节；WP.org 式元数据头（Title/Author/Published）转写为本仓
  front-matter（author/date 走既有 meta 链）；`contentVersion` 记 `nmd1-<sha1>`（发布 dedupe
  兼容）；`rawHtml=MD 本体`——条件 GET 账本指向 MD 资源本体。
- **回退语义**：协商响应 5xx/超时 → 同 URL 普通 HTML 重取一次（`stats.nativeMdFallbacks`）；
  声称 MD 但无结构特征（坏协商实现）→ 同回退；403/404 语义冻结（空正文口径，不回退）。
- **完整性**：原生 MD 章节 `content_fidelity` 因无 HTML 源自动零动作（既有守卫），记录条数/
  必需字段/分页校验照常；`stats.nativeMdHits/nativeMdFallbacks` additive 落台账。

### ③ 验证结论

- 新增 `tests/unit-native-md.mjs`（6 例）：默认关零漂移（请求不带协商头）/ 命中直采（元数据
  转写 + nmd1 指纹 + front-matter 落盘）/ 坏协商回退 / 5xx 回退 / 403 语义冻结 / revalidate
  交互透传——全部通过。
- 全量门禁：selftest ✓、冒烟 ✓、unit 七套件链 ✓、全部 unit 直跑零失败（含 golden/converter）✓、
  e2e 五套件 ✓（18 pass / 0 fail / 1 既有 LLM-key blocked）。
- 测试机 Docker 部署实测：开启 `nativeMarkdown` 后对 WordPress.org 文档页真实采集——命中协商
  直采（`stats.nativeMdHits` ≥1、产物为原生 MD），`/api/health` version=0.2.0，fixture 离线
  链路 0 失败。

## [v0.1.2] 2026-11-22 · 环境变量模板死键清理 + 完整性契约注记收口

类型：一致性修复 + 注释收口（无行为变更、无新增依赖、默认行为逐字节兼容）

### ① 变更内容

- **`WP_CONFLICT_POLICY` 死键清理**：全仓审计证实该环境变量**零消费**（`process.env` 直读与
  解构式读取均无命中），唯一真实消费面为 `data/config.json` 的 `wpConflictPolicy`——模板与文档
  继续列出会误导部署者以为环境变量生效。处置：
  - `.env.example` 移除占位，改为注明「无对应环境变量，仅经 data/config.json 配置」；
  - `README.md` 部署级环境变量清单移除该键并补同义说明；
  - `docs/deployment.md` §4.3 与 `docs/环境部署教程-[V0.1.0]-[20261117].md` 环境变量表对应行
    改为「（无此环境变量）」口径，防回填误解。
- **`src/engine/integrity.mjs` 两处 `TODO(契约上报)` 收口**：核查确认两处豁免在代码中均已正确
  实现（`walkDocs` 显式排除 `00_栏目目录.md`（TOC_DOC）；repo 通道 front-matter 抽样豁免为
  显式分支），而 TODO 指向的 spec §4.9/§9.2 位于基线重置时已归档的 `upgrade-spec.md` 过程档
  （死引用）。两处注释改写为自包含契约注记：决策内容、归档去向、行为钉住方式
  （fixture e2e 产物含栏目目录且完整性通过 + unit-sitecrawl-a countMarkdown 断言）。

### ② 审计方法与覆盖

- env 消费面审计覆盖 `src/`、`run.mjs`、`tests/` 的 `process.env.X` 直读、`const {X}=process.env`
  解构、`envOn()/envOff()` 封装三形态；`.env.example` 现存 16 键全部证实有消费点。
- 契约注记收口不改任何运行时逻辑；`node --check` 通过。

### ③ 验证结论

- 全量门禁：selftest ✓、冒烟 ✓、unit 七套件链 ✓、publisher/wp-assistant/r2-borrow ✓、
  全部 unit 直跑零失败 ✓、e2e 五套件 ✓（汇总 18 pass / 0 fail / 1 既有 LLM-key blocked）。
- 测试机 <test-server> Docker 部署实测：`/api/health` 返回 200 且 version=0.1.2；容器内 fixture
  离线全链路 0 失败；登录负向 401 正确。

## [v0.1.1] 2026-11-20 · 版本号单一来源收敛 + 工程参数固化

类型：重构（无功能变更、无新增依赖、默认行为逐字节兼容）

### ① 变更内容

- `src/server/app.mjs`：`/api/health` 的 `version` 字段由硬编码 `'0.1.0'` 改为运行时读取项目根
  `package.json`（模块加载时异步读取一次，读取失败回退 `'unknown'`，不影响探针 `ok` 判定）——
  消除版本声明副本，递增版本时不再需要同步该文件。
- `public/admin.html`：登录页页脚版本号由硬编码改为加载时调用公开探针 `/api/health` 实时回填
  （探针不可达时保留无版本号静态文案，不报错）；元素加 `id="loginFoot"`。
- `README.md`：移除标题行与「版本」bullet 中的具体版本号声明，改为指向
  `package.json` / `VERSION` / `/api/health` 三个动态口径（文档链接中的 `[V0.1.0]` 为文件名，
  不属版本声明）。
- `AGENTS.md`：新增「项目参数表」一节（语言栈/版本声明位置/构建/验证/CI/打包/容器部署/
  Release 包名/许可证/GitLab 十项），后续迭代以该表为准；凭据文件引用改为中性表述。
- `scripts/deploy69/`：`deploy69.py` / `probe69.py` / README 凭据源去硬编码——本机绝对路径
  默认值移除，一律经 `ADC_DEPLOY_CREDS` 环境变量在运行时提供（不回显、不入库）。
- 版本声明收敛结果：`package.json`（权威）+ `VERSION`（打包/部署脚本读取）两处；本次递增
  v0.1.0 → v0.1.1 已验证只需改这两个文件（lock 同步镜像）。

### ② 验证结论

- `node --check src/server/app.mjs` 通过；临时 admin 实例 `GET /api/health` 实测返回
  `{"ok":true,"version":"0.1.1"}`（动态读取生效）。
- 全量门禁：selftest ✓；smoke ✓；`test:unit` 七套件链 ✓（132/249/34/16/67）；`test:publisher`
  156/0；`test:wp-assistant` 126+82/0；`test:r2-borrow` 36/0；全部 `tests/unit-*.mjs` + a4/a5
  直跑零失败（含 converter-golden）；e2e 五套件通过（汇总 18 pass / 0 fail / 1 既有 LLM-key
  blocked）。
- 测试机 <test-server> Docker 部署实测：`/api/health` 返回 `{"ok":true,"version":"0.1.1"}`；
  管理页 200；登录接口负向 401 正确；容器内 `--fixture` 离线全链路 3 栏目 / 7 章节 /
  7 文件 / 0 失败。既有环境备注：远端 `data/config.json` 的 `minioSecretKey` 密文与现役
  `.env` 加密密钥不匹配（部署前即存在，服务告警并按未设置降级）——需在该测试机后台重填一次。

## [v0.1.0] 2026-11-18 · 定版基线（全新初始化）

类型：版本基线重置（清理冗余 + 文档收敛 + Git 历史重建；无代码功能变更，版本号保持 v0.1.0）

> 本条目为 v0.1.0 全新基线的**首条记录**。定版前的历史变更明细（2026-11-02 至 2026-11-18 各轮，
> 含 25 张任务卡全量排查修复轮、四轮同类借鉴落地、视觉体系 V1→V4 演进、schema v1→v5 迁移等）
> 已随旧 Git 历史一并归档于仓库外备份包
> `AutoDocCrawler-重置前备份-20261118_054739.zip`（同级目录，含旧 .git、重置前全部文档与
> CHANGELOG 全文）；现行功能的逐条明细见 `docs/BUG修复清单-[V0.1.0]-[20261117].md`、
> `docs/功能优化与新增日志-[V0.1.0]-[20261117].md`、`docs/版本迭代说明-[V0.1.0]-[20261117].md`。

### ① 定版功能全景（以最终代码为准）

- **采集引擎**：`plan → download → convert → store → record` 五阶段流水线；任务/目标两级模型、
  目标级状态与租约重试；URL 变体（www / http(s) / 尾斜杠 / index.html）归一去重；每 host 令牌桶
  限流 + 指数退避 + 429 独立退避预算；200 反爬挑战页内容级检测（cloudflare / awswaf / Incapsula）
  软失败分流；失败按原因分类计数不耗尽任务级额度。
- **四通道**：`api`（OpenAPI/XHR 数据接口）> `kb`（zip/tar/pdf/epub 归档下载）> `repo`
  （GitHub/Gitee tarball 镜像）> `crawl`（HTML 站点抓取）> `gated`（不可达如实标记）。
- **站点抓取合规**：robots.txt RFC9309（log/enforce/off）、sitemap 发现与显式导入（lastmod 三段
  合理性校验）、分页展开预算、`includePaths`/`excludePaths` 白黑名单、Retry-After 全域退让、
  Crawl-delay 节律消费。
- **转换质量**：cheerio 抽正文 + turndown/GFM；代码围栏语言标注、WP 块形态互逆、表格
  colspan/rowspan 钳制与数据表/布局表判分、主内容提空回退、H1 前残留后置、长列表折叠
  `<details>`、五因子复合剪枝（opt-in）、转换指纹 contentVersion。
- **持久化与续跑**：SQLite WAL；启动对账把残留标记 interrupted，resume 只补未完成目标；僵尸租约
  条件 SQL 回收；周期重归档 `rearchiveIntervalMs` 无需外部 cron；完整性五类校验 + content_fidelity
  转换保真门禁（字数损失率 + 围栏/表格守恒）。
- **WordPress 发布**：任务产物批量发布（逐章节/整站合一、dryRun、远端漂移对账、`wpConflictPolicy`
  冲突拦截 skip/overwrite、站内链接 permalink 改写、sha 幂等闸、图片 sidecar 防重复上传）；
  发布中心单篇发布（front-matter、查重归一、本地图转存 `imageBaseDir`、特色图自动生成）；
  **定时发布策略**（off 每日一篇 / fixed 定点 / random 随机时段，v1/v2 双游标、失败归还槽位、
  重启续增，未来时间交 WP 原生 future）；`admin --daemon` 守护模式（kv 心跳 + 停止标志优雅退出，
  `GET /api/schedule/heartbeat` / `POST /api/schedule/stop` 观测端点）。
- **MinIO / S3 图床**：内容寻址幂等上传、冲突策略 rename/overwrite/skip、公开直链或预签名、
  连接自检自动建桶、反代子路径前缀支持。
- **LLM 智能链路（可选）**：关键词自主模式（发现→侦察→决策→执行→自愈，无 Key 退化为规则树）；
  SenseNova / MiniMax / 自定义 OpenAI 兼容端点；文本与生图模型独立。
- **凭据保险库**：账号矩阵按域名后缀匹配携带 Cookie；AES-256-GCM 可选加密（DC_CREDENTIAL_KEY）；
  账号健康度状态机（错误计分、自愈衰减、达阈值自动退役）。
- **安全面**：Bearer 会话（token sha256 摘要入库、改密吊销）、首登强制改密门、登录限流与账号级
  锁定、Host/Origin 白名单、受信代理 XFF 右起解析、SSRF 闸（私网/环回/云元数据、重定向逐跳
  复检、渲染与生图路径覆盖）、下载直链 24h TTL + 常数时间比较、安全响应头。
- **管理台**：五页签（参数中心 / 采集发起 / 任务看板 / 发布中心 / 凭据库），视觉体系 V4
  「靛青·云灰」；数据库 schema v5。

### ② 本次基线重置动作（2026-11-18）

- **垃圾清理**：删除可再生测试残留（`data/tmp-e2e-*` 六套沙箱、`bench-output`、`app.db*.bak`
  旧备份、`output/` 全部测试产物）、过期 CodeGraph 索引缓存、部署源码快照 tar 包、ZCode 工作流
  运行残留、无引用草稿 `tests/_ap_tail.txt`；保留活跃库 `data/app.db` 与密钥 `data/config.json`。
- **文档收敛**：`docs/` 由 43 个收敛为 17 个（删除被 20261117 版取代的旧日期交付文档与全部过程
  档）；README / deployment.md / usage.md 以最终代码为准修正（补齐定时发布 7 个配置键与
  `WP_CONFLICT_POLICY`、守护模式说明、V4 页签更名、schedule 观测端点、trustedProxy 配置口径）。
- **版本重置**：抹除旧 `.git` 历史（3 个提交），重建单一基线提交并打标签 `v0.1.0`；版本声明五处
  一致（VERSION、package.json、package-lock×2、app.mjs /api/health、admin.html 登录页脚）。
- **门禁**：重置后全量回归通过——selftest ✓、smoke ✓、`test:unit` 七套件链 ✓、`test:publisher`
  156/0、`test:wp-assistant` 82/0、`test:r2-borrow` 36/0、全部 `tests/unit-*.mjs` + a4/a5 直跑
  零失败（含 converter-golden）、`e2e-gate` 五套件 exit=0（汇总 18 pass / 0 fail / 1 blocked，
  blocked 为 `t19-llm-blocked` 无 LLM key 的既有项，非失败）。

## [v0.2.2] 2026-11-27 · 部署验证与源码包

- 修复构建或部署检查失败仍返回成功的问题。健康检查校验运行版本，离线抓取验收读回任务台账和 Markdown 正文。
- 源码包使用发布版本命名，同时提供 Windows ZIP 与 Linux tar.gz。打包过程排除历史归档，解压后逐文件校验内容。
- 项目文档经稳定索引导航。应用接口、配置和数据格式兼容上一版本。
- SSH 部署与探测共用指定测试主机及已登记主机公钥的检查。Windows 检出保持 golden 预期文件的 LF 换行。
- 验证通过：单元链路 550 项、发布 156 项、发布助手 208 项、R2 36 项、转换 28 项。
- 修复 Linux 运行崩溃恢复冒烟时调用 Windows 进程终止命令的问题。

## [v0.2.3] 2026-11-28 · 站点地图解析与回归门禁

- 修复含图片等嵌套扩展的站点地图可能把正文地址替换为媒体地址的问题。页面与子地图均从条目直属字段读取地址，文档更新时间也按此规则提取。4 项新增回归在旧实现上均失败，修复后站点地图套件 24 项通过。
- 端到端门禁汇总五个套件的通过、失败、阻塞数量。任务引擎用例失败、套件缺失或结果无法解析时返回失败。

## [v0.2.4] 2026-11-29 · WordPress 行内代码与守护进程

- 修复发布技术文档时，行内代码中自带的反引号会把示例拆成多个代码片段的问题。发布器使用相同长度的反引号配对，保留示例中的空格。
- 修复独立守护进程在队列为空时写完首次心跳即退出的问题。它现在保持轮询，收到停止请求后按原有流程退出。

## [v0.2.5] 2026-12-01 · 并发停机

- 修复守护进程同时收到面板停止标志和系统信号时可能提前退出的问题。各停止请求等待同一轮任务收尾及事件缓冲写入。
- 面板发起停止时，守护进程会等待正在退避的任务完成收尾，避免进程因没有活动句柄而自行退出。

## [v0.2.6] 2026-12-01 · Markdown 代码示例保真

- 修复教程示例中较短反引号导致的标题移位、跳转链接丢失与列表误折叠。相邻段落去重保留代码中的重复内容和空行。
- 增加 HTML 转换和原生 Markdown 直通回归，覆盖反引号、波浪号、伪闭栏和未闭合围栏。

## [v0.2.7] 2026-12-02 · 教程代码块的缩进围栏

- 修复 HTML 教程示例中缩进的反引号会提前结束代码块的问题。普通代码、语言标注、WordPress 和 GFM 高亮包装均能保留后续示例链接及独立的正文段落。

## [v0.2.8] 2026-12-02 · 保留教程步骤的起始编号

- 发布 WordPress 文章时，顶层及嵌套有序列表保留 Markdown 指定的起始编号，包括 0。相邻的有序、无序列表可以连续排版。

## [v0.2.9] · 教程数据表的行内代码

- 修复 HTML 数据表转换时丢失行内代码标记的问题。例如包含星号和竖线的表达式，归档成 Markdown 并发布到 WordPress 后仍显示原文。
- 转换回归覆盖表头、混合正文、嵌套高亮标签、相邻代码、反引号与竖线。已有归档需重新抓取并发布才能恢复原文。

## [未发布] 2026-12-03 · GitHub 迁移与许可证分发

- 项目源码托管配置迁移至公开 GitHub 仓库 `chinayury/AutoDocCrawler`，GitLab 与 Gitee 不再作为本项目托管平台；推送须待测试机门禁完成。
- README 补充开发者、版权、官网、许可证与 SPDX 标识，并加入完整 `LICENSE`；`package.json` 与 lockfile 同步许可证元数据。
- Windows / Linux 源码包、Docker 镜像和结项归档脚本纳入许可证正文，确保分发产物携带许可信息。

## [v0.2.10] 2026-12-11 · 开源仓库优化与安全加固

- 净化公开仓库当前文件与 Git 历史中的内网测试机地址，部署目标改为 `ADC_DEPLOY_HOST` 运行时配置。
- 升级 `tar` 至 `8.1.7`，通过轻量兼容补丁使用 `css-select@7.0.0` / `css-what@8.1.0`，生产依赖审计恢复为 0 漏洞；下载路由适配 tar 8 的 Web Stream 返回值，Cheerio 补丁同时覆盖 ESM 与 CJS。
- 新增 `ADMIN_PASSWORD` 首次启动密码注入，MinIO 默认端点与桶改为空，避免公开默认配置暴露内部服务；非回环绑定仍使用出厂默认口令时拒绝启动。
- README 增加徽章、管理后台截图、适用场景、目录、FAQ、路线图、贡献与负责任使用说明。
- 新增 `CONTRIBUTING.md`、`ROADMAP.md`、`SECURITY.md`、`CODE_OF_CONDUCT.md`。
- 新增 GitHub Actions：Linux Node 22/24 全量门禁、Windows 冒烟、Docker 构建、源码包构建，以及 `v*` 标签完整验证后自动 Release。

## [未发布] 2026-12-11 · Release 工作流幂等性

- Release 创建与附件上传改为幂等操作，已存在 Release 时仅更新附件，避免重复发布失败。

## [未发布] 2026-12-16 · 许可证统一为 MIT

- 项目许可证统一为 MIT：新增标准 MIT `LICENSE`（版权声明保留「智维ITMSKY」），仓库内不再保留其他许可正文与许可声明。
- `package.json` 与 lockfile 许可元数据同步为 MIT；README 徽章与许可章节改写为 MIT 条款摘要。
- 前置校验：仓库历史提交作者与 GitHub 贡献者均为同一权利人，无外部贡献者权益；生产依赖 72 个已安装包均为宽松许可，不存在传染性许可输入；源码无许可头注释，无需逐文件改写。

## [未发布] 2026-12-16 · 工作流凭据与动作版本固定

- GitHub Actions 全部检出步骤关闭凭据持久化（`persist-credentials: false`），发布作业执行依赖安装脚本时不再能读取仓库令牌。
- `actions/checkout`、`actions/setup-node`、`actions/upload-artifact` 由浮动 `@v4` 固定到具体提交（v4.4.0 / v4.4.0 / v4.6.2）。

## [v0.2.11] 2026-12-24 · 依赖安全修复

- 修复 `cheerio@1.2.0` 依赖链的 7 个 high 级审计漏洞：通过 `overrides` 将 `domutils` 升至 4.1.2、`parse5` 升至 8.1.1、`parse5-htmlparser2-tree-adapter` 升至 8.0.2、`parse5-parser-stream` 升至 8.1.1、`htmlparser2` 升至 12.0.0（均为上游已修复版本线）。
- `scripts/patch-cheerio-select.mjs` 补充 `domutils` 4 兼容补丁：`cheerio-select` 的 `DomUtils.isTag` 改用 `domhandler` 导出的 `isTag`，ESM 与 CJS 两个入口均覆盖。
- 验证：`npm audit --omit=dev` 0 漏洞；selftest、smoke、unit、publisher、wp-assistant、r2-borrow、converter golden 与 e2e-gate（90 pass / 0 fail / 4 blocked）全部通过；`npm ci` 干净安装后复核通过。

## [v0.2.12] 2026-12-28 · 任务租约丢失协停与条件写

- 任务引擎心跳改为检查续约结果：`renewLease()` 返回 false（租约已被接管或行被重置）时置租约丢失标志并协停执行体，不再继续执行并覆盖目标状态。
- 执行路径状态写改为条件写：结果、完成、失败、重试、取消、周期归档、完整性报告与 autoTune 参数写均带租约归属（及运行状态）前置条件；条件不满足时放弃写入，由新持有者完成收敛。`updateTarget` 支持 `whereLeaseOwner` / `whereStatuses`，`finishTargetAndTask` 在条件未满足时返回 `conditionFailed` 且不收敛任务；`TaskQueue.scheduleRetry` 支持透传条件。
- 新增 `tests/unit-lease-loss.mjs` 并接入 `npm run test:unit`：覆盖续约语义、条件写、任务收敛门禁、心跳回调与本地文档站并发租约丢失场景。


## [v0.2.13] 2027-01-02 · tar 依赖安全升级

- 将 `tar` 由 8.1.7 升至 8.2.5，修复两条 moderate 级公告：GHSA-4fq2-59rh-c7cw（Linux/macOS 解包时符号链接可指向解包目录之外，影响 repo 镜像与知识库下载通道对外部归档的 `tar.x`）与 GHSA-q375-c72j-q2hj（Windows 盘符根路径绕过 `preservePaths:false`，影响产物直链打包 `tar.c` 与 Windows 源码包构建）。
- 调用面复核：`tar.x`（含条目/字节上限 filter）与 `tar.c`（Web Stream + `Readable.fromWeb` 适配）签名不变，业务代码零改动；`npm audit --omit=dev` 恢复 0 漏洞。
- 修复 `tests/unit-publisher.mjs` 跨年缺陷：uploadImage 键形态断言原写死 `wp-media/2026` 前缀，2027 年起必然失败；改为按运行时年月（yyyyMM）动态断言，检查语义不变。
