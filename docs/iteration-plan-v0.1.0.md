# 修复迭代计划 v0.1.0

> **历史基线文档（2026-10-04）**：保留作 F-01…F-61 编号体系的定义源（`docs/arch-spec-v0.1.0.md` 等现行文档按 F-xx 引用）。文中提及的 `CHANGELOG-v0.1.0.md` 等过程档已随 2026-11-18 v0.1.0 基线重置清理，可在仓库外重置前备份包中查阅。

- 日期：2026-10-04
- 输入：五位审计员的原始发现共 **81 条**（bug / shortcoming / quality / architecture / security 五类目）。
- 输出：去重合并后 **61 项**（编号 F-01…F-61），逐项定级与归属域。
- 级别分布：**P0 × 1，P1 × 16，P2 × 44**。
- 主归属域分布：服务层 18、采集层 17、引擎层 12、前端 5、数据层 2、跨域 3、工程规范 4（共 61；部分条目跨域，按主域计入，次域见总表）。

---

## 0. 汇总口径

### 0.1 定级标准
| 级别 | 定义 |
|---|---|
| P0 | 已构成可被未授权方直接利用的安全漏洞或必然危害（凭据裸奔/接管），迭代启动即修 |
| P1 | 正确性缺陷（结果错误/静默失效）、关键安全弱点、阻塞演进的结构问题，本迭代必修 |
| P2 | 质量缺陷、防御纵深、体验一致性、工程卫生，本迭代排期修 |

### 0.2 合并规则
- 同一根因多条合一，保留最完整描述与全部 file:line 证据；现象叠加不丢失。
- 合并条目的级别**取来源并集的最高档**（只升不降，杜绝无据降级）。级别冲突的合并对见附录 B。
- 每条保留「来源」列指向原始条目编号（原始条目按提交 JSON 顺序编号 #1–#81）。

