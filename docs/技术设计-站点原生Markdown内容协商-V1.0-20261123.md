# 技术设计-站点原生Markdown内容协商-V1.0-20261123

> 状态：设计稿 **V1.0**（端点证据实测完成、竞品空白确认；待确认后进入实现）
> 上游：调研清单 P50（`docs/同类项目调研与可借鉴要点清单-[V0.1.0]-[20261117].md`，confirmed=true）
> 范围：`src/channels/siteCrawl.mjs`（下载协商与转换旁路）、`src/engine/pipeline.mjs`（convert 阶段旁路）、`src/engine/integrity.mjs`（保真豁免）、`src/config/configStore.mjs` + `src/config/config.mjs`（全局键）、`src/server/paramsWhitelist.mjs`（任务参数）、`public/admin.html`（采集引擎卡勾选）
> 阅读前提：真实代码事实（行号以当前工作区为准）

## 1. 背景与证据

WordPress.org 实测（2026-11-23）：任意页面加 `Accept: text/markdown` 头或 `?output_format=md` 均返回 `Content-Type: text/markdown`（news 页 180KB→8.9KB、documentation 页 323KB→115KB），内容为完整语义化 MD（元数据头 + H 层级 + GFM 表格）；404 页亦协商——站点级中间件。自建 WP 覆盖边界已收口：插件 `Markdown for Agents and Statistics`（三形态）与开源实现 `markdown-negotiation-for-agents`（League HTMLToMarkdown 即时转换）。

**竞品空白**：Firecrawl / Crawl4AI / SiteOne 均客户端 HTML→MD 自转，无协商。**趋势**：Cloudflare 边缘协商（~80% token 减少，响应带 `Vary: Accept`）、Framer 35/36 爬虫拿到 text/markdown、部分审计工具已把「不发 MD」记为失败项。**管线先例**：markdown.new 即「先协商、未命中回退转换」两段式。

**本仓痛点**：siteCrawl 对「站点本就提供原生 MD」的场景仍走 HTML→MD 五因子转换链（`src/crawler/converter.mjs`），存在转换损耗与保真风险（`content_fidelity` 门禁为此兜底）；命中原生 MD 则整段转换与保真风险免除，抓取带宽同降约 1/3。

## 2. 设计

### 2.1 开关（opt-in，默认零漂移）

- 全局键 `nativeMarkdown`（bool，默认 `false`）：`configStore` SCHEMA/DEFAULTS + `config.mjs` settings 快照 + admin.html「采集引擎」卡勾选。
- 任务参数 `nativeMarkdown`（`paramsWhitelist.mjs` 布尔白名单）：任务级 `true` 强制开 / `false` 强制关 / 未设置沿全局（沿用既有布尔键语义，不引入 autoPublish 式三态）。

### 2.2 请求形态（单请求协商，零额外探测）

- 开启时，章节下载请求头改为 `Accept: text/markdown, text/html;q=0.9, */*;q=0.8`（siteCrawl 章节抓取点，经 httpInfra.timedFetch 的 headers 注入）。
- **命中判定**：响应 `Content-Type` 含 `text/markdown`（`Vary: Accept` 仅观察记录进台账 anomalies，不作判定依据）。
- robots/限流/挑战页（P02）零交互变更：同一请求流、挑战页特征为 text/html 天然不进协商分支。

### 2.3 命中语义（跳过转换）

- body 即 MD：跳过 converter，章节文件直写；文件头元数据转写为本仓 front-matter——`Title:`→`title`、`Published:`→`date`（可解析时）、站点级 `source` 照常注入；无元数据头的站点不合成。
- 转换指纹：`contentVersion` 记 `nmd1-<sha1(body 前 4KB)>`（稳定、与 cv1 体系并存，发布侧 dedupe/台账哈希兼容）。
- 台账：manifest 单元记 `nativeMd: true`（可观测，完整性明细同步）。

### 2.4 回退语义

- 协商请求返回 5xx / 超时 / 空体 → 同 URL 回退普通 Accept 的 HTML 请求（共享既有 RetryBudget 与失败分类计数，回退次数计入 `stats.nativeMdFallbacks` additive 统计）。
- `text/markdown` 但 body 无 MD 结构特征（`#`/列表/表格零命中且长度 <64 字符）→ 视为坏响应，同回退路径。

### 2.5 integrity 语义

- 命中原生 MD 的章节：`content_fidelity` 记 `not_applicable`（无 HTML 源可比，无损失语义）；记录条数/必需字段/分页完整性校验照常。
- 回退章节照常走完整 fidelity 校验。

## 3. 验收（实施时的测试计划）

- unit（新建 `tests/unit-native-md.mjs`）：① mock text/markdown 响应 → 直写 + front-matter 转写 + `nmd1` 指纹；② 回退路径（5xx→HTML 重取成功）；③ 坏 MD 响应回退；④ 关闭开关时请求头不含 text/markdown（零漂移断言）；⑤ 任务参数覆盖优先级。
- golden：不动（HTML 管线未变，红线 3）。
- fixture-site：不动（红线 4）；e2e 不强求新套件。
- 全量门禁：改动面映射 `siteCrawl/转换` → `npm run test` + golden + unit 全套。

## 4. 实施拆卡建议

1. 卡1：configStore SCHEMA/DEFAULTS + config.mjs 快照 + paramsWhitelist + admin.html 勾选（含 unit-cfg-layout 基线对齐）。
2. 卡2：siteCrawl 下载 Accept 头 + 命中旁路 + 回退 + stats 计数。
3. 卡3：pipeline convert 旁路接线 + integrity fidelity 豁免 + contentVersion `nmd1`。
4. 卡4：tests/unit-native-md.mjs 四用例 + 台账字段断言。

## 5. 非目标

- 发布侧不给产物站点提供 MD 协商（属发布目标站能力）。
- 不做 Cloudflare Workers 式自转兜底（未命中即走现有 HTML 管线，不新增转换器）。
- 不动 kb/repo/api 通道（仅 siteCrawl 的 HTML 场景受益）。
