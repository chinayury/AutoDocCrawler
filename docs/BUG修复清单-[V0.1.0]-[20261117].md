# BUG修复清单-[V0.1.0]-[20261117]

> 记录本轮（2026-11-17）全量排查中发现并修复的问题。格式：现象 → 触发条件 → 根因 → 修复方案 → 验证。
> 编号接续既有清单（前序 20261107 版清单已随 v0.1.0 基线重置清理，原文在重置前备份包内）。另含 2 项测试代码自身缺陷的过程记录。

## R3-BUG-01 robots.txt crawl-delay「解析后从未消费」（功能悬空）

- **现象**：robots.txt 声明 `Crawl-delay: 10` 的站点，解析层记录了数值但抓取节奏完全不受影响。
- **触发条件**：任意 robotsMode 下命中带 crawl-delay 的站点。
- **根因**：`robotsTxt.mjs` 解析层有 crawlDelay 字段，但 `evaluate()` 不返回、`robotsGate`/限流器无任何消费点——上轮 R2 调研即发现的悬空接线，一直未闭环。
- **修复方案**（R3-3）：evaluate() 返回命中组 crawlDelay（含 '*' 回退组）；robotsGate 在 enforce 模式下把它设为该 host 桶的最小放行间隔（`HostRateLimiter.applyCrawlDelay`，≤1h、多次声明取更严者）；log 模式保持仅记录（默认零回归）。
- **验证**：`tests/unit-r3-borrow.mjs` ⑤ 节律钟 6 断言；unit-robots 33 断言无回归。

## R3-BUG-02 sitemap 导入丢弃 lastmod（增量抓取断点）

- **现象**：`revalidate=true` 重抓同一站点时，sitemap 导入的 URL 全部按 exists 跳过，源端已更新的页面无法被识别（仅 etag/lastModified 齐全的站可被条件 GET 识别）。
- **触发条件**：站点侧车账本无 etag/lastModified（服务器不回条件头）+ sitemap 带 lastmod。
- **根因**：`importFromSitemap` 只取 `parsed.urls.map(u => u.loc)`，`<lastmod>` 在解析层有、导入层丢弃——上轮 R2-6（crawl4ai AsyncUrlSeeder）设计级采纳后一直未接线。
- **修复方案**（R3-4）：导入层逐 URL 透传 lastmod → chapter/unit.lastmod；prepare 在「revalidate + exists + 无条件头」时按 `sitemapLastmodChanged()` 判定：≤ 抓取时间跳过（not_newer_lastmod），> 则重抓；有条件头时 304 优先（源端权威）；不可判定回落既有行为。
- **验证**：`tests/unit-r3-borrow.mjs` ①②③ 29 断言（含 304 优先、无侧车/非法日期回落）。

## R3-BUG-03 429 与普通失败共用重试预算且无视 Retry-After（源端限流不礼貌）

- **现象**：目标站返回 429 + Retry-After 时，抓取器按通用指数退避重试且消耗单元重试额度；连发 429 会把正常失败的重试机会吃光。
- **触发条件**：任意目标站限流（429）。
- **根因**：`pipeline.attempt()` 单一预算、不读 Retry-After；`HttpError` 不携带该头。
- **修复方案**（R3-2）：attempt 拆双预算（max429=3 独立、不占普通额度）；Retry-After 优先（夹取 200ms..60s）；HttpError 增加可选 retryAfterMs（仅 429 时填充）；每 host 令牌桶新增暂停钟（note429/noteOk）+ crawl-delay 节律钟；普通失败退避口径逐字节不变。
- **验证**：`tests/unit-r3-borrow.mjs` ④ 8 断言 + ⑤ 暂停钟 8 断言；unit-httpinfra 28、unit-queue-a 4 无回归。

## R3-BUG-04 管理台外壳残留两代视觉的矛盾注释

- **现象**：admin.html 外壳同时存在「左侧固定侧边栏」与「顶部导航条（墨松·宣纸）」两条注释，与实际渲染（靛蓝 SaaS 侧边栏）三方不一致，误导后续维护。
- **触发条件**：阅读源码。
- **根因**：历代视觉重构只改实现未清注释。
- **修复方案**：V3 重构中合并为单条与实现一致的注释（顶栏导航 · 青屿·苇白 V3）。
- **验证**：重构脚本断言（替换次数校验）+ 浏览器实测。

## R3-BUG-05 服务端 5 处提示引用已废弃的页名

- **现象**：WordPress 未配置时，发布助手分类/标签下拉的失败提示、启动密码告警、生图模型缺失报错仍写着「参数中枢 · WordPress 发布目标」等旧页名（该页名在当前 UI 中不存在）。
- **触发条件**：读服务端报错/告警的任何场景。
- **根因**：视觉重构改了 UI 页名，服务端文案未同步（文档-代码-文案三方漂移）。
- **修复方案**：wp.routes ×2 / adminServer ×3 / imageGen ×1 / 测试替身 ×1 全部更新为新页名（仅字面量，逻辑不动）。
- **验证**：批量替换脚本逐处计数断言；unit-wp-assistant 111、unit-publisher 100 全过。

## 过程记录（测试代码自身缺陷，非生产 BUG）

1. **`tests/unit-r3-borrow.mjs` prepare 用例 chapterIdx 硬编码为 1**：B–E 页面目标文件名与实际写入文件错位，exists 全部落空导致 6 断言失败。修正为逐页独立 chapterIdx 后 67/67 通过。
2. **pathAllowed 两处用例语义写错**：exclude 用例的 URL 本就不命中 exclude 前缀、截断用例的 URL 与名单无交集——属测试用例错误而非实现缺陷，按正确语义重写后通过。
3. **attempt 单测挂起（TLA unsettled）**：attempt 的退避定时器带 `unref()`（生产进程防拖住退出），纯测试进程事件循环为空即提前收殓。测试段临时以 ref'd 空定时器托住循环（段末清理）——实现行为正确，测试环境适配。

## 基线对齐（非缺陷，记录防误读）

- `tests/unit-cfg-layout.mjs` 三处显式冻结基线（.cfg-grid gap 16px / 全局 .row gap 15px / #cfgGrid .row 单列）与 V3 视觉（14px/14px/两列）不符导致门禁失败——按「显式冻结基线随有意视觉变更更新」的既有惯例对齐（该测试头注自证其非「保留旧值」性质），断言结构零删减。

---

# 2026-11-18 轮 · 全量排查修复（R4 系列：40 项发现 → 25 张任务卡）