### 0.3 归属域定义
| 域 | 覆盖 |
|---|---|
| 服务层 | adminServer.mjs、configStore.mjs、feishuAuth.mjs 等 HTTP/配置/鉴权面（含 docker-compose 部署面注记） |
| 引擎层 | taskEngine/*（manager、pipeline、queue、reconcile、integrity） |
| 采集层 | channels/*、recon、llmAgent、webSearch、toc/extractor、converter、assets、naming、orchestrator、autonomous |
| 数据层 | db/*（store、migrate） |
| 前端 | public/admin.html |
| 跨域 | 跨文件共享契约/死代码/注释修正（F-42、F-43、F-47），由总规划统筹分派 |
| 工程规范 | package.json、.env.example、.dockerignore、Dockerfile、根目录卫生、测试接入（不属五个代码域，单列跟踪） |

### 0.4 依赖风险扫描说明
安全类目原始 12 条（#70–#81）逐条核对，**均不含 npm audit 依赖项**；汇总员本轮实际执行 `npm audit`，输出 `found 0 vulnerabilities`——依赖面当前无已知漏洞条目，本计划因此不含依赖类 F 编号。若后续锁定文件变更后复扫出漏洞，按附录 D 流程追加 F-62+。

### 0.5 汇总员本轮实际执行的核查（如实记录）
| 核查 | 命令/方式 | 结果 |
|---|---|---|
| 根目录残骸（#34/#68） | `dir /a` | 确认存在 `!u(G).includes(p)).join('`（0 字节）、`-p` 目录、根级 0 字节 `app.db` |
| engines 声明（#32） | 读 package.json | `engines.node = ">=20"`（package.json:27-29），scripts 无 test 入口 |
| adminServer 行数（#51/#29） | `find /c /v "" src\adminServer.mjs` | 924 行（审计称约 925，吻合） |
| data/ 残留（#68） | `dir /a data` | 确认 tmp-accounts、tmp-e2e-auth-session、tmp-e2e-cfgtest1、tmp-smoke、app.db.bak/-shm.bak/-wal.bak |
| 依赖漏洞 | `npm audit` | found 0 vulnerabilities |

未执行：smoke/e2e/夹具脚本（审计员标注其会写 data/tmp-*，本轮汇总职责为只读合并，未重跑；各条目保留原始运行时验证记录）。

---

## 1. 问题总表

> 排序：P0 → P1 → P2，同级内按域聚类。「来源」为原始发现编号。

| 编号 | 类别 | 模块 | 级别 | 现象 | 触发 | 根因 | 修复方案 | 归属域 | 来源 |
|---|---|---|---|---|---|---|---|---|---|
| F-01 | security | configStore/adminServer/docker-compose | P0 | 默认管理员密码 admin123 硬编码且无首登强制改密，启动无条件明文打印该密码；叠加 compose 默认 HOST=0.0.0.0 并发布 8787，账号矩阵 Cookie 与 llmApiKey 可被同网段任意主机直读 | 与部署主机同网段者用 admin123 调 POST /api/login 成功后 GET /api/accounts 取全部站点 Cookie 明文，并可下发任务/清数据 | configStore.mjs:24 DEFAULTS.adminPasswordHash 固定 sha256('admin123')；adminServer.mjs:914 启动打印默认密码；setConfig（configStore.mjs:99-137）无首登强制改密流程；docker-compose.yml:6-13 发布 0.0.0.0:8787；GET /api/accounts（adminServer.mjs:514-521）注释自认不脱敏 | 首登强制改密（adminPasswordHash=默认哈希时拒绝其余 /api/* 并引导改密）；compose 默认绑 127.0.0.1；启动检测：默认哈希且需外网绑定时告警/拒启；默认密码提示仅在等于默认哈希时打印（与 F-48 同点位）；GET /api/accounts 响应脱敏 | 服务层（含部署面） | #70,#71 |
| F-02 | security | recon/llmAgent/channels+pipeline 抓取管道 | P1 | 全部抓取面对用户提交 URL 与 LLM 决策 URL 均无内网/私网地址过滤，构成 SSRF；且存在「被爬页面内容注入→探内网」链路 | ①提交 http://127.0.0.1:8787/、http://169.254.169.254/ 等目标（adminServer.mjs:587 仅 new URL 校验即入队）；②被爬 HTML 进入 LLM 上下文（llmAgent.mjs:201 reconReport 含 recon.mjs:374-389 原始 html），诱导 LLM 调 head_probe/api_probe（llmAgent.mjs:54-70 无 URL 域校验）或输出 kb.url/repo.tarballUrl/api.endpoint（kbDownload.mjs:35、repoMirror.mjs:31、apiClient.mjs:71-74 直接拉取），探测结果经 decision.reason 落 task_events 可见 | recon.timedFetch（recon.mjs:17-30）、pipeline 的 binary/image（pipeline.mjs:105/:125）、assets.downloadImage（assets.mjs:32）统一无 IP 黑名单（私网/环回/169.254.0.0/16 元数据端点）；LLM 工具入参仅做 /^https?:\/\// 前缀检查 | 在统一 fetch 收口处（timedFetch 与 pipeline binary/image、assets.downloadImage）加「URL 解析后 IP ∈ 私网/环回/链路本地/元数据段即拒绝」，含重定向后与 DNS 解析后复检；LLM 工具与决策产出的 endpoint/kb.url/tarballUrl 做同一校验；与 F-39（api_probe 收口）配套 | 采集层+引擎层 | #72 |
| F-03 | bug | taskEngine/manager | P1 | cancel 返回后、在跑目标排空完成前调用 resume 会复活任务并把终态翻成 completed（目标仍为 canceled），取消意图被静默撤销 | 任务取消后（cancel 立即置 canceled 并返回，running 目标异步排空），排空完成前调用 resume（HTTP /api/tasks/:id/resume 对 canceled 任务直接放行） | manager.mjs:491 resume 仅拒绝 queued/running 任务状态，不检查 this.inflight 是否仍有本任务目标；manager.mjs:574-597 cancel 立即置 canceled 而 running 目标异步收尾；reconcile.mjs:216-227 planResume 把 status='running' 的目标重新入队；manager.mjs:701-704 终态判定把 canceled 目标计为非 failed → 全 canceled 行收敛为 completed。运行时验证（node test2.mjs，本地夹具+内存库）实锤：终态 completed、目标 canceled、summary 含半途 manifest | resume 前若 inflight 存在本任务目标则等待排空或显式拒绝；planResume 不把 canceled 任务名下 running 目标入队（先按协停语义处理）；finishTaskIfTerminal 对含 canceled 行的任务保持 canceled 而非收敛 completed | 引擎层 | #1 |
| F-04 | bug | taskEngine/manager+db/store | P1 | 对 running 状态目标调用 refetchTarget 返回 ok:true 但补抓被静默吞掉，且目标 params 已被写入 forceAll/forceUrls 残留 | 目标执行中（in-flight）发起 POST /api/tasks/:id/targets/:tid/refetch 或直接调 manager.refetchTarget | manager.mjs:552-573 refetchTarget 不检查目标当前状态即置 pending；store.mjs:244-268 claimTarget 只看 status='pending' 不校验租约，导致立即被领取；manager.mjs:251 #onClaimed 的 in-flight 防重早退后不回写不延迟，行状态被 claim 翻成 running 后再由原执行体覆盖为 done。运行时验证（node test2.mjs TEST C）实锤：refetch 返回 ok、章节只下载一次 | refetchTarget 对 status='running' 的目标拒绝并返回明确错误（或登记待执行标记、由执行体收尾后自触发）；claimTarget 对带活跃租约的行不领取 | 引擎层（+数据层租约校验） | #2 |
| F-05 | bug/architecture | adminServer+taskEngine/manager | P1 | submitAndGetTask 可能返回错误 taskId（甚至把别的任务的 downloadToken 明文返回给本次请求）；HTTP 层靠 DB 轮询+启发式匹配拿新建任务句柄，每次创建固定引入 50-150ms 轮询延迟 | 100ms 窗口内存在其他新建任务：①前一次创建先落库且候选唯一即命中；②并发提交同名任务（name 均为 sanitize(target,40)）时 find 恒命中第一条 | adminServer.mjs:214-231 用「轮询 listTasks({limit:20}) + createdAt≥since + name 匹配或唯一候选」反推新建任务行，无创建标识关联（纯代码级确认，未起服复现）；/api/crawl（:588）与 POST /api/tasks（:695）共用该函数；adminServer.mjs:324-335 waitForTargetsSettled 50ms 忙等；根因是 manager.submit 契约只在终态 resolve（manager.mjs:223-225），不提供同步 create 句柄 | manager.submit 拆分 create/await 两段（或加 createOnly 选项）同步返回任务行/id；adminServer 删除轮询猜测与忙等，改用返回值；过渡期若保留则在 payload 带请求级 nonce 存入任务 params/事件再反查 | 服务层+引擎层 | #3,#53 |
| F-06 | bug | taskEngine/manager+db/store | P1 | #refreshStats 在每个目标终态触发全库同步扫描，阻塞事件循环，期间所有并发下载协程停摆 | 任务/目标数量较大时（listTasks({limit:200}) × 每任务全部目标行），每次任一目标收敛都同步执行数百条 SQL；与 manager.mjs:606「stats 低频调用」注释相悖 | manager.mjs:355 finally 每目标终态调用；manager.mjs:599-618 应用层遍历补计数（store 无目标计数访问器） | store 增加按 status 的 targets COUNT 聚合访问器；#refreshStats 降为低频定时/按需（事件驱动节流） | 引擎层（+数据层访问器） | #58 |
| F-07 | bug/shortcoming | converter/assets+siteCrawl/apiClient | P1 | 图片下载完全绕过限流与超时收口：assets.mjs:32 裸 fetch 无 AbortController、不过 HostRateLimiter；content-type 守卫为空实现（HTML 错误页会被存成 .png） | noImages=false 抓图片密集站点（siteCrawl/apiClient convert 阶段） | siteCrawl.mjs:153 声明的扩展位 fetchImpl: ctx.http?.image 被 convertPage 静默忽略（converter.mjs:42 形参表无 fetchImpl，:73 直调 assets.mjs:32 的裸 fetch）；assets.mjs:35-37 content-type 检查 if 体为空注释；违反 pipeline.mjs:59「通道不得绕过裸 fetch（§13.1）」自家红线 | convertPage 增加并使用 fetchImpl 参数（缺省回退现行为），接通 ctx.http.image；assets.downloadImage 增加 AbortController 超时、走限流并落实 content-type 拒存 | 采集层（+引擎层 ctx.http.image 供体） | #9,#59 |
| F-08 | shortcoming | pipeline+kbDownload/repoMirror+recon | P1 | 凭据保险库承诺「爬取时按域名后缀自动匹配携带 Cookie」，但账号矩阵 cookie 只在浏览器渲染路径生效；静态抓取与 kb/repo 归档下载完全不携带 | 为需登录的静态站（或 playwright-core 未安装时任何站点）配置启用账号后提交任务 | cookie 注入仅存在于 recon fetchHtmlRendered/fetchHtmlSmart 渲染路径（recon.mjs:266-280），playwright 缺失时返回 null 回落静态（recon.mjs:252）；pipeline ctx.http.get 静态分支明确丢弃 cookieHeader（pipeline.mjs:83 注释「暂不支持」）；kbDownload.mjs:35、repoMirror.mjs:31 的 ctx.http.binary 不传 cookieHeader | pipeline buildFetchCtx 静态 get 分支与 kb/repo binary 调用点接入 store.pickAccountForHost 注入 Cookie 头（注入点走统一收口，便于叠加 F-02 校验） | 引擎层+采集层 | #37 |
| F-09 | shortcoming | adminServer+admin.html+manager | P1 | 批量/多任务高级参数的「LLM autoTune」勾选框是无效开关：勾选后 params.autoTune 被后端白名单静默丢弃，任务实际仍只按全局 autoTuneEnabled 执行；不勾选也无法关闭 | 提交批量或多任务时勾选 p_autoTune（admin.html:470 → collectParams admin.html:1238，注释自认「待任务引擎支持」） | adminServer sanitizeParams 白名单 PARAM_NUM/PARAM_BOOL（adminServer.mjs:234-245）无 autoTune，落入 dropped 仅 log.warn；manager #autoTune 只读全局 getConfigRaw().autoTuneEnabled（manager.mjs:432），无任务级消费点 | PARAM_BOOL 增加 autoTune 并在 manager #autoTune/#resolveParams 按任务参数短路（推荐）；或先从前端移除该勾选框 | 服务层+前端+引擎层 | #21,#36 |
| F-10 | shortcoming | admin.html+configStore | P1 | 配置页 API Key 输入框按提示「留空表示不修改」操作后，保存任意配置会把已存的 llmApiKey 清空（界面却声称不回显明文/仅显示是否已设置） | loadConfig 回显脱敏占位符（admin.html:664），用户清空输入框再保存（admin.html:292 placeholder 承诺留空不改） | saveConfig 无条件提交 llmApiKey（admin.html:684）；configStore.setConfig 只跳过脱敏占位符 '••••••••'，空串按 string+allowEmpty 落盘为空（configStore.mjs:107-108,120-123），后续 decideChannel 静默降级决策树 | saveConfig 对 llmApiKey 空串不提交该键（对齐 tunableNums「留空跳过」策略 admin.html:695-707）；configStore 侧对空串覆盖已有值的行为可同步加固 | 前端+服务层 | #38 |
| F-11 | bug | public/admin.html | P1 | 任务观测台每行的统计进度（nprog）把 ico() 生成的 SVG 以源码文本形式显示，图标永远渲染不出来 | 任何任务进入任务列表后渲染或 6s 原位刷新 | progressText（admin.html:956-969）内嵌 ico() HTML 片段，但 admin.html:990 用 esc() 转义后经 innerHTML 插入、admin.html:1018 用 textContent 赋值；同文件 typeLabel/headerActions 均未转义插入同类片段 | admin.html:990 去掉 esc() 并把 1018 的 textContent 改为 innerHTML（progressText 输出仅含内部数字与图标，不含用户数据） | 前端 | #17 |
| F-12 | bug | autonomous | P1 | 自愈动作 switch_channel 实际失效：日志宣布「切换通道 → X」后下一轮 decideChannel 重新决策丢弃该切换；若 LLM 决策稳定则同一异常循环至 MAX_HEAL_ROUNDS 耗尽 | 自愈循环中 LLM/heuristicHeal 返回 action=switch_channel（llmAgent.mjs:358 明确该语义） | autonomous.mjs:121-126 把 heal.channel 写到本轮局部 decision 对象后 continue，下一轮 autonomous.mjs:62 重建 const decision = await decideChannel(...)，赋值被整体覆盖；循环内 decision 每轮重建，副作用无处持久化（currentRules/needsBrowser 都有跨轮变量，唯独 channel 没有） | 增加跨轮 forcedChannel 持久变量，下一轮决策后以其覆盖 decision.channel（或直接跳过 decideChannel） | 采集层 | #10,#56 |
| F-13 | architecture/quality | adminServer | P1 | adminServer.mjs 单文件约 925 行（实测 924），handle() 单函数约 550 行内联 20+ 条路由，鉴权/下载直链/配置/账号矩阵/任务 CRUD/事件轮询全部内联，getTask-or-404 样板重复 7 处；新增路由只能在巨型 if 链上追加并小心维护分支顺序 | 阅读/修改/新增任意 admin 路由（/api/accounts/feishu-login 须先于 :id 匹配，adminServer.mjs:543 注释自证） | adminServer.mjs:338-887 表现层无 router/分层拆分，路由表与业务 service 混在同层，随账号矩阵/autoTune 等多轮改造持续膨胀 | 拆 method+regex 路由表分文件注册；提取任务存在性校验等公共助手（消灭 7 处样板）；预留 accountService/maintenanceService 薄业务层；adminServer 只留 HTTP 编解码与鉴权。建议安排在 F-01 与路由级安全修复之后执行，后续路由级小修落在新结构上 | 服务层 | #29,#51 |
| F-14 | architecture/shortcoming | taskEngine/manager+adminServer | P1 | pause/resume 调度语义未收口到引擎：manager 无 pause 实现，adminServer 的契约探测恒假走 DB 兜底；兜底只冻结暂停时刻已 pending 的目标，暂停后重试目标仍会被再次执行；resume 也在表现层直写 DB 解冻 | 对含在跑/待重试目标的任务调 POST /api/tasks/:id/pause；POST /api/tasks/:id/resume | manager 全文无 pause（仅 resume/refetchTarget/cancel/stop，manager.mjs:487/552/574/619）；adminServer.mjs:772 typeof 探测恒走 :779-784 的「next_run_at 推远期」兜底，在跑目标失败后经 scheduleRetry 重新置 pending（manager.mjs:372-375）不受冻结约束；resume 路由直接 updateTarget 解冻（adminServer.mjs:723-728）；冻结/解冻规则同时存在于 manager 与 adminServer 两处，与 manager.mjs:118「并发控制唯一权威」定位矛盾 | manager 补任务级 pause/resume 契约实现（pause 标志在 #admission/领取闸拒绝该任务目标，resume 统一清除，含事件/镜像）；adminServer 路由只透传调用并展示计数，删除 DB 兜底分支 | 引擎层+服务层 | #15,#41,#52 |
| F-15 | architecture | taskEngine/pipeline+channels/base | P1 | 引擎驱动与通道基座双向依赖：taskEngine/pipeline.mjs:10 静态 import channels/base 的 siteDirName/sectionDirName，而 channels/base.mjs:247 又动态 import taskEngine/pipeline 作回退驱动，违反 §4.5 红线注释「引擎驱动通道」 | 任何 pipeline 加载即成立；与 F-45 的回退驱动互为存在理由 | siteDirName/sectionDirName 本是 pad+sanitize 的纯命名工具（base.mjs:15-21），放错在 channels 层，导致 taskEngine 反向 import 业务层 | 把 siteDirName/sectionDirName/chapterFileName 移入 naming.mjs，pipeline 改从 naming import，消除 taskEngine→channels 依赖（先于/伴随 F-45 执行） | 引擎层+采集层 | #54 |
| F-16 | architecture | recon | P1 | recon.mjs 职责混装并静态依赖数据层：名为侦察层却同时承担全局 HTTP fetch 收口（timedFetch/fetchHtml*）、浏览器池（acquireBrowser）、账号 cookie 选用；静态 import db/store 导致 CLI 纯单次抓取会静默创建控制面 data/app.db | 任何走 fetchHtmlSmart/rendered 的抓取（SPA 站点或账号矩阵路径）都触发 store.getDb()（store.mjs:50-62 打开即建库+迁移） | recon.mjs:11 静态 import db/store，fetchHtmlSmart:307/fetchHtmlRendered:268 直接调 pickAccountForHost；基础设施（fetch/浏览器池）与侦察业务、账号数据访问三层耦合在同一模块 | 拆分 recon 为 httpInfra（timedFetch/浏览器池）+ recon（probe/detect），账号选用经注入回调传入，使 CLI 纯抓取路径零 DB 依赖。建议先于本域其他 recon 类修改（F-24/F-35/F-37/F-38/F-39）执行 | 采集层 | #55 |
| F-17 | shortcoming/architecture | orchestrator+autonomous+llmAgent | P1 | 新通道接入需改动 4+ 处：两份重复 pickChannel 映射 + LLM prompt 通道词表 + 兜底决策树各自硬编码 api/kb/repo/crawl/gated；漏改任一处即出现「LLM 决策出该通道但 pickChannel 返回 null」（orchestrator.mjs:65 直接 throw） | 新增第五个通道（如 rss/sitemap）时 | orchestrator.mjs:24-31 与 autonomous.mjs:18-20 两份重复 pickChannel 映射；llmAgent.mjs:157-161 prompt 词表与 :254-268 兜底决策树各自硬编码；无中心通道注册表 | 建 channels/registry.mjs 导出通道清单（name/module/description/heuristics），orchestrator/autonomous/llmAgent 从注册表消费 | 采集层 | #57 |
| F-18 | bug | taskEngine/integrity+manager/reconcile | P2 | resume 补检（recheckTarget）把健康 done 目标误判完整性未通过并注入 forceAll 整目标重抓（报告 skipped=1≠0，实为 canceled 兄弟目标的口径差） | 任务含 ≥1 canceled 目标（或内存合成 skipped 条目）且某 done 目标 integrity_json 为 NULL（存量导入任务 migrate.mjs:222 恒 NULL、或 #runIntegrity 异常跳过未回写）时执行 resume | manager #touchProgress（manager.mjs:650）把 canceled 计入 progress.skipped 且 total 含合成条目，而 integrity.mjs:265-271 的 [1c] 计数只认 status==='skipped' 且 rows 仅 DB 行；manager #runIntegrity 路径用 taskView（manager.mjs:406-413）抹平差异，reconcile.mjs:138-153 recheckTarget 传原始 task 行未抹平。运行时验证（node test3.mjs）实锤：落盘 2/2 完全一致仍报 record_count 失败 → forceAll | integrity.mjs [1c] 计数与 progress_json 口径对齐（canceled 计入 skipped、total 扣除无行合成条目），或 reconcile.recheckTarget 复用 manager 的现场合成 progress 视图 | 引擎层 | #4 |
| F-19 | bug | taskEngine/manager | P2 | _task.json 镜像中合成 skipped 条目的 seq 与 DB 目标行 seq 重复（实测 targets seq=[2,2]），旧前端按 seq 识别目标会错乱 | 任务同时存在 DB 目标行和撞键/非法合成条目（双目标任务第 1 个撞键、第 2 个正常建行） | manager.mjs:766 写镜像用位置公式 rows.length+i+1 重编合成条目 seq，覆盖了 listSyntheticTargets（manager.mjs:236-246，实测 seq=1 正确）已维护的真实 seq。运行时验证（node test3b.mjs）实锤 seq 碰撞 | 镜像写入直接沿用 s.seq（已保证非空不冲突），删除 rows.length+i+1 位置编号 | 引擎层 | #5 |
| F-20 | bug | toc/extractor | P2 | rules.classDepthMap 模式下章节树系统性错位：应为章节的链接被提升为栏目（实测 /b 与 /a 并列成两个空栏目） | crawl 通道决策带 classDepthMap 且容器内存在会被过滤的锚（# 锚点/javascript:/无文本等，几乎所有真实页面都有） | extractor.mjs:96-105 classDepthMap 循环按 $(containerSel).find('a') 的全量索引 i 写 items[i].depth，而 items 只保留过滤+去重后的锚，索引一一错位。运行时验证（node test4.mjs A 项）实锤 | 先在收集 raw 时为每个合法锚记录其在 find('a') 中的原始索引，classDepthMap 循环据此回填对应 item | 采集层 | #6 |
| F-21 | bug | converter | P2 | 正文选择器命中多个元素时只转换第一个元素，其余内容静默丢失（多 article 页面只归档第一篇） | 页面中 rules.content 或 pickContent 选中的选择器匹配多个节点 | converter.mjs:22-32 pickContent 用 text() 汇总全部匹配的长度选容器，converter.mjs:44-47/65 却用 el.html() 只取第一个匹配的 HTML。运行时验证（node test4.mjs B 项）实锤 text()='AAAABBBB' 而 html()='AAAA' | 取内容时遍历全部匹配元素拼接 el.map((_,n)=>$(n).html()).get().join('\n')，或 pickContent 只在唯一匹配时采纳 | 采集层 | #7 |
| F-22 | bug | taskEngine/pipeline | P2 | binary/image 下载超时后在途请求不被中止，反复超时会堆积并行的僵尸 fetch 占用连接与带宽 | 下载/图片响应体读取超过 requestTimeoutMs 触发 withTimeout 超时 | pipeline.mjs:31-37 withTimeout 只赢下 Promise.race、输方继续后台跑；:105/:125 的 fetch 未传 AbortSignal（对比 recon.mjs:17-30 timedFetch 有 AbortController）；重试循环 attempt（:40-56）再叠加新请求 | binary/image 用 AbortController 把 withTimeout 超时与 fetch 关联（超时即 abort），重试前确保上一请求已终止 | 引擎层 | #8 |
| F-23 | bug | channels/repoMirror+kbDownload | P2 | repo/kb 通道重跑（refetch/forceAll/换版本）时 _src/_kb 解包目录不清空，上游已删除文件的陈旧副本被当作章节继续输出 | 同一目标目录第二次及以后执行 repoMirror/kbDownload 的 plan（新 tarball 文件集小于旧包） | repoMirror.mjs:39-45 与 kbDownload.mjs:47-53 只 mkdir recursive 后直接 tar.x 覆盖解包，不 rm 旧目录，walkMd 会把残留旧 .md 一并收进 units | 解包前 await rm(extractDir, { recursive: true, force: true }) 再 mkdir | 采集层 | #11 |
| F-24 | bug | recon | P2 | playwright-core 已安装但 Chromium 二进制缺失/浏览器崩溃时 fetchHtmlRendered 抛错而非返回 null，预期「回落静态抓取」永不执行，渲染页单元直接失败 | Docker 未配 CHROMIUM_PATH 或浏览器实例启动/新建上下文异常 | recon.mjs:206-223 acquireBrowser 内 pw.chromium.launch 抛错未捕获（getPlaywright 只验证模块可加载）；recon.mjs:258/282 newContext/newPage 抛错也向上抛；pipeline.mjs:76-79 的 `if (!p) p = await fetchHtml(...)` 只覆盖返回 null 的分支 | fetchHtmlRendered 全程 try/catch（launch 失败与 newContext 失败均返回 null），保持「缺能力返回 null」契约 | 采集层 | #12 |
| F-25 | bug | channels/apiClient | P2 | recursive_tree 递归中子节点 API 调用失败时整棵子树静默丢失：无 failedUrls、无 anomalies，integrity 四项分页校验因 unitsExpected 自洽而恒过 | 递归遍历中任一 fetchNode 抛错（限流/网络抖动/5xx 耗尽重试） | apiClient.mjs:112-119 catch 后仅 log.warn 并置 children=null 把该节点当叶子，失败信息不进入 failedUnits/anomalies/truncated 任何计账通道 | 子树获取失败计入 ctx 级异常列表（plan 返回 anomalies 或记 manifest.failedUrls），让完整性与自愈链路可感知 | 采集层 | #13 |
| F-26 | bug | channels/apiClient | P2 | 用户/autoTune 显式设置 maxDepth=5（等于哨兵默认值）会被忽略，转而采用 LLM 决策的 api.maxDepth，可能比用户要求抓得更深 | params.maxDepth 显式为 5 且 decision.api.maxDepth 给出了其他值 | apiClient.mjs:195-196 用 `pMd !== 5` 判断「是否显式调整」，显式 5 与代码默认 5 不可区分，落入 api.maxDepth 优先分支 | 参数链中用独立存在性标记（如 params.maxDepthExplicit）替代数值哨兵，或在 autoTune/用户参数注入时携带来源标记 | 采集层 | #14 |
| F-27 | bug/shortcoming | adminServer+admin.html | P2 | GET /api/tasks 分页与计数全面失真：任务数超过 500 后 offset/limit 分页与 status 过滤都只在最近 500 行内生效且静默无提示；响应不含 total，页脚恒显「共 0 条」且「下一页」可无限翻到空页 | 任务数 >500 或过滤目标不在最近 500 条内；任意分页/筛选请求 | adminServer.mjs:651 固定 listTasks({limit:500}) 后内存过滤（:653-656）与 slice（:658），store.listTasks 本身支持 limit/offset 下推却未使用；adminServer.mjs:659-670 响应缺 total 字段（store.mjs:183/185 本已计算），前端 tkTotal=r.total\|\|0 恒 0（admin.html:1031/1058/1061） | 把 status 过滤与分页下推到 store.listTasks 的 SQL 参数，响应补状态过滤口径下的 total，前端用 total 约束翻页边界 | 服务层+前端 | #16,#19,#40 |
| F-28 | shortcoming | adminServer+admin.html | P2 | 单任务模式「实时日志流」在事件总数超过 2000 条后停止追加新日志（状态徽章仍在跳，日志冻结） | 单任务经 /api/crawl+pollJob 观测，任务事件累计 >2000 条（大站点逐章进度很快超限） | /api/jobs/:id 日志按「lastSeq-2000 起最近 2000 条」滑窗返回（adminServer.mjs:623-627），而 pollJob 用数组长度 lastLen 作增量游标（admin.html:878-890），滑窗后长度恒 2000，i<length 循环永不执行 | /api/jobs/:id 增加 afterSeq 游标参数，或单任务日志改走任务观测台已有的 /api/tasks/:id/events 游标轮询 | 服务层+前端 | #39 |
| F-29 | shortcoming | reconcile+admin.html | P2 | 取消任务后点「续跑」永远返回「可续跑 0 个目标」且任务回到 canceled：canceled 目标不参与续跑对账，只能逐目标手动重抓，「取消→反悔→继续」不闭环 | 任务取消后展开详情点击「续跑（已完成目标自动跳过）」（admin.html:1113-1114 对所有非 active 任务展示） | planResume 对 canceled 目标记 unhandled_status 不入队（reconcile.mjs:251-252），manager.#judgeTerminalFromRows 又把全 canceled 任务收敛回 canceled（manager.mjs:543-551） | planResume 将 canceled 目标纳入可入队（同 skipped 撞键解除逻辑），或 UI 对全 canceled 任务隐藏续跑并提示需逐目标重抓；与 F-03 共享 planResume/终态判定语义，建议一并决策 | 引擎层+前端 | #42 |
| F-30 | shortcoming | queue+adminServer+admin.html+recon | P2 | 参数链路失效三连：①任务级「批量大小/事件冲刷间隔」提交后收下即死（存进 params_json 无人读取）；②全局 batchSize/flushIntervalMs 保存后不「立即生效」（admin.html:278 承诺），必须重启进程；③probeCacheTtlMs 白名单键对应的 setProbeCacheTtl 全仓零调用 | 提交任务时填高级参数「批量大小」（admin.html:468→1233）；系统参数页改批量参数并保存（admin.html:337-345）；经 API 传 params.probeCacheTtlMs（adminServer.mjs:234 白名单放行） | getEventBuffer 进程级单例仅在首次创建时一次性读取 globalParams（queue.mjs:204-206,270-279；manager.mjs:102），config reload 不传导到已存在单例；recon.mjs:35 注释声称「启动序由 manager/adminServer 经 setProbeCacheTtl 设定」但该函数无调用方（recon.mjs:38） | reload 后按新配置热更新/重建 EventBuffer；任务级进程级键从 UI/参数白名单移除并在文档标注「需重启」；setProbeCacheTtl 接线到 runStages 入口或删除并修正注释 | 引擎层+服务层+前端 | #43,#44 |
| F-31 | shortcoming | adminServer+admin.html | P2 | 产物浏览接口 /api/output 是「有后端无 UI」的孤儿能力：新前端无任何调用点，独立浏览 output 产物树的入口在视觉重构后丢失 | 使用者想在任务列表之外浏览 output/ 目录（多任务混杂时按目录找产物） | 路由保留且自述「本接口恢复可用」（adminServer.mjs:638-643），但 admin.html 全文无 /api/output 调用（grep 验证仅 adminServer 两处命中），任务抽屉只提供 per-task files | 任务观测台补「产物目录」入口消费 /api/output，或删除该死路由 | 服务层+前端 | #45 |
| F-32 | shortcoming | admin.html+adminServer | P2 | 凭据保险库的飞书登录态徽章初始写死「未登录」且从不回读：已有启用飞书账号时打开页面仍显示未登录 | 已通过扫码写入启用账号后，重新打开/刷新凭据保险库页 | #accFeishuStatus 静态初始值（admin.html:538），仅 feishuLogin() 成功后更新（admin.html:839-858）；后端 /api/auth/feishu-status 保留（adminServer.mjs:501-510）但新前端从不调用（grep 验证） | loadAccounts 时并行请求 /api/auth/feishu-status 回填徽章与来源 | 前端 | #46 |
| F-33 | bug/shortcoming | admin.html+adminServer | P2 | 撞键/非法目标的合成 skipped 条目（无 DB 行、id=null）在详情抽屉渲染「重抓」按钮，点击必然 404「目标不存在」toast | 任务详情含撞键/非法目标合成条目（GET /api/tasks/:id 的 mergedTargets 输出）并点击其重抓按钮 | renderTargetRow 对每行无条件渲染（admin.html:1100），syntheticToTarget 的 id 为 null（adminServer.mjs:305-315），onclick 传 'null' → /api/tasks/:id/targets//refetch 无法命中路由正则（adminServer.mjs:809/820-822）落入 404 | g.id 为空或 status==='skipped' 且无 conflictTaskId 解除时隐藏/禁用重抓按钮（合成条目本无产物可补抓） | 前端 | #20,#47 |
| F-34 | shortcoming | channels/apiClient+converter | P2 | 「仅文本，跳过图片下载」勾选对 API 通道目标不生效：apiClient.convert 未透传 noImages，正文图片仍会下载本地化 | 单任务/高级参数勾选 noImages（admin.html:428/469/1237），LLM 决策走 api 通道 | siteCrawl 已透传（siteCrawl.mjs:150），而 apiClient.convert 调 convertPage 不传该键（apiClient.mjs:270-287，注释自述「api 通道不传 noImages」），convertPage 默认 false 照常下载图片（converter.mjs:42,73） | apiClient.convert 补 noImages: ctx.noImages \|\| ctx.params?.noImages | 采集层 | #48 |
| F-35 | quality/shortcoming | recon+webSearch+admin.html | P2 | recon 与 webSearch 在模块加载期快照 settings.userAgent/requestTimeout，管理台修改 UA/超时并 reload 后探测链路仍用旧值（页面承诺「立即生效」）；同进程内两套 UA 口径 | 管理员修改 User-Agent 或请求超时后不重启进程继续抓取 | recon.mjs:14 与 webSearch.mjs:7-8 模块顶层一次性取值；config.reload()（config.mjs:22-25）只替换 settings 导出，不影响已捕获的模块常量；probeUrl/timedFetch 缺省 UA（recon.mjs:17,51）持续旧值，而 pipeline 路径每次现读 settings.userAgent（pipeline.mjs:79/83） | DEFAULT_UA/UA/TIMEOUT 改为函数内现读 settings 或提供统一访问器 | 采集层 | #31,#49 |
| F-36 | shortcoming | admin.html+adminServer | P2 | 单任务撞键被 skip 时 UI 无任何提示：后端专门返回 skipped:1，前端一律 toast「任务已启动」，任务秒终态且徽章「已完成」，用户误以为爬取成功 | 同一 URL/关键词已有未终态任务时再次单任务提交（/api/crawl 返回 {jobId, skipped:1}，adminServer.mjs:592-595） | startCrawl 只判 r.error 后固定 toast('任务已启动') 并 pollJob（admin.html:863-872），完全忽略 skipped 字段（撞键事件只在任务观测台日志里） | startCrawl 检查 r.skipped 并 toast「目标撞键已跳过（存在未终态同键任务）」 | 前端 | #50 |
| F-37 | bug | recon | P2 | probeUrl 对 403/401 的「带浏览器 UA 复测」与首次请求使用完全相同的 UA（DEFAULT_UA 本就是 Chrome UA），属无效重复请求；needsBrowser 信号永远不会由此路径产生，SPA 渲染降级判断失真 | 任何内部调用（recon/detectRepo/detectApi/detectKbDownload/llmAgent head_probe 均不传 ua）命中 403/401 时；UA 识别型反爬站点 | recon.mjs:51 形参默认值即 DEFAULT_UA，recon.mjs:65 复测仍硬编码 ua: DEFAULT_UA 与 r1 完全一致（注释 :64「带浏览器 UA 复测」与实现不符）；DEFAULT_UA 从早期自定义 UA 演化为 Chrome UA（config.mjs:16-17）后复测分支未同步更新为另一 UA 形态 | 复测改用固定的真实浏览器 UA 常量（与 settings.userAgent 解耦，注意与 F-35 现读语义协同），或删除该无效重试并同步修正注释 | 采集层 | #18,#63 |
| F-38 | bug | recon+taskEngine/pipeline | P2 | browserPoolSize 是进程级全局且被每次 run 覆写：多目标并发、各目标参数不同时，后启动的 run 静默改写先启动 run 的浏览器池上限，限流面失效或过紧 | targetConcurrency≥2 且各目标 browserPoolSize 参数不同 | pipeline.mjs:192 createRunCtx 每次运行调 setBrowserPoolSize(params.browserPoolSize)，recon.mjs:176-179 直接改模块级变量；每 run 参数泄漏进进程全局单例状态，无所有权/会话绑定 | 池上限改为取「所有活跃 run 的最大值」或池实例随 run 生命周期创建、run 结束归还 | 采集层+引擎层 | #61 |
| F-39 | bug | llmAgent | P2 | api_probe 工具绕过统一 fetch 收口且无超时：直接裸 fetch，无 AbortController、不过 timedFetch 也不经限流，单次调用最长挂到 undici 默认 ~5 分钟，期间目标执行体被阻塞 | LLM 探测挂起的目标端点时 | llmAgent.mjs:66 与 :116 直接裸 fetch；recon.timedFetch（recon.mjs:17-30）已收口超时+UA 却未复用 | api_probe 改用 probeUrl/timedFetch 并带显式超时（如 10s）；同时使其纳入 F-02 的 SSRF 校验面 | 采集层 | #62 |
| F-40 | bug | taskEngine/manager+queue | P2 | 多处进程级集合只增不清：_syntheticTargets（含 URL 明文）、_progressTouchAt、_startedTasks 部分清理、HostRateLimiter.buckets 每 host 永驻；管理后台长期驻留连续跑大量任务时内存单调增长 | 管理后台长期驻留连续跑大量任务 | manager._syntheticTargets（manager.mjs:214 set，settle/终态均不删，:723 只读）、_progressTouchAt（manager.mjs:641）、_startedTasks 仅 resume/refetch 清理；HostRateLimiter.buckets（queue.mjs:113-117）无 LRU/过期；合成条目设计为「无 DB 行仅内存」（manager.mjs:233 注释）但未绑定任务终态清理 | 任务终态（#settle/#finishTaskIfTerminal）删除 _syntheticTargets/_progressTouchAt 条目；HostRateLimiter 加空闲驱逐 | 引擎层 | #64 |
| F-41 | quality | db/store | P2 | appendEvents 在同一事务内对每条事件执行 SELECT MAX(seq)+1 再 INSERT（每批 100 条即 ~200 条语句），另加每 flush 逐任务 trim 查询；高日志量时事件入库成 SQLite 写热点 | 高日志量目标（大站数千章节逐章 progress） | store.mjs:334-338 task 内 seq 用「查最大值+1」而非计数器/窗口函数，O(N) 语句/批；store.mjs:341-344 每 flush 逐任务 trim；task_events 已有 AUTOINCREMENT id（migrate.mjs:126）却另维护 task 内 seq | 改用 INSERT ... SELECT COALESCE(MAX(seq),0)+1 一条语句或维护 per-task 计数（kv/内存）；trim 改为低频触发 | 数据层 | #60 |
| F-42 | quality | manager/migrate/adminServer/store/configStore | P2 | 正确性关键契约与工具多副本靠注释人工同步：dedupKey 规范化两份（部分唯一索引 uq_targets_inflight 的正确性依赖两份永远一致）、旧状态词表两份逐字相同、行字段双读助手两份、sha256 助手 4 份 | 任一处单点修改（如 dedupKey 增加去尾斜杠规则）而另一处未改，判定口径即分裂产生漏判撞键 | manager.mjs:39-51 与 migrate.mjs:156-167 各一份 normalizeDedupKey（注释自认「两处须同步」）；manager.mjs:21 OLD_STATUS_MAP 与 adminServer.mjs:130 STATUS_MAP 词表完全相同；manager.mjs:28 pk 与 adminServer.mjs:88 fld 双读助手；configStore.mjs:59、adminServer.mjs:90、store.mjs:17、migrate.mjs:21 各自实现 sha256 hex；根因为避免 import 环（store.mjs:283 注释）各自持有 | 抽无依赖共享模块：src/contract.mjs 承载状态词表/dedupKey 规范化/行字段助手，util 模块承载 sha256；manager/migrate/adminServer/store/configStore 统一 import | 跨域（引擎+数据+服务） | #25,#26,#65 |
| F-43 | quality | src 多处 | P2 | 十余个导出函数全仓库仅剩定义处 1 个引用，属死代码；部分注释仍宣称存在消费方 | 静态引用计数扫描（PowerShell 全量计数）命中 | webSearch.mjs:147 searchKnowledgeBases、:166 rankCandidates；toc/extractor.mjs:39 extractTocMulti；naming.mjs:39/45/49 toAssetRelPath/dirName/fileUrl；manifest.mjs:9 loadManifest、:85 createManifestBuffer；channels/base.mjs:77 pool；taskEngine/integrity.mjs:498 checkTask；db/migrate.mjs:289 importLegacyTasks；recon.mjs:42/46/78 clearProbeCache/probeCacheStats/probeBatch；orchestrator.mjs:5 导入的 applyOverrides 全文件未用；queue.mjs:234 payload.i 分支（log.mjs:22-31 从不发出 i/n 键）；manifest.mjs:83 注释失真 | 删除上述死导出及其失真注释，确有留用计划的在注释中注明消费方；按文件归属分派到各域执行 | 跨域（采集/引擎/数据多点） | #22 |
| F-44 | quality | adminServer | P2 | listSyntheticTargetsSafe 的「新旧命名兼容」是自我重复的假兼容：数组两个元素同名、conflictTaskId 同键自并、模块级探测永空，第二分支永不可达，掩盖真实契约 | 每次调用 listSyntheticTargetsSafe/syntheticToTarget（/api/tasks 与 /api/crawl 响应组装） | adminServer.mjs:286 names 数组两项完全相同（循环退化）；:306 s?.conflictTaskId ?? s?.conflictTaskId 同键自并；:294-300 对 manager 模块级导出的探测永空（该函数只是 TaskManager 实例方法，manager.mjs:236） | 删除重复项与模块级探测分支，直接调 m.listSyntheticTargets(taskId) 并修正注释 | 服务层 | #23,#67 |
| F-45 | quality/architecture | channels/base | P2 | 「全项目最关键契约」（pipeline.mjs:1 自评）存在两份手工同步实现：base.mjs 的 runStagesLocal 及配套约 150-250 行复刻 pipeline 主驱动且已发生语义漂移（缺 R8 协停检查点与 stageStats 对照），回退路径实为实战死代码 | 仅 pipeline.mjs 不可用时触发回退，但漂移已存在 | base.mjs:236-241 STAGE_CODE_DEFAULTS 逐字重复 queue.mjs:19-34；base.mjs:285-309/400-481 复刻 pipeline.mjs:31-56/228-297 的 withTimeout/attempt/runStages；回退版缺 pipeline.mjs:266/274/276 的 prepare/download/convert 边界协停检查（base.mjs:452-477 仅单元边界一处），而 base.mjs:233 仍声称「语义逐条对齐」 | 删除 runStagesLocal 及配套回退（import 失败直接 throw），或降级为最小可用版本并加一致性 smoke；至少补齐协停检查点并修正「逐条对齐」注释；与 F-15（naming 移层）配套执行 | 采集层+引擎层 | #24,#66 |
| F-46 | quality | adminServer+feishuAuth | P2 | 飞书登录态检测逻辑在 adminServer 内整段镜像 feishuAuth：双份正则与话术需人工同步 | GET /api/auth/feishu-status 与 feishu-login 路径 | adminServer.mjs:194-210 checkFeishuWithCookies 逐行复制 feishuAuth.mjs:8-29 checkFeishuLogin（同一 URL、同一 /passport\|login/i 与 /(工作台\|avatar\|...)/i 判据、同一 reason 文案），仅 cookie 来源不同，adminServer.mjs:194 注释自认「逻辑镜像」 | 给 feishuAuth.checkFeishuLogin 增加可选 cookie 入参，删除 adminServer 副本 | 服务层 | #27 |
| F-47 | quality | src 多处 | P2 | 跨文件注释引用的 file:line/模块名大面积失真，误导维护者 | 按注释跳转核对即触发（审计已逐一打印目标行验证） | 重构后未回改注释：integrity.mjs:15（apiClient 实为 :293）、integrity.mjs:301（repoMirror 实为 :116）、integrity.mjs:342（siteCrawl 实为 :204）、integrity.mjs:138（base.mjs 实为 :55）、manager.mjs:168（adminServer 实为 :694）、manager.mjs:751（现为 decodePath）、store.mjs:167（现为 readBody）、migrate.mjs:7（tenancy.normalizeDedupKey 已移除）、queue.mjs:108（实为 burst ?? rateBurst）、webSearch.mjs:2（实际百度→Bing→DDG，:126-131）、base.mjs:399（实际导出名 runStagesLocal，:400） | 批量修正或删除这些行号/模块名引用；约定跨文件引用只写符号名不写行号 | 跨域 | #28 |
| F-48 | quality | adminServer | P2 | 错误处理与脱敏/日志口径不统一：同类未预期异常在不同路由分别返回 400/500；同一 adminPasswordHash 字段使用两种掩码占位符；每次启动无条件打印默认密码提示 | POST /api/tasks 引擎异常（:709 返回 400）对比 POST /api/crawl（:596 返回 500）与 maintenance（:486 返回 500）；GET 与 POST /api/config 响应对比；任意一次服务启动 | 各路由 catch 各自决定状态码（adminServer.mjs:596/709/486/532）；GET 掩码用 8 圆点（:424，同 configStore.mjs:87）而 POST 用 8 问号（:436）；adminServer.mjs:914 无条件 log.info「默认管理员密码：admin123」，管理员改密后仍照打 | 统一未预期异常返回 500（仅入参校验返回 400）；掩码占位符常量化为单一字面量；默认密码提示仅在 adminPasswordHash 等于默认哈希时打印（与 F-01 联动） | 服务层 | #30 |
| F-49 | quality | package.json | P2 | engines 声明 node >=20 低于硬性依赖 node:sqlite 的最低版本（22.5），Node 20/22.0-22.4 下安装可过、启动必炸 | 按 engines 在 Node 20/22.0-22.4 上 npm i 并启动 admin | package.json:27-29 写 node >=20，而 src/db/store.mjs:5 顶层 import node:sqlite（Node 22.5+ 才有）；Dockerfile:2 自注「node:sqlite 需 >=22.5」并因此选 node:24-slim | engines 改为 >=22.5（或与 Docker 对齐为 >=24） | 工程规范 | #32 |
| F-50 | quality | .env.example/.dockerignore | P2 | .env.example 漏列代码实际读取的 3 个环境变量；.dockerignore 漏排 backup/、根 app.db、tests/、docs/，构建上下文带上无关内容 | 按 .env.example 配置环境变量，或执行 docker build | config.mjs:18 读 FEISHU_COOKIES、adminServer.mjs:910 读 HOST、recon.mjs:217 读 CHROMIUM_PATH，.env.example（11 行）均未列出；.dockerignore 仅 7 行 | .env.example 补齐三个变量（含注释）；.dockerignore 追加 backup、app.db、*.bak、tests、docs | 工程规范 | #33 |
| F-51 | quality | 根目录/data/Dockerfile | P2 | 仓库工件残留与开发产物混入发布面：根目录 shell 事故产物、根级 0 字节 app.db；data/ 混入测试临时目录与 .bak；Dockerfile 将 fixture-site COPY 进生产镜像 | 目录浏览/打包分发/镜像构建时难以区分可删与不可删 | 根目录存在 `!u(G).includes(p)).join('`（0 字节）与目录 `-p`、根级 app.db（汇总员 dir /a 实测确认）；data/ 含 tmp-accounts/tmp-e2e-*/tmp-smoke 与 app.db.bak/-shm.bak/-wal.bak（实测确认）；根因是此前在根目录执行含未转义管道符/重定向的命令且无目录用途约定 | 清理根目录残骸与 data/tmp-*、*.bak；Dockerfile 移除 fixture-site 层（fixture 由 volume/测试目录提供）；后续 shell 命令对重定向/管道参数加引号 | 工程规范 | #34,#68 |
| F-52 | shortcoming/quality | tests/package.json | P2 | 测试体系未成网：四通道、pipeline、queue、integrity、reconcile、migrate 均无直接测试引用，预留的 __setStoreImpl 注入钩子全部无人使用；tests/ 既有资产未接入 npm scripts，无 test 入口 | 改动完整性校验/续跑对账/通道 plan 逻辑时无回归网；回归只能手工执行极易被跳过（本轮审计亦因此未运行 smoke/e2e） | PowerShell 扫描 tests/ 显示上述模块引用数为 0（对照组 config:7、log:18、recon:5）；integrity.mjs:35 与 reconcile.mjs:22 的 __setStoreImpl 全仓仅定义处与沙箱副本命中；package.json:10-16 scripts 仅 admin/fixture/crawl/selftest/start（汇总员读 package.json 确认），README 只提 selftest | 为 integrity.checkTarget/reconcile.planResume（用 __setStoreImpl 注入内存 store）与四通道 plan/finalize 补单测；package.json 增加 test 脚本串起 smoke 并在 README 标注前置条件；将审计夹具用例（test2/test3/test3b/test4）转正为回归用例 | 工程规范（测试目标横跨引擎/采集层） | #35,#69 |
| F-53 | security | configStore+db/store | P2 | 敏感凭据明文落盘：data/config.json 存 llmApiKey/feishuCookies 明文（审计实测 raw len=116/2443，当前工作区已含明文密钥），该目录被 compose 挂载到宿主机；accounts 表 cookies 列明文存储 | 任何能读盘/备份的进程或人员即得全部凭据 | persist()（configStore.mjs:71-74）把含敏感字段的原始缓存整体写盘，mask 仅作用于读回路径（:82-91）；store.createAccount（store.mjs:383-391）把 cookies 明文入库 | 对 config.json 中 llmApiKey/feishuCookies 与 accounts.cookies 做 AES-GCM 加密落盘（密钥走环境变量/OS 凭据库），或接入系统 keychain | 服务层+数据层 | #73 |
| F-54 | security | db.store+adminServer+manager | P2 | 会话 token 与下载直链 token 均明文存库（并镜像进产物目录 _task.json），库文件或备份泄漏即会话劫持+任意任务产物直链离线重放 | 拿到 data/app.db 读权限（同机其他进程/误提交备份） | sessions 表 token 主键原样可用（store.mjs:150，注释自述「哈希与否由调用方决定」而 adminServer.mjs:363 直接入库明文）；tasks.download_token 明文列（store.mjs:173、migrate.mjs:215）与 _task.json 镜像（manager.mjs:746）使三条直链轨全部可离线重放（adminServer.mjs:373 三轨命中设计） | sessions 改存 sha256(token)（登录签发只回明文一次）；download_token 收敛为仅 hash 列+_task.json 一条兼容轨并给直链加过期时间（与 F-57 一并在直链轨落地） | 数据层+服务层+引擎层 | #74 |
| F-55 | security | adminServer+admin.html | P2 | 管理后台全程明文 HTTP 传输 Bearer 会话与账号 Cookie，前端 token 存 localStorage（无 HttpOnly 形态），响应无任何安全头 | compose 部署下局域网抓包即可窃取 Authorization（admin.html:581/:626/:642 存取 localStorage.dc_token）与 GET /api/accounts 明文 Cookie | send()（adminServer.mjs:46-49）与静态页响应均未设 CSP/X-Content-Type-Options/X-Frame-Options；服务仅内置 http 模块无 TLS 终结 | 文档/compose 默认前置反代 TLS；补 CSP 等安全响应头；会话改 HttpOnly+SameSite Cookie（保留 Bearer 兼容期） | 服务层+前端 | #75 |
| F-56 | security | adminServer | P2 | 全路由未校验 Host/Origin 头，存在 DNS rebinding 面（当前危害受限于 Bearer 头门槛，属防御纵深缺口） | 攻击者页面将自有域名 A 记录绑定到受害者 127.0.0.1:8787，浏览器同源策略即视 admin 界面为该域名资产 | handle() 未比对 Host 与预期 adminPort/localhost 白名单（adminServer.mjs:339 用 req.headers.host 构造基准 URL），也未校验 Origin/Referer | createServer 入口统一校验 Host ∈ {127.0.0.1:port, localhost:port, 配置域名}，不在白名单即 403 | 服务层 | #76 |
| F-57 | security | adminServer | P2 | 下载直链 token 以 URL 查询参数传递且比较非常数时间、无 TTL：token 经浏览器历史/代理日志/Referer 泄漏后 128 位强度失去意义（永久重放） | 复制直链（admin.html:980/:935-940 拼 ?token=）产生的 URL 被转发或落入访问日志 | adminServer.mjs:390 的 === 比较理论上可被时序侧信道逐字节猜测；token 签发后长期有效（manager.mjs:174） | 比较改用 crypto.timingSafeEqual；直链 token 加签发时间戳与有效期（如 24h） | 服务层 | #77 |
| F-58 | security | adminServer | P2 | 下载路由在鉴权前先做任务目录定位与 _task.json 读取，未授权者可借 404/401 差异探测任务存在性（任务 id 熵仅约 24bit 可遍历） | 未登录请求 /api/tasks/<猜测id>/download：目录未命中 404（:384）、命中后 401（:393），二者可区分 | 下载直链路由刻意置于全局鉴权前（adminServer.mjs:371-407），但 findTaskDir/loadTaskMeta（:383-385）先于 token 校验执行；store.createTask 的 id=Date.now().toString(36)+randomBytes(3)（store.mjs:167） | 先校验 queryToken/Bearer 再做目录定位与 meta 读取；未授权一律统一 401 不区分任务是否存在 | 服务层 | #78 |
| F-59 | security | adminServer | P2 | 登录失败限流按 remoteAddress 计数且共享 IP 时可被恶意锁死：NAT/docker 网关后所有客户端同 IP，5 次失败即全网段 15 分钟 429，成功登录亦不清除计数，可反复触发形成拒绝服务 | 攻击者对 /api/login 连发 5 次错误密码（adminServer.mjs:357-362），该出口 IP 上真实管理员的正常登录也被拒（:135-142） | 限流键取 req.socket.remoteAddress（adminServer.mjs:341），无按凭据维度或全局上限的复合策略 | 改为「IP+密码错误次数」指数退避并设全局失败上限，登录成功即清除该 IP 计数 | 服务层 | #79 |
| F-60 | security | configStore+adminServer | P2 | 系统参数 outputDir 接受任意绝对路径且无存在性/归属校验，保存后 /api/output 即枚举该目录树、任务打包可读该目录内容（单管理员自伤面+误配风险） | 已登录管理员（或被劫持会话者）POST /api/config {outputDir:'C:/Users/...'}（configStore.mjs:41 仅非空校验），随后 GET /api/output 树状枚举任意目录（adminServer.mjs:638-643 tree(settings.outputDir)） | outputDir 字段在 SCHEMA 中为普通 string，无「必须位于项目根/白名单根之下」约束 | 限制 outputDir 解析后必须位于项目工作区根内（resolve 后 startsWith 校验），拒绝越界值并回 400 | 服务层 | #80 |
| F-61 | security | adminServer+db/store | P2 | 修改管理员密码后既有会话不吊销：被盗 token 在密码已更换后仍最长有效 24h | token 泄漏后管理员立即改密（POST /api/config adminPassword，adminServer.mjs:428-440 仅 setConfig+reload），攻击者旧 Bearer 依旧通过 authCtx（:144-150）直至自然过期 | setConfig 改密路径未触发会话清理；store 无 deleteAllSessions/revoke 类访问器（store.mjs:144-163 仅单删与过期清理） | adminPassword 变更成功后调用 store 全表清空 sessions（可选保留当前请求会话），作为 setConfig 改密的固定后置动作 | 服务层+数据层 | #81 |

---

## 2. 各域修复顺序建议

### 2.1 关键跨域依赖链（排期时先看这里）
1. **F-52（npm test + 补单测）尽早落地**——为全迭代提供回归网；审计夹具用例（test2/test3/test3b/test4）转正后，F-03/F-04/F-18/F-19/F-20/F-21 的修复即有现成断言。
2. **F-02（SSRF 闸门）必须先于采集层一切 fetch 触点改动**（F-07/F-24/F-35/F-37/F-39）合入，避免改动面绕过校验。
3. **F-05/F-14 依赖引擎层先提供 manager 契约**（create 句柄 / pause），服务层随后替换轮询与 DB 兜底。
4. **F-15（naming 移层）先于/伴随 F-45（回退驱动处置）**，消除双向依赖后再动 base.mjs。
5. **F-54（token 哈希 schema）先于 F-57（直链 TTL/常数时间比较）**，服务层直链改造一次落地。
6. **F-01 的启动检测与 F-48 的条件化打印同点位**，一并修改。
7. **F-27/F-28/F-31 的前端部分依赖服务层接口字段**（total / afterSeq / output 入口决策），前后端同步排期。
8. **F-29 与 F-03 共享 planResume/终态判定语义**，引擎层统一设计后分别实现。

### 2.2 服务层（adminServer+configStore）——18 项
顺序：**F-01（P0 止血）→ F-05（任务句柄正确性，等引擎层契约就绪即接）→ F-56/F-55/F-58/F-57/F-59/F-60/F-61（鉴权与入口面收敛，小改动先落）→ F-13（路由表重构）→ F-14（随重构删除 DB 兜底，与引擎层联动）→ F-27/F-28/F-31/F-44/F-46/F-48（体验/一致性，落新结构）→ F-53/F-54（与数据层联动的加密/哈希落点）**。
理由：P0 与正确性优先；鉴权面细节趁路由未重构先小步落；F-13 大重构放在止血之后、把剩余路由级小修留到表驱动结构上做，返工最少。