> 编号接续上节（R3-BUG-01..05 为 2026-11-17 视觉轮），本轮起用 **R4-BUG-NN**，按任务卡（T01-T25）顺序排列；
> 括号内为排查报告等级与归属卡号。行号为**发现时**位置（修复后行号可能漂移）。
> 40 项处置总口径：**37 项代码修复 + 1 项复核确认既有实现已具备（R4-BUG-26）+ 1 项基础防护落地、
> 深度建议备案（R4-BUG-39）+ 1 项遗留缓解备案（R4-BUG-40）**。
> 验证基线（本轮收尾实跑，13 项门禁套件全部通过）：`npm run test` 冒烟 5 场景全过 / `npm run test:unit`
> 7 套件链 exit 0 / `test:publisher` 156 通过 0 失败 / `test:wp-assistant` 82 通过 0 失败 /
> `test:r2-borrow` 36 通过 0 失败 / `node run.mjs --selftest` exit 0；另直跑
> unit-llm-config 10、unit-manager-a 9、unit-naming 21、unit-reconcile 4、unit-migrate-secret 5、
> unit-converter 28、unit-crawler-a 14、unit-kbdownload 11、unit-apiclient-a 4、unit-imagegen 106、
> unit-robots 37、unit-sitecrawl-a 17、unit-schedule 132、unit-integration-b 13、
> unit-integrity-fidelity 8、unit-feishu-login-state 18、unit-store-a 7、unit-queue-a 11，全部 0 失败。

## R4-BUG-01 [bug/medium·T01①] CLI `--output` 完全失效

- **现象**：执行 `node run.mjs <url|关键词> --output <dir>`，指定目录被静默忽略，产物永远落在 config.json/默认目录。
- **触发条件**：任何带 `--output` 的 CLI 调用（orchestrator.mjs `resolve(outputDir)` 为 CWD 相对）。
- **根因**：`src/config/config.mjs` 的 buildSettings 中 outputDir 的 env 回退分支不可达——`c.outputDir` 经 DEFAULTS 归一后恒非空，env 判空逻辑成为死分支。
- **修复方案**：改为「显式设置的 env 优先于 config 默认值」（`OUTPUT_DIR !== undefined` 优先分支）。
- **验证**：`tests/unit-llm-config.mjs` 补 T01-a/b/c 三断言，10/10 通过（本会话直跑实跑）。

## R4-BUG-02 [bug/medium·T01②] CLI `--no-llm` 在已配 LLM 时静默失效

- **现象**：管理台保存过 LLM 配置（正常部署形态）后，带 `--no-llm` 跑任务仍走 LLM 分支，产生真实网络请求与 token 消耗。
- **触发条件**：`data/config.json` 已配置 llmApiKey/llmBaseUrl + CLI 带 `--no-llm`。
- **根因**：env 清空逻辑被 configStore 缓存值覆盖，决策树拿不到「用户显式关闭」信号。
- **修复方案**：llmApiKey/llmBaseUrl 改「显式空串 env 优先」（`=== ''` 判定）——有意偏离评审建议的 `!== undefined` 口径，理由（已注释备案）：防 .env 注入的 key 恒压过 config.json。
- **验证**：unit-llm-config T01 断言 10/10（含空串优先场景，本会话实跑）。

## R4-BUG-03 [bug/medium·T02①] 周期归档扫描部分写窗口留永久 pending 僵尸行

- **现象**：周期归档对该 URL 静默停摆，pending 行占住 `uq_targets_inflight` 去重键。
- **触发条件**：`updateTarget(pending)` 成功后 `updateTask` 因瞬时 DB 错误抛错——该行 status='pending' 且父任务终态，claimTarget 不领取、下轮 sweep（只查 done）也看不见。
- **根因**：`src/engine/manager.mjs` sweepRearchiveTargets 的写库序列无回滚，只记 dim 日志。
- **修复方案**：origNext/origAttempt 提到 try 外，catch 分支补与 A-06② 同款回滚（写回 `{status:'done', nextRunAt:origNext, attempt:origAttempt}`），消除僵尸行锁死。
- **验证**：unit-manager-a 补 T02-a/b 两断言，9/9 通过（本会话实跑）。

## R4-BUG-04 [bug/low·T02②] `create()` 留 0 目标 queued 孤儿任务

- **现象**：tasks 表残留 status='queued'、无目标行的任务，本进程内无收敛路径，重启才被 reconcile 翻成 interrupted。
- **触发条件**：settings.outputDir 指向不可创建路径（权限拒绝/同名文件占位）或 DB 瞬时错误。
- **根因**：`manager.mjs` create() 任务行落库后、目标行写入前的 mkdir/updateTask 窗口失败直接抛出。
- **修复方案**：建行后步骤包 try/catch——失败置 failed + `#finishTaskIfTerminal` 兜底再抛（其后步骤均自吞错，无新增抛出点）；未选 store 层事务化（改动面大，deferred 备案）。
- **验证**：unit-manager-a T02-b 断言覆盖（9/9，本会话实跑）。

## R4-BUG-05 [security/low·T08] 凭据静态加密默认关闭无告警 + sessions.token 明文入库

- **现象**：获得 data/ 目录读取能力即直接取得飞书 cookie、WP 应用密码、MinIO SecretKey、LLM Key 与全部有效会话 token；store 侧连告警都没有（configStore 侧有 warnPlaintextSecrets）。
- **触发条件**：默认部署（DC_CREDENTIAL_KEY/CONFIG_CRYPTO_KEY 均未设）+ 任何 data/ 泄漏渠道（备份外发、误提交、volume 暴露、.bak 残留）。
- **根因**：`src/db/store.mjs` encryptSecret 无密钥时原样返回且零告警；`src/server/auth.mjs` sessions.token 恒明文入库（注释自认受冻结测试阻塞）。
- **修复方案**：① sessions.token 改 sha256 摘要入库（主键=摘要，createSession/getSession/deleteSession 透明收口；migrate v4→v5 一次性吊销存量明文会话换形态一致——代价=管理员重登一次，注释已述）；② store 侧补与 configStore 文案统一的一次性明文告警（「data/ 属凭据级资产」口径，configStore 侧文案同步对齐）。
- **验证**：unit-migrate-secret 5/5（v4 会话库吊销迁移幂等 + 无 key 告警恰好一次，本会话实跑）；`tests/e2e/auth-session/run.mjs` 断言语义迁移为摘要形态后 16/16（轮次数据）。