### 2.3 引擎层（taskEngine）——12 项
顺序：**F-42（contract 抽取，消除 dedupKey/词表同步负担）→ 生命周期语义组 F-03+F-14+F-29（统一设计取消/暂停/续跑与终态判定规格）→ F-04（refetch/租约防重）→ F-06（stats 热路径）→ F-18/F-19（口径与镜像）→ F-40（集合清理）→ F-22（超时 abort）→ F-08（cookie 注入 buildFetchCtx，联动采集层）→ F-15（naming 移层）→ F-30（参数链路）**。
理由：先消除「两份实现」这一正确性隐患，再做生命周期语义设计（三个条目同一决策面），然后按热路径→口径→资源→超时的顺序收尾。

### 2.4 采集层（channels+recon+llmAgent+webSearch）——17 项
顺序：**F-02（SSRF 收口闸门）→ F-16（recon 拆分，结构性）→ F-17（通道注册表，与拆分同窗）→ F-07（图片限流收口）→ F-12（switch_channel）→ 缺陷批 F-20/F-21/F-23/F-24/F-25/F-26/F-34/F-35/F-37/F-38/F-39/F-45（F-45 与引擎层 F-15 配套；F-24/F-35/F-37/F-38/F-39 落在 F-16 拆分后的新结构上）**。
理由：先立安全闸门，再做结构拆分让后续修改有正确落点，最后批量清缺陷。