## R4-BUG-06 [enhancement/low·T09①] 僵尸租约回收按任务逐个全量拉行，启动开销线性放大

- **现象**：长期运行的库（数千 interrupted 任务）每次 admin 启动执行数千次全行查询。
- **触发条件**：启动对账（reconcileOnStartup）。
- **根因**：`src/engine/reconcile.mjs` 按「逐任务 listTargets 全量拉行后内存过滤」实现。
- **修复方案**：store 层新增 `listLeasedTargets`（单条 SQL 按租约字段非空过滤 + JOIN 任务状态，等价旧口径）；旧路径保留为访问器缺席回落。
- **验证**：unit-reconcile 4/4（等价口径 + 对账回收，本会话实跑）。

## R4-BUG-07 [enhancement/low·T09②] manifest.failedUrls 无上限，大规模失败撑爆 _manifest.json

- **现象**：整站 4xx/5xx/超时时清单体积与失败数线性膨胀（每条含 URL+ISO 时间串），内存磁盘双占。
- **触发条件**：目标站点大批量失败（如上万页 404）。
- **根因**：`src/core/manifest.mjs` finalize 落盘无条数上限。
- **修复方案**：`FAILED_URLS_MAX=500` 保留前 500 条 + truncatedFailures 计数；同步调整补抓语义防静默漏 URL——integrity checkTarget [1a]/[1b] 期望公式改用「清单+截断计数」补偿，buildRepairPlan 截断态退化 forceAll。
- **验证**：unit-reconcile 4/4（万级失败截断/forceAll 退化断言，本会话实跑）。

## R4-BUG-08 [enhancement/low·T09③] 目录/文件各段单独截断，加总可超 Windows MAX_PATH(260)

- **现象**：站名/栏目/章节均为长中文且嵌套深时章节落盘报 ENAMETOOLONG/ENOENT，计入 failures，表现为长名站点大面积失败且难定位。
- **触发条件**：Windows 未开启长路径支持 + 各段吃满 80/60/40 预算且任务嵌套深。
- **根因**：`src/core/naming.mjs` 只按单段截断，无 join 后总长预算。
- **修复方案**：新增 `fitPathBudget` 纯函数（base+三段 join 测总长超 240 依次压 章节→栏目→站名，保序号前缀/扩展名/码点截断；下游未定段 FIT_LEVEL_RESERVE=40 预留），接线 pipeline `ctx.sd`/`sdirOf` 与 base.sdOfRunOpts（同公式同输入恒同输出，kb/repo 不漂移）。
- **验证**：unit-naming 21/21（长中文三段 ≤260/预算内零改动/预留不压正常站名，本会话实跑）。
- **未竟事项**：siteCrawl 章节级 dest 组装（prepare/store/raw 三处）未接线消费——属站点通道轨文件，能力已备，极端组合（长产物根+满额站名+满额栏目+满额章节名）总长仍可能落在预留口径 240~260 区间（见文末备案）。

## R4-BUG-09 [security/high·T12①] 重定向跨域剥离凭据后从 baseHeaders 恢复发给新域

- **现象**：携带登录 Cookie 抓取目标 A，A 302 到跨域 B（此刻头被剥离），B 内部再 302/303 时第三跳请求头从 baseHeaders 整体恢复——A 的会话 Cookie/Authorization 泄漏给重定向落点 B 域。
- **触发条件**：带凭据抓取 + 目标站（或其 SSO/CDN/短链）发生跨域跳转链。
- **根因**：`src/crawler/httpInfra.mjs` timedFetch 重定向循环只在「本次跳转跨 origin」时剥离，下一跳又从 baseHeaders 恢复完整头。
- **修复方案**：一次性闸——跨 origin 剥离发生后任何后续跳转不再恢复 Cookie/Authorization；完整头仅在「从未跨域剥离且目标 origin===最初 origin」时保留。本机夹具 127.0.0.1→localhost→相对跳转实测第三跳零凭据。
- **验证**：unit-httpinfra 31/31（本会话随 test:unit 链实跑）。

## R4-BUG-10 [bug/medium·T12③] BP-02 的 Link 响应头 markdown 变体发现永不生效

- **现象**：仅靠 HTTP Link 头声明 markdown 变体的站点，recon 报告 markdownAlternates 恒为空数组，直取优化静默失效、退回 HTML 转换路径。
- **触发条件**：站点不在 HTML 放 `<link rel=alternate>`、只在响应头发 Link。
- **根因**：fetchHtml 返回值无 headers 字段，recon 的 pageHeaders 恒为 null。
- **修复方案**：fetchHtml 返回值透出 headers（大小写不敏感 get 代理）；recon parseMarkdownAlternate 对 Link 头直取。
- **验证**：unit-crawler-a 14/14（本会话实跑）；recon 侧消费代码复核成立（`src/crawler/recon.mjs:340-368`）。

## R4-BUG-11 [bug/low·T13④] 引擎路径图片下载 content-type 守卫恒不触发

- **现象**：引擎路径图片 URL 返回 200 + application/json 或 text/plain（API 错误体、防盗链提示文本）时被原样写盘为 .png/.jpg，产物含损坏图片文件。
- **触发条件**：ctx.http.image 注入路径下载非图片响应。
- **根因**：fetchWithDeadline 返回值不含 headers/contentType（且该函数位于 pipeline.mjs，不在本卡文件清单，按红线 5 不跨清单改文件）。
- **修复方案**：补偿方案——assets.downloadImage 侧 magic-bytes 嗅探（PNG/JPEG/GIF/WebP/SVG 签名），对注入路径与内建路径统一按响应体字节判定；HTML 文档（错误页/登录页）无论头部声明一律拒绝存为图片。
- **验证**：unit-crawler-a 14/14（含 T13④ 第二段断言，本会话实跑）；`src/crawler/assets.mjs:71-79`（签名表导出供单测）、`:188`（嗅探兜底）复核命中。

## R4-BUG-12 [enhancement/low·T13⑤] data: URI 内联图片不做本地化，base64 直接留在产物