### 2.5 数据层（db）——2 项 + 支撑 4 项
顺序：**F-54（token 哈希 schema 迁移，给服务层直链改造打底）→ F-41（appendEvents 性能）→ 配合项：F-61 的 deleteAllSessions 访问器、F-53 的 accounts.cookies 加密、F-04 的 claimTarget 租约校验、F-06 的 COUNT 访问器**（按调用方节奏插入）。

### 2.6 前端（admin.html）——5 项
顺序：**F-11/F-10（P1，改动极小先落）→ F-33/F-36/F-32（小修）→ F-27/F-28/F-31（等接口字段就绪）**；F-09/F-30/F-55 的前端侧随服务层节奏走。

### 2.7 工程规范与跨域——7 项
顺序：**F-49（engines 一行改动）→ F-52（npm test 接入，尽早）→ F-51（仓库清理）→ F-50（env/dockerignore）→ F-42（contract 模块，配合引擎层早期改动）→ F-43（死导出清理，各域顺手分派）→ F-47（注释修正，随各域改动进行，最后扫尾）**。

---

## 3. 验证口径

### 3.1 总口径
- 每个 F 条目交付时附：变更文件清单 + 验证证据（单测/夹具脚本/手工复现步骤与结果）。
- 凡原始发现带「运行时验证（node testX.mjs）实锤」的条目（**F-03、F-04、F-18、F-19、F-20、F-21**），其夹具用例必须转正为 tests/ 回归用例，随 `npm test` 执行；修复以「原复现脚本转正后由红转绿」为通过标准。
- 本轮汇总员**未运行** smoke/e2e/夹具脚本（审计标注其会写 data/tmp-*，汇总职责为只读合并）；各域验证在修复迭代中执行。
- 依赖面：修复迭代内锁定依赖变更后复跑 `npm audit`（本轮基线：`found 0 vulnerabilities`，汇总员实测）。

### 3.2 分域验收要点
| 域 | 验收口径 |
|---|---|
| 服务层 | 并发提交同名任务 ≥20 次全部返回正确 taskId 且无串号（F-05）；未改默认密码+外网绑定启动被拒/告警（F-01）；改密后旧 token 即刻 401（F-61）；直链比较走 timingSafeEqual 且过期 token 拒绝（F-57）；下载路由未授权统一 401（F-58）；Host 白名单外 403（F-56）；/api/tasks 带 status 过滤与 offset 越界时 total 正确、翻页有界（F-27）；日志流 >2000 条仍持续追加（F-28） |
| 引擎层 | cancel→排空前 resume：任务终态保持 canceled、不复活、目标不重复执行（F-03）；running 目标 refetch 返回明确错误而非 ok（F-04）；每目标终态不再触发全库扫描（F-06，配合 200 任务×N 目标基准对比）；canceled 兄弟目标不再诱发 forceAll（F-18）；_task.json 合成条目 seq 无碰撞（F-19）；binary/image 超时后无僵尸请求残留（F-22，可观测 socket/Abort 事件）；终态任务后 _syntheticTargets/_progressTouchAt 无残留（F-40） |
| 采集层 | 目标 URL 与 LLM 产出 URL 命中 127.0.0.1/10.x/172.16-31.x/192.168.x/169.254.x 一律拒绝且重定向后复检（F-02）；classDepthMap 夹具（test4 A）章节树不错位（F-20）；多 article 页面全文转换（F-21）；repo/kb 二次 plan 后无陈旧 .md（F-23）；无 Chromium 时 fetchHtmlRendered 返回 null 并回落静态（F-24）；图片请求经限流器且有超时（F-07）；api 通道 noImages 生效（F-34）；改 UA 后探测链路立即用新值（F-35） |
| 数据层 | 1000 条事件批量 append 的语句数/耗时对比基准（F-41）；旧库迁移后旧明文 token 经兼容轨可用、新签发为哈希（F-54） |
| 前端 | nprog 图标正常渲染（F-11）；API Key 留空保存不丢已存值（F-10）；合成条目无重抓按钮（F-33）；撞键提交有明确 toast（F-36）；飞书徽章按真实状态回填（F-32） |
| 工程规范 | Node 22.5 与 24 下 `npm i && npm run admin` 启动成功（F-49）；`npm test` 串起 smoke 并通过（F-52）；docker build 上下文不含 tests/docs/backup/data（F-50）；根目录无残骸文件（F-51） |
| 全局回归 | 每个域修复合并前：`npm run selftest` + `npm test`（F-52 落地后）；四通道各跑一个样例任务手工冒烟；admin 起服走一遍任务提交→观测→产物下载全链路 |