- **现象**：富文本文档站（Confluence/飞书导出、内嵌小图的静态站）正文含 base64 图时，章节 .md 文件被撑大数 MB，WordPress 发布与 MinIO 归档同步放大。
- **触发条件**：正文含 `data:image/*` 内联图（发现位置 `src/crawler/converter.mjs:317` 一带，data: URI 原样直通产物）。
- **根因**：转换/资产链对 data: URI 无本地化分支。
- **修复方案**：`src/crawler/assets.mjs` downloadImage 增加 data: 分支（T13⑤）——校验 `data:image/*` 前缀 + 2MB 解码上限，base64 解码按内容 hash 命名落 assets，返回相对路径改写；解码内容未命中图片 magic-bytes 跳过本地化；converter 对 `data:image/` 前缀内联图直通该分支。
- **验证**：unit-crawler-a 14/14（本会话实跑）；`src/crawler/assets.mjs:16/:88/:127`（T13⑤ 注释与分支）、`src/crawler/converter.mjs:641`（内联图直通）复核命中。

## R4-BUG-13 [bug/medium·T14①] 「栏目首页」章节注入后立刻被过滤移除（死功能）

- **现象**：每个含 url 的栏目，其落地页内容（栏目导语/概览）永不被抓取，产物相对注释声明的设计静默缺章。
- **触发条件**：所有 siteCrawl 计划（先注入「栏目首页」章、后同一循环内 seenUrls 过滤无条件移除）。
- **根因**：`src/channels/siteCrawl.mjs` 注入与过滤顺序颠倒——注入项没有豁免，与 L369-370 注释意图相反。
- **修复方案**：改为先对原始 chapters 去重过滤、再前置注入栏目首页章（注入项不再被过滤波及）。**有意行为变更**：fixture-site 三栏目由此各多一章栏目首页章（integrity expectedFiles 同增自洽，smoke 无精确章节计数断言，静态核对+实跑均无回归）。
- **验证**：unit-sitecrawl-a 17/17（本会话实跑）；smoke 5 场景全过（本会话实跑）。

## R4-BUG-14 [enhancement/low·T14③] revalidate 路径每个 exists 命中都全量重读元账本（O(n²) I/O）

- **现象**：千章目标的增量重跑在 plan→prepare 阶段明显变慢（上千次全量文件读+解析）。
- **触发条件**：revalidate=true 且大量章节已存在（增量重跑常态）。
- **根因**：`src/channels/siteCrawl.mjs` 无 run 级缓存，逐单元重读 .downloaded-meta.jsonl。
- **修复方案**：仿 ledgerOf 引入 `metaLedgerOf(ctx)`——同一 ctx（run）只读一次盘缓存于 `ctx.__metaLedger`，record 写入侧车时同步回写缓存保持一致。
- **验证**：unit-sitecrawl-a 17/17（本会话实跑）；`src/channels/siteCrawl.mjs:529-531` 复核命中。

## R4-BUG-15 [bug/low·T15①] OpenAPI path 级非方法键生成伪章节

- **现象**：凡 path 级带 parameters/summary/servers 的 OpenAPI 文档都生成伪章节，污染目录与产物。
- **触发条件**：recon API_HINTS 探测 /openapi.json 命中后走 api 通道 single_call。
- **根因**：`src/channels/apiClient.mjs` normalizeDocs 把 path 级所有键当 HTTP 方法展开。
- **修复方案**：方法键白名单 `OPENAPI_METHODS`（get/post/put/delete/patch/options/head/trace），非方法键跳过、非对象 path 值跳过。
- **验证**：unit-apiclient-a 4/4（本会话实跑）；`src/channels/apiClient.mjs:24/40` 复核命中。

## R4-BUG-16 [bug/low·T15②] LLM 决策缺 repo.branch 时拼出 /blob/undefined 坏溯源链

- **现象**：全部章节 front-matter 与 00_栏目目录.md 的源链接指向不存在的 blob/undefined 路径，溯源失效。
- **触发条件**：LLM 决策输出 repo 对象省略 branch（prompt 中非必填）。
- **根因**：`src/channels/repoMirror.mjs` 直接字符串拼接不做缺省回落。
- **修复方案**：branch 缺席时回落 symref 探测默认分支（detectRepo 同口径），失败再落 'main'；探测结果留 log。
- **验证**：unit-crawler-a 14/14（本会话实跑）；`src/channels/repoMirror.mjs:65-71` 复核命中。

## R4-BUG-17 [enhancement/low·T15③] 远端 tar 归档解包无条目数/解压总量上限

- **现象**：恶意/故障归档（高压缩比 bomb 或海量空文件）下载体积合法但解压后撑爆磁盘/内存，产物目录不可用。
- **触发条件**：kbDownload 通道下载 tar 归档解包。
- **根因**：`src/channels/kbDownload.mjs` tar.x 无 onentry 防护。
- **修复方案**：解包加条目计数与累计字节上限（超限抛错按通道失败处理）。
- **验证**：unit-kbdownload 11/11（本会话实跑）。

## R4-BUG-18 [bug/low·T16①] withRobotsScope 的 fn 同步抛错时 RUN_SCOPES 永不摘除

- **现象**：长驻 admin 进程的 RUN_SCOPES 逐次增长且条目永不回收（泄漏 + 观测面失真）。
- **触发条件**：fn 为同步函数且抛错（生产调用方均为 async，风险集中在测试/未来调用方）。
- **根因**：`src/crawler/robotsGate.mjs` scopeStorage.run 无 try/catch。
- **修复方案**：包 try/catch——同步抛错路径先 `RUN_SCOPES.delete(token)` 再 rethrow（done() 收口只摘本 run 登记，不触碰并发 run）。
- **验证**：unit-robots 37/37（本会话实跑）；`src/crawler/robotsGate.mjs:68/78` 复核命中。

## R4-BUG-19 [quality/low·T16②] 未知通道时自主任务空转整轮且台账可能缺基础字段

- **现象**：decideChannel 返回词表外通道名（LLM 偶发）时，自主任务空跑 4 轮后落盘缺 site/source/channel 字段的 _manifest.json，下游（管理台/补抓计划）拿到 undefined。
- **触发条件**：LLM 输出词表外通道名。
- **根因**：`src/crawler/autonomous.mjs` 对未知通道无自愈路径，lastResult 为空时直接落盘。
- **修复方案**：未知通道视为可自愈异常（产出 anomalies 进 healRules 让 LLM 改通道）；lastResult 为空时以 `newManifest({site, source, channel:'gated'})` 补基础字段。
- **验证**：unit-crawler-a 14/14（本会话实跑）。

## R4-BUG-20 [quality/low·T16③] DDG 结果解析 decodeURIComponent 未捕获，单条畸形掀翻整页