---

## 4. 附录

### 附录 A：合并对照（原始条目 → F 编号）
F-01←#70,#71；F-02←#72；F-03←#1；F-04←#2；F-05←#3,#53；F-06←#58；F-07←#9,#59；F-08←#37；F-09←#21,#36；F-10←#38；F-11←#17；F-12←#10,#56；F-13←#29,#51；F-14←#15,#41,#52；F-15←#54；F-16←#55；F-17←#57；F-18←#4；F-19←#5；F-20←#6；F-21←#7；F-22←#8；F-23←#11；F-24←#12；F-25←#13；F-26←#14；F-27←#16,#19,#40；F-28←#39；F-29←#42；F-30←#43,#44；F-31←#45；F-32←#46；F-33←#20,#47；F-34←#48；F-35←#31,#49；F-36←#50；F-37←#18,#63；F-38←#61；F-39←#62；F-40←#64；F-41←#60；F-42←#25,#26,#65；F-43←#22；F-44←#23,#67；F-45←#24,#66；F-46←#27；F-47←#28；F-48←#30；F-49←#32；F-50←#33；F-51←#34,#68；F-52←#35,#69；F-53←#73；F-54←#74；F-55←#75；F-56←#76；F-57←#77；F-58←#78；F-59←#79；F-60←#80；F-61←#81。
（81 条原始发现全部入表：17 个合并条目吸收 37 条来源，44 条单一来源直转，无丢弃。）

### 附录 B：合并条目的级别冲突处理
合并规则为「取来源并集最高档，只升不降」，以下条目存在来源级别差：
| F 编号 | 来源级别 | 采信 |
|---|---|---|
| F-01 | #70=P2，#71=P0 | P0（#71 给出完整攻击链：默认密码+0.0.0.0 发布+明文凭据读取） |
| F-07 | #9=P2，#59=P1 | P1（#59 指出违反 §13.1 自家红线，封禁风险） |
| F-09 | #21=P2，#36=P1 | P1（#36 补全 manager 消费点缺失证据） |
| F-12 | #10=P2，#56=P1 | P1（#56 补充 MAX_HEAL_ROUNDS 耗尽后果） |
| F-13 | #29=P2，#51=P1 | P1（架构类目判定） |
| F-14 | #15/#41=P2，#52=P1 | P1（调度语义双实现漂移，架构类目判定） |
| F-05 | #3=P1，#53=P1 | P1（无冲突） |

### 附录 C：误报复核说明
本轮 81 条原始发现**无一条被判定为误报**，不存在「复核后确认非问题」条目。汇总职责为合并/定级/分域，未逐条重跑审计者的运行时验证；各条目保留原始 file:line 证据，修复前若域负责人复核发现根因不成立，回填本附录并同步修订总表。

一处微小出入说明：#51/#29 称 adminServer.mjs「单文件 925 行」，汇总员实测 `find /c /v ""` 为 924 行，差异 1 行不影响结论，按实测口径修正记录。

### 附录 D：依赖风险扫描
- 原始发现 security 类目共 12 条（#70–#81），逐条核对**不含任何 npm audit 依赖项**。
- 汇总员本轮实际执行 `npm audit`：**found 0 vulnerabilities**（package-lock.json 存在，node_modules 已安装）。
- 结论：当前无依赖漏洞条目需要编号；后续若依赖变更导致复扫出漏洞，追加编号 F-62+，按其可利用性定级（默认 P1 起）并入服务层/数据域排期。

---

## 5. 迭代日志：2026-10-31 五域审计轮（问题 → 修复 → 验证）