- **现象**：搜索结果含畸形百分号编码的 uddg 参数时，该搜索源全部结果丢弃（DDG 本就是末位兜底，可用源进一步减少）。
- **触发条件**：畸形 uddg 编码。
- **根因**：`src/crawler/webSearch.mjs` 逐条 decode 无 try/catch。
- **修复方案**：单条 decode 失败保留原 href 跳过该链接，不影响整页解析（后续 duckduckgo 域过滤自然跳过）。
- **验证**：unit-crawler-a 14/14（本会话实跑）；`src/crawler/webSearch.mjs:49/53` 复核命中。

## R4-BUG-21 [enhancement/low·T16④] decideChannel/runWithTools 的 LLM 调用无超时上限

- **现象**：LLM 网关挂起（连接建立不响应）时自愈轮每步可阻塞数十分钟，任务表现为卡死且无超时日志。
- **触发条件**：LLM 网关挂起。
- **根因**：`src/crawler/llmAgent.mjs` 仅 autoTuneParams 有 8s race，主链路 create 调用裸跑。
- **修复方案**：抽共用包装 `withLlmTimeout`（Promise.race），createChatWithTimeout 统一套用；超时默认取 settings.requestTimeout，非法回落 20000。
- **验证**：unit-crawler-a 14/14（本会话实跑）；`src/crawler/llmAgent.mjs:68-88` 复核命中。

## R4-BUG-22 [enhancement/low·T16⑤] 未知工具名返回 null，LLM 得不到纠错信号

- **现象**：模型输出词表外工具名（或拼写变体）时回给 LLM 的 tool 消息内容为字符串 "null"，可能反复调用同一无效工具直到轮次耗尽退化为决策树。
- **触发条件**：模型输出词表外工具名。
- **根因**：`src/crawler/llmAgent.mjs` execTool 对未知工具名 return null。
- **修复方案**：改为 `return { error: '未知工具 ${name}' }`，模型当轮自行纠正。
- **验证**：execTool 导出供单测（T16⑤ 验收），unit-crawler-a 14/14（本会话实跑）。

## R4-BUG-23 [bug/low·T20②] MinIO 客户端忽略 endpoint 子路径，签名与实际请求路径错位

- **现象**：endpoint 填 `https://host/minio`（反代子路径部署）时 SigV4 canonicalUri 与实际请求 path 均少 /minio 前缀 → 404/SignatureDoesNotMatch；而 publicUrl/presign 又生成 /minio/b...，两套口径不一致。
- **触发条件**：子路径反代部署 MinIO。
- **根因**：`src/publisher/minioStore.mjs` 只取 endpoint 的 host:port，丢弃 pathname。
- **修复方案**：从 endpoint 提取 pathname 前缀（去尾斜杠），canonicalUri、请求 path、publicUrl、doPresign 三处统一带上该前缀（与 wpClient 同口径）。
- **验证**：本会话 test:publisher 156/0（含 minio 用例）；`npm run test:wp-assistant` 82/0。
- **同卡新增（P23）**：连接自检扩为 ensureBucket——HEAD /{bucket} 404 时 PUT 建桶（SigV4 复用 signRequest 零新增依赖），urlMode='public' 时附带尝试公读桶策略、失败降级一次性 warning；原「桶名配错只能撞 404 无引导」消除。公读策略对真实 MinIO 的兼容性仅离线 mock 断言（见文末备案）。

## R4-BUG-24 [bug/medium·T21①] 行内解析把词内下划线当斜体定界符，snake_case 被篡改

- **现象**：正文里含两个及以上下划线的标识符（API 参数、配置键）被错误渲染成 `<em>`，发布到 WordPress 的正文被无痕篡改。
- **触发条件**：技术文档正文出现 snake_case 标识符（高频内容形态）。
- **根因**：`src/publisher/markdownToWp.mjs` 行内解析对 `_` 无词内禁用判定。
- **修复方案**：`_` 增加词内禁用判定（禁止前后均为字母数字/下划线的 `_.._`）；`*` 维持现状。
- **验证**：本会话 test:publisher 156/0（含词内下划线用例轮次数据）。

## R4-BUG-25 [bug/low·T21③] 畸形站点 URL 触发裸 TypeError，报 500 无修复指引

- **现象**：管理员把站点地址保存为 `https://` 后点测试/发布，响应只剩「内部错误」500。
- **触发条件**：配置面出现缺主机名的 URL。
- **根因**：`src/publisher/wpClient.mjs` createWpClient 只做前缀正则校验，`new URL()` 对无主机输入抛裸 TypeError（minioStore 同构）。
- **修复方案**：前缀校验后包 try/catch，抛中文校验错误（「站点地址不是合法 URL（缺主机名）」）；minioStore 同款处理。
- **验证**：本会话 test:wp-assistant 82/0、test:publisher 156/0。

## R4-BUG-26 [bug/low·T21 复核] 文章列表翻页越界返回 total=0，前端误报「共 0 篇」

- **现象/触发条件/根因**：见原排查项（wpClient.mjs:189，invalid_page_number 错误形态）。
- **处置结论**：**复核确认既有实现已具备，无缺口，无需改动**——collectPostPosts 路径已具备 MAX_LIST_PAGES/invalid_page_number/truncated 处理（`src/publisher/wpClient.mjs:14/:183-199` 本轮复核命中）。
- **验证**：本会话 test:wp-assistant 82/0。

## R4-BUG-27 [enhancement/low·T21④] listAll（分类/标签/findBySlug）无翻页上限

- **现象**：标签/分类数千个的站点，publishTask/发布助手对每个新分类标签全量分页拉取，发布耗时随规模线性放大且无法提前终止。
- **触发条件**：超大站分类/标签列举。
- **根因**：`src/publisher/wpClient.mjs` listAll 没有 collectPostPages 的 MAX_LIST_PAGES 上限。
- **修复方案**：listAll 增加上限 + truncated 返回。未采纳「改 ?search= 精查」备选（收益待真实站点规模验证，deferred 备案）。
- **验证**：本会话 test:wp-assistant 82/0；`MAX_LIST_PAGES` 在 wpClient.mjs 复核命中。

## R4-BUG-28 [enhancement/low·T21②] fenced 代码块不识别围栏长度，嵌套 ``` 提前闭合