> 本节为 2026-10-31 轮的追加日志，不改变上文 F-01…F-61 计划条目的任何状态。输入为五域并行只读审计（crawler / engine / server / publisher / periph）产出；修复 13 项全部经「问题 → 修复 → 验证」闭环，逐条明细与验证输出见 [CHANGELOG-v0.1.0.md](CHANGELOG-v0.1.0.md) §6（本节为摘要，验证列只记关键命令）。

### 5.1 crawler 域

| # | 问题 | 修复 | 验证 |
|---|---|---|---|
| C1 | 浏览器 XHR 探测路径（detectApiViaBrowser）无 SSRF 闸——S-10 只封了 fetchHtmlRendered 一条浏览器路径，公网页面 302/子资源可驱动 Chromium 探内网 | recon.mjs:195-247 补双闸：入口 `await assertPublicUrl`（违规抛 UrlPolicyError）+ `page.route('**/*')` 逐请求复检违规 abort；finally 卸载 | `FETCH_ALLOW_LOOPBACK=0` + 本地服务器：内网目标服务器 0 请求、被拦端点 abort 恰 1 次；真实 Chromium 合法 SPA 页 fetch 仍收集成功（零误伤） |
| C2 | 渲染路径 HTTP 状态硬编码 200——渲染目标的 403/404 计数与 403→开浏览器自愈信号整体失真 | httpInfra.mjs fetchHtmlRendered 接住 page.goto 最终响应（末跳），status 改 `resp.status()`；resp null/抛错回落 0（不误杀正常渲染） | 真实 Chromium + 本地服务器：/ok→200、/forbidden→403、/notfound→404；下游 pipeline.mjs:158 HttpError 与 siteCrawl http403/http404 计数恢复 |
| C3 | `rules.content` 非法 CSS 选择器掀翻转换（LLM 生成规则无兜底） | converter.mjs:47-58 `$(contentSel)` 包 try/catch，log.dim 留痕后回落 `pickContent($)` 启发式（与 tocExtractor 的 tocContainer 容错同构） | `convertPage({rules:{content:'###bad['}})` 不再抛错、正常产出；无匹配分支与正常路径产物不变 |
| C4 | acquireBrowser 并发挤过容量检查窗口（检查与登记间有 await）：poolSize=1 下 4 并发实测 launch 4 个；launch 失败名额释放无人知晓致饿死 | httpInfra.mjs:435-520 同步预占名额（`launchingBrowsers` 计数，预占与检查间无 await）；失败路径补 `wakeAcquireWaiters()` 唤醒排队者 | 桩替换 playwright-core + launch 延迟 150ms：poolSize=1 下 4 并发 launch 恰 1 个；poolSize=2 下 1 复用+1 新建；launch 全失败 4 个获取全部拿到 null 无挂起 |
| C5 | llmAgent 两处 `r.json()` 裸读：超大 JSON 全量 parse 打满内存（150MB 响应 RSS +620MB） | llmAgent.mjs:53-57,93-94,142 统一收口 `readJsonCapped`（readCapped 流式、上限 8MB，超限 log.dim 返回 error，绝不全量 parse） | 11.2MB JSON 返回 error 且 RSS 增量仅 46.0MB；小 JSON 正常；非法 JSON 优雅降级 |

新增模块（并行新增域，非审计修复）：`robotsTxt.mjs`（RFC 9309 解析/评估）+ `robotsGate.mjs`（接线层）+ `sitemap.mjs`（parseSitemapXml）+ `pagination.mjs`（分页模板），三功能接入站点抓取链路（robots 遵循 / sitemap 导入 / 分页展开），契约与接线点见 [arch-spec-v0.1.0.md](arch-spec-v0.1.0.md) §4.5.6。验证：`node tests/unit-robots.mjs` 29 通过、`node tests/unit-sitemap.mjs` 20 通过、`node tests/unit-pagination.mjs` 28 通过（2026-10-31 实测复跑，exit 0）。

### 5.2 engine 域

| # | 问题 | 修复 | 验证 |
|---|---|---|---|
| E1 | `#settle` 引用未定义变量 `targets`：带合成条目（撞键/非法目标）的任务 submit 等待者永久挂起、resume 抛 ReferenceError（端到端复现：`submit TIMEOUT after 6001ms`、`resume THREW`） | manager.mjs:990-1004 合并行改 `[...(result.targets \|\| []), ...synthetic]`；`#buildSubmitResult` 调用收进同一 try，catch 内降级 resolve 等待者（含合成条目）+ log.warn「settle 降级」——「等待者必被 resolve」由结构保证 | 临时库复现脚本（环回死口+非法目标，零外网）：修复前 TIMEOUT/THREW → 修复后 `submit resolved after 45ms`、`resume resolved after 25ms`、`_waiters.size=0`；`node --check` 过；`node tests/smoke.mjs` 全过 |
| E2 | `#closeEventBuffer` 停机兜底 resolve 不合并 `_syntheticTargets`：停机时全合成任务等待者拿到 targets:[]，与 #settle 口径不一致 | manager.mjs:843-852 按 #settle 同款结构合并合成条目；不删 `_syntheticTargets`（契约不变），沿用静默风格 | 读码 + `node --check`（停机路径未做运行时断言，如实记录） |

### 5.3 publisher 域

| # | 问题 | 修复 | 验证 |
|---|---|---|---|
| P1 | localizeImages 防逃逸检查 win32 可被跨盘绝对路径/UNC 绕过（任意文件读上传图床、UNC 触发 SMB 凭据外泄） | publish.mjs:114-116 越界判定改 `rel.startsWith('..') \|\| isAbsolute(rel)` | 真实 publishTask + mock：三类越界形态全部拦截计入 imageReport.failed，仅产物内图片上传、章节照常发布 |
| P2 | 链接/图片 URL 无 scheme 白名单：`javascript:`/`vbscript:`/`data:` 直通 WP（管理员=unfiltered_html，存储型 XSS） | markdownToWp.mjs:25-33 新增 `safeUrl`（http/https/mailto/tel 白名单 + 图片放行 `data:image/*` + WHATWG 控制符剔除防变体），三处内插点全套用，白名单外一律 `#` | 23 项断言全过；既有 `node tests/unit-publisher.mjs` 78/78 回归通过（2026-10-31 实测复跑） |
| P3 | 响应头已送达、体中途 RST 时 Promise 永不结算——发布挂死 | wpClient.mjs:36-61 与 minioStore.mjs:111-136 同构：settled 守卫 + `retryOrFail`，res 补挂 'aborted'/'error'，防重复重试 | 断链场景（写 6 字节后 destroy）：`me()` 2540ms 结算、`ping()` 3634ms 结算、无重复重试；对照场景与正常响应回归不变 |
| P4 | 图片路径 decodeURIComponent 在 try/catch 外：一个非法百分号编码击穿整章发布 | publish.mjs:106-112 移入 per-image try/catch，URIError 记入报告并保留原引用 | 含 `assets/50%off.png` 的章节照常发布；合法 `a%20b.svg` 仍正确解码 |
| P5 | autoPublish 部分失败仍记指纹：下次收敛被幂等吞掉，失败单元永不重试 | autoPublish.mjs:88-91 按结果分支：失败写 `{at, ok:false, failures}` 不带 fingerprint + log.err | 拒连→恢复→收敛三步实测：run1 无指纹、run2 自动重试且台账不重复建文、run3 成功落指纹后跳过 |
| P6 | 并发发布无互斥：同任务并发双倍 WP 写 + 台账竞态 | publish.mjs:175-208 进程内任务级互斥 `publishLocks`（薄锁壳，签名/返回契约不变，两条入口共用） | 并发两次 createPost 2 次（修复前 4 次）、台账无孤儿、不同任务互不阻塞 |

### 5.4 server / periph 域与依赖

- **server 域**：审计 7 项发现全部 low（hostAllowed 含冒号 Host 放行、下载三轨语义/死代码 ×2、账号接口明文回读 cookies、维护互斥 TOCTOU、resetConfig 先改缓存后落盘、监听失败无 error handler、`//api/tasks` 注释失实），**本轮未修复，留档**（见 [security-review-v0.1.0.md](security-review-v0.1.0.md) §8.2）；域内既有加固（鉴权分层/首登门/Host 白名单/登录退避/5xx 静态文案等）经黑盒约 56 项断言复核无回归。
- **periph 域**：四通道白名单防线、configStore 原子写、admin.html 回显转义、secrets 扫描不回传原文等既有实现复核成立；发现 6 项中 2 项配置层缺陷（--output 死旗标、resetConfig 先缓存后落盘）与 server 域重合项**本轮未修复留档**，openai_key 正则误报为形态缺陷亦留档。
- **依赖修复（附录 D 流程首次触发：追加 F-62）**：
  - **F-62**（依赖，P1）：`npm audit` 报 1 条 high——间接依赖 undici 7.30.0（cheerio@1.2.0 的 7.x 范围内）。修复：`node npm-cli.js audit fix` → undici **7.30.1**（package-lock.json:795 锁定），package.json 未动、零新增依赖、无跨大版本。
  - 验证：复跑 `npm audit --omit=dev` → `found 0 vulnerabilities`；`node run.mjs --selftest` 通过（cheerio/turndown/tar/openai/playwright-core 全部可加载）。

### 5.5 门禁（12 项全过）

语法检查全量 / selftest / unit-httpinfra / unit-publisher（78 通过）/ unit-robots（29 通过）/ unit-sitemap（20 通过）/ unit-pagination（28 通过）/ a4-secrets-cleanup / a5-rearchive / smoke / e2e-gate / npm-audit——全部通过（审计轮交付门，汇总表见 [CHANGELOG-v0.1.0.md](CHANGELOG-v0.1.0.md) §0）。其中 unit-robots / unit-sitemap / unit-pagination / unit-publisher 四项在本节日志写入时于本仓库实测复跑确认（exit 0）；其余为审计轮交付时实测，本轮日志收口未重复执行，如实声明。