- **现象**：文档内容本身讲解 Markdown（代码块里嵌 ``` 示例）时，本转换器在内层 ``` 处提前收栏，块结构错位、产出错乱正文。
- **触发条件**：turndown 产出 ```` 长围栏包裹含 ``` 行的内容。
- **根因**：`src/publisher/markdownToWp.mjs` 解析开栏不记录围栏长度，闭合条件只认 ≥3 反引号。
- **修复方案**：记录开栏围栏的实际长度与字符，闭合条件改为「行内 fence ≥ 开栏长度且字符相同」；开栏长度不足 3 按原文处理。
- **验证**：本会话 test:publisher 156/0；`src/publisher/markdownToWp.mjs:204`（T21② 注释）复核命中。

## R4-BUG-29 [bug/high·T22①] readBody 按分片把 Buffer 拼进字符串，多字节 UTF-8 跨段静默损坏

- **现象**：中文请求体跨 TCP 分段（约 1.4KB）时字符被静默替换为 U+FFFD——发布助手 POST /api/wp/publish 的中文长文（24MB 上限，核心场景）、任务名/关键词、配置备注均受影响，发布出去的正文被无痕篡改。
- **触发条件**：任何含中文且超过单个 TCP 段的 JSON 请求体，分片边界落在多字节字符中间。
- **根因**：`src/server/httpKit.mjs` readBody 按 `chunk.toString()` 逐片拼接，多字节字符被切断。
- **修复方案**：按 Buffer 收集 chunks、长度按字节累计（口径不变），结束后 `Buffer.concat(chunks).toString('utf8')` 统一解码；超限立即 reject 并 destroy，不再拼接字符串。
- **验证**：本会话 test:wp-assistant 82/0；`src/server/httpKit.mjs:28-57`（T22① 注释 + Buffer.concat 统一解码）复核命中。

## R4-BUG-30 [security/medium·T22②] 旧路由 /api/auth/feishu-login 把明文 cookies 原样回传

- **现象**：legacy 路由登录成功后响应体 account.cookies 即为刚写入的飞书登录态明文（可劫持飞书会话），绕过 accounts.routes 已落实的 B-05 脱敏。
- **触发条件**：客户端调用仍注册的 POST /api/auth/feishu-login。
- **根因**：`src/server/routes/feishu.routes.mjs` 未与 accounts.routes 同口径收敛。
- **修复方案**：feishu-login 响应复用 maskCookies 同口径脱敏，确保 legacy 路由与现行路由的凭据回显策略一致（「凭据不出 API」全链路收敛）。
- **验证**：本会话 test:unit 链含 unit-feishu-headless exit 0。

## R4-BUG-31 [bug/low·T22③] test-wp / test-minio 探测抛错路径不关闭 keep-alive Agent

- **现象**：凭据错误/网络不通时反复点「测试连接」，Agent 内 socket 不释放，长驻进程句柄累积（连接池膨胀）。
- **触发条件**：连通性测试失败重试（成功路径不受影响）。
- **根因**：`src/server/routes/publish.routes.mjs` 探测调用无 try/finally（E1 同类问题漏修）。
- **修复方案**：与 wp.routes 同款 try/finally 包裹，finally 中 close。
- **验证**：代码复核 + test:wp-assistant 82/0；离线 mock 无法观测 socket 回收，无专门自动化断言（见文末备案）。

## R4-BUG-32 [security/medium·T23①] 配置 trustedProxy 后伪造 XFF 首跳为 127.0.0.1 可绕首登强制改密门

- **现象**：反向代理部署 + 出厂默认口令 admin123 时，攻击者经代理携带 `X-Forwarded-For: 127.0.0.1` → ctx.ip 判回环 → 首登门 403 不生效 → 用默认口令登录后可操作全部 admin API；同机制还可污染登录限流键轮换绕过。
- **触发条件**：trustedProxy 配置 + XFF 首跳伪造。
- **根因**：`src/server/auth.mjs` resolveClientIp 取 XFF 左起第一个非受信跳——追加式代理（真实 IP 在链尾）语义下，客户端可伪造链首。
- **修复方案**：改 **XFF 右起第一个非受信跳**取值（追加式代理把真实 IP 追加到链尾，右起扫描取到的值客户端无法伪造）；首登门与 isLoopbackIp 判定同口径；`.env.example` 补口径说明（反代侧仍应改写/清洗 XFF 作为硬性部署要求）。
- **验证**：unit-integration-b 13/13（B-04 断言已随 T23① 新口径迁移 + T23-03 延迟惩罚用例，本会话实跑）。

## R4-BUG-33 [security/low·T23②] 账号级登录失败硬阈值可被恶意持续触发（登录可用性 DoS）

- **现象**：任意能访问 /api/login 的主机每 15 分钟窗口灌 100 次错误密码即可把唯一管理员锁在门外 15 分钟，循环发起可无限期拒绝合法登录（IP 级退避对换源无效，账号级计数跨 IP 聚合）。
- **触发条件**：100 次/窗口错误密码。
- **根因**：`src/server/auth.mjs` ACCOUNT_FAIL_CAP=100/ACCOUNT_LOCK_MS=15min 对锁定期全部来源统一 429。
- **修复方案**：锁定改「延迟惩罚」——锁定期内的尝试插入恒定耗时后照常验密（401 非 429），不再整体拒绝；封顶 2s 防连接占用型 DoS；成功登录清零计数并解除锁定（unit-integration-b T23-02 新语义）。
- **验证**：unit-integration-b 13/13（T23-03：锁定期非回环来源延迟后仍验密 401 非 429、回环直连不受罚——本会话实跑）。备案两点：① 延迟惩罚期间非回环来源仍可按 2s/次节奏持续尝试（行为即设计，爆破速率被恒定延迟+IP 级退避双重压低）；② 「锁定期回环来源仍可登录」的 e2e 断言不可达——沙箱同 IP 下 IP 级指数退避先于账号级 100 次阈值触发，无法经 HTTP 构造锁定期，已由 T23-03 在锁定期态下直接断言替代。

## R4-BUG-34 [security/medium·T24①] 生图供应商回调外链抓取无 SSRF 安全闸

- **现象**：wpAutoFeaturedImage=true 且供应商返回 url 形态时，被入侵/恶意的供应商以 302 指向 169.254.169.254/10.x，抓回字节直接上传 WordPress 媒体库（llmBaseUrl 配 http:// 时的链路 MITM 同样成立）。
- **触发条件**：生图外链下载（imageGen.downloadImage，重定向目标不复检）。
- **根因**：`src/publisher/imageGen.mjs` 用裸 fetch/https 跟随重定向，无公网复检。
- **修复方案**：每跳（含首跳与每次重定向落点）先过 `assertPublicUrl`（协议白名单 + DNS 全地址解析复检 + 内网/保留段拒绝，环境开关与采集层同源）+ URL 先经 stripUrlCredentials 剥 userinfo；命中即拒绝并给中文错误。备案：走 resolve-then-connect 未做 socket pinning（DNS rebinding TOCTOU 窗口仍在，属任务允许的「最低限度每跳复检」方案属性）。
- **验证**：unit-imagegen 106/106（本会话实跑）；`src/publisher/imageGen.mjs:197-214` 复核命中。

## R4-BUG-35 [bug/low·T24②] 生图 downloadImage 重定向不清当前跳计时器（泄漏 + 陈旧计时器误杀）

- **现象**：供应商外链带 1-3 次 302/301 时：① 4 跳累计可等 4×timeoutMs；② 首跳计时器到期对已完成请求调 destroy，可能触发其 'error' 使共享 Promise 以「图片下载超时」提前拒绝，而后续跳仍在正常传输。
- **触发条件**：生图外链多跳重定向。
- **根因**：`src/publisher/imageGen.mjs` 重定向分支不 clearTimeout 本跳计时器。
- **修复方案**：重定向跟进前先 clearTimeout 本跳计时器再递归 get（总时长语义由每跳剩余 timeout 保持）。
- **验证**：unit-imagegen 106/106（本会话实跑）。

## R4-BUG-36 [bug/low·T24③] assertStrategy 接受 'HH:MM' 字符串条目但 buildDayPlan 按数组解构

- **现象**：一旦注入字符串时刻（API/脚本/未来调用方），字符串被解构成单字符生成完全错误的定时并写入 v2 游标。
- **触发条件**：手工构造策略对象（assertStrategy 的存在意义即防御此形态，注释明言）。当前生产配置经 scheduleStrategyOf 恒产出数组，不触发。
- **根因**：`src/publisher/schedule.mjs` 「校验接受」与「消费」对条目形态不一致。
- **修复方案**：assertStrategy 内把字符串条目归一为 [h,m] 数组，保证两处同形态。
- **验证**：unit-schedule 132/132、unit-schedule-strategy（test:unit 链内，本会话实跑 exit 0）。

## R4-BUG-37 [bug/low·T24④] 飞书登录态判定把「cookie 含 session」与页面探测取或，过期 cookie 误报已登录

- **现象**：飞书 session 过期后凭据页状态徽章显示「✓ 已登录（cookie 含 session）」，实际采集全量 403，管理员需自行排查。
- **触发条件**：cookie 结构存在但会话已过期。
- **根因**：`src/server/feishuAuth.mjs` 把 cookie 形态判定与网络探测结果取或。
- **修复方案**：以页面探测为主判据（探测成功以 pageOk 为准；仅探测不可达时回退 cookie 形态判定）；pageOk/cookieShape 双字段如实透出（additive），reason 区分「已登录 / 仅 cookie 形态存在」。
- **验证**：`tests/unit-feishu-login-state.mjs`（新增）18/18（本会话实跑）。

## R4-BUG-38 [bug/low·T25⑤②] wpaLoadPost 对 readExpanded 的 null 返回值未判空

- **现象**：localStorage 写入被拒绝（隐私模式/配额）的会话里点「载入」，每次都在同一行抛 TypeError（事件委托层未捕获），滚动定位与「已载入文章 #id」提示永不出现。
- **触发条件**：localStorage 从未写入（或写入被拒）。
- **根因**：`public/admin.html` 直接消费 readExpanded 返回值无兜底。
- **修复方案**：与 initCollapseGroup 同款兜底（null 回落空集合）。
- **验证**：浏览器链路验证（载入成功无报错）+ test:wp-assistant 82/0（前端纯逻辑用例）。

## R4-BUG-39 [enhancement/low·T25⑤①] 文章「载入」后误点「发布」会把块 HTML 再转义一遍（双重转义乱文）

- **现象**：用户载入后习惯性点大按钮「发布」（而非「按 ID 更新」），块 HTML 被 mdToBlockHtml 全量转义成 &lt;wp:paragraph&gt; 文本发布，文章内容直接损坏且不易察觉。
- **触发条件**：载入编辑态 + 误点发布。
- **根因**：`public/admin.html` 载入态不区分两种提交按钮的可用性。
- **修复方案**：**基础防护已落地**——载入编辑态禁用/提示「发布」按钮只留「按 ID 更新」。
- **未竟事项**：评审建议的「更进一步 HTML→Markdown 回转」**未实施**——需逆向转换器成本高，超出本轮规格（见文末备案）。
- **验证**：浏览器链路验证（载入态按钮状态正确）。

## R4-BUG-40 [security/low·遗留备案] robots 门控默认 'log' 模式仅记事件不拦截（默认姿态与直觉偏差）

- **现象**：开箱默认配置下站点抓取对 Disallow 路径照抓、crawl-delay 仅 enforce 生效——部署者若以为「内置 robots 门控」即默认遵循，会产生对目标站的合规风险（被封禁/法务）。属默认姿态与直觉偏差，非可利用漏洞。
- **触发条件**：默认部署（robotsMode='log'，configStore.mjs 默认值）。
- **根因**：`src/config/configStore.mjs` 默认 'log' + `src/crawler/robotsGate.mjs` log 模式命中 Disallow 仅 log.dim 后放行。
- **处置结论**：**未修复（有意保留），缓解措施已落地**——本轮 T25⑥ 在管理台配置卡新增 robotsMode 显著提示条（log 仅记录不拦截/enforce 命中即跳过/off 完全不请求的后果说明，`public/admin.html:779` robotsModeNote），`docs/deployment.md` 配置表保留默认值说明。默认翻转为 enforce 影响现有全部任务行为与测试基线（configStore.mjs:42 默认 log），**需专项评估后另行实施**，不在本轮范围。
- **验证**：`docs/deployment.md:99` 复核命中；admin.html 提示条复核命中。

## 过程记录（2026-11-18 轮，测试/环境自身问题，非生产 BUG）

1. **unit-queue-a 零库声明事故（已根治并披露）**：该单测开发中的一次运行曾把 store 单例指向真实 `data/app.db`（unit-queue-a 此前零库声明，createRunCtx→pickCookieFor 在 DB_PATH 存在时会触 getDb），其 manager boot 对账的 deleteExpiredSessions 清理了真实库中 1 条**过期**会话（该行本会在每次 admin 启动时被同函数清理，无业务数据损失）。已通过在 unit-queue-a 顶部 `setDbPath(':memory:')` 根治，复跑确认「清理过期会话 0」（unit-queue-a 现状 11/11，本会话实跑）。
2. **跨轨瞬态（已消解）**：并行轨道 T23①（XFF 右起）在 backend-1 轨两次 unit-integration-b 运行之间落地，当时 B-04 断言仍按旧左起口径书写现失败（12 通过 1 失败，与该轨 diff 无关）。B-04 属 T23 轨道测试面，随后按新口径迁移——本会话直跑 unit-integration-b **13/13 全过**，瞬态消解。
3. **在途工作期导联失败（已消解）**：backend-2 会话期间 unit-r3-borrow/unit-queue-a 曾因 pipeline.mjs 对 naming.mjs 'fitPathBudget' 的命名导入先于 backend-1 落地而 exit=1（在途工作先于实现）。backend-1 落地后消除——unit-r3-borrow 67/67（test:unit 链内）、unit-queue-a 11/11（本会话实跑）。
4. **unit-publisher 13 条失败（已消解）**：backend-2 会话期间 publish.mjs 为发布轨在途工作（+270 行），失败断言全部针对其内部行为（WP 往返归一/冲突拦截/链接改写/sha 幂等），与 backend-2 改动无关。发布轨落地后消除——test:publisher **156/156 全过**（本会话实跑）。

## 未修复 / 部分修复 / 待补验 备案（本轮 skippedTasks 逐条如实记录）

| # | 事项 | 状态 | 原因 |
|---|---|---|---|
| 1 | T12④ 账号健康度**调用侧接线**（resolveAccountCookie 消费侧 noteGood/noteBad/noteRetire） | **未做** | 跨 track 前置：派发时 backend-1 T06 未合入，按任务卡并行预案跳过。现数据层（store noteGood/noteBad/noteRetire、migrate v4）与管理台展示列（T25②）均已就绪，**仅剩调用侧一行接线**（本会话 grep 复核：src/crawler 内零命中）——待补后健康度列才有实时数据 |
| 2 | T09③ 章节级路径预算接线（siteCrawl prepare/store/raw 三处章节 dest 组装） | **未做** | 跨界文件（站点通道轨），红线 5 禁止跨清单改文件；fitPathBudget 已具备三段能力并有单测，生产当前覆盖 site/section 两级+下游预留 |
| 3 | T04①『200-challenge 走重试而非判成功』运行时断言 | **待回归补验** | 派发时 T12 未合入（grep challenged 全仓 0 命中）。现标记已交付（`httpInfra.mjs:434/765` challenged），消费端已按 `p.challenged===true` 接线（`pipeline.mjs:278`），行为经 13 项门禁回归覆盖；专项断言待统一回归补验 |
| 4 | robotsMode 默认翻转为 enforce | **不实施** | 影响现有全部任务行为与测试基线，需专项评估；本轮以 T25⑥ 提示条 + 部署文档警示缓解（见 R4-BUG-40） |
| 5 | admin「载入」HTML→Markdown 回转 | **不实施** | 需逆向转换器成本高，超出本轮规格；本轮只做载入态禁用发布按钮的防误点（R4-BUG-39） |
| 6 | wpClient ensureCategory/ensureTag 改 ?search= 精查 | **不实施** | T21 已补 listAll 翻页上限+truncated；collectPostPosts 路径复核已具备上限/invalid_page_number/truncated 无缺口（R4-BUG-26）；?search= 收益待真实站点规模验证 |
| 7 | reconcile 僵尸租约回收建部分索引 | **不实施** | T09 单条条件 SQL 已消除逐任务线性放大，索引属 DBA 层优化 |
| 8 | P13 sidecar 的 SQLite 表形态 | **不实施** | 选 sidecar JSON（零 schema 变更、零迁移）；表形态待多任务共享媒体去重需求出现再评估 |
| 9 | manager create() 合并为单事务 | **不实施** | 选 try/catch + finishTaskIfTerminal 兜底（T02②，改动面小）；store 层引入事务支持后再事务化 |
| 10 | admin123 出厂密码与回环豁免面 | **维持备案** | 按《安全审查报告-[V0.1.0]-[20261117].md》§三.3 备案结论不实施；本轮 T23 仅改 XFF 取跳方向与锁定机制 |
| 11 | T08 的 security-reviewer 复核（及 AGENTS.md 要求的 code-reviewer） | **未由子代理执行** | 本 workflow 未提供子代理派发设施，无法拉起 `.claude/agents/` 下审查代理；替代做了变更点自审（XFF 右起防伪、延迟惩罚封顶 2s 防连接占用型 DoS、readBody 超限先 destroy 后不再拼接、feishu-login 不出明文 cookies、schedule API 鉴权 admin 档、imageGen SSRF 每跳复检），遗留两点备案：imageGen resolve-then-connect 未做 socket pinning（DNS rebinding TOCTOU 窗口仍在，属允许的「最低限度每跳复检」方案属性）；延迟惩罚期间非回环来源仍可按 2s/次节奏尝试（行为即设计）。**需编排层在收尾前补跑两道审查** |
| 12 | T20 ensureBucket 公读桶策略对真实 MinIO 的 PUT /{bucket}?policy 兼容性 | **未实测** | 仅离线 mock 断言；策略 PUT 仅在「本次新建桶」时尝试，对既有桶零影响，失败降级 warning |
| 13 | T22③ keep-alive try/finally 无自动化断言 | **代码复核替代** | 失败路径 Agent 关闭属进程内资源行为，离线 mock 无法观测 socket 回收；已按 wp.routes 同款 finally 口径实现并经代码复核 |
| 14 | run.mjs --daemon 长驻真实运行验证 | **未做** | 需长驻进程与真实库；分支逻辑经 node --check 与 daemonTick/停机链单测覆盖，建议脚本回归时以短超时进程冒烟一次 |
| 15 | T17 P07 链接改写对 preUnchanged 单元不生效 | **已知边界** | 其内容保持首次发布原样（重建会击穿零网络短路），属「增量次轮起生效」语义的已知边界，已在代码注释备案 |
| 16 | T25 验收 (a)「刷新回读一致」当时受 T17 未合入阻塞 | **已闭环** | T17 已合入（configStore SCHEMA 已注册 wpConflictPolicy，本会话 grep 复核命中），GET /api/config 现返回该键，UI 保存回读链路成立 |
| 17 | npm run test / test:unit 完整套件（各轨实施期间） | **已补齐** | 各轨按指示以单文件形态自验；本轮收尾已统一实跑全部 13 项门禁套件（见本节开头验证基线，全部通过） |
