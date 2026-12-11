# 安全渗透复审报告 v0.1.0（修复后最终代码）

> **历史基线文档**：S 系编号定义源，被《安全审查报告-[V0.1.0]-[20261117].md》引用为审查基线。文中提及的 `CHANGELOG-v0.1.0.md`、`BUG-FIXES-20261102.md` 等过程档已随 2026-11-18 v0.1.0 基线重置清理，可在仓库外重置前备份包中查阅。

- 日期：2026-10-06（S-01 修复复核：2026-10-10；收口三轮安全复审：2026-10-15，见 §7）
- 审查角色：安全渗透审查员（只读代码 + 可运行验证脚本；未修改任何业务代码）
- 对象：auto-doc-crawler（Node.js 24 ESM 单管理员爬虫，内网 Docker 部署）
- 前置输入：docs/iteration-plan-v0.1.0.md（五维审计 81 条 → F-01…F-61，security 类目已进入修复阶段）
- 结论速览：**critical × 0，high × 0，medium × 2，low × 6**；另有 15 类攻击面（含 21 条路由的未鉴权矩阵）经实测确认「已防护/已修复」（明细见 §5 对照表）。
- 复核更新（2026-10-10）：S-01（pipeline SSRF 二道闸未 await）已按原建议修复，该发现关闭；其余发现的代码现状经逐条核对仍与本报告一致（S-02 的明文凭据属部署面事项，需部署方处置，见该行修复建议）。
- 收口三轮更新（2026-10-15，§7）：新发现 S-09（首登门 download 档绕过）、S-10（SSRF 重定向不过闸，含响应体外带）两项 high 级可利用路径，均已修复闭合；另 12 项安全相关 P2 已修复。修复后 critical/high 均为 0。
- 审计轮更新（2026-10-31，§8）：五域并行只读审计确认并修复 SSRF/路径越界/XSS 三类可利用路径（浏览器侦察路径 SSRF 闸缺失、发布图床 win32 跨盘/UNC 读任意文件、Markdown URL 无 scheme 白名单存储型 XSS）及多项可用性/完整性缺陷；依赖修复 undici 7.30.0 → 7.30.1（npm audit 由 1 条 high 归零）。修复后 critical/high 仍为 0。

---

## 0. 审查方法与运行环境（如实记录）

| 项 | 值 |
|---|---|
| 实测环境 | 项目源码副本沙箱 `data/tmp-sec/`（全新空 `data/`，出厂默认口令 admin123），复用 tests/e2e-harness.mjs 的既定隔离方案（junction node_modules、taskkill 杀树、测毕删目录） |
| 服务端口 | 18996（`node run.mjs admin --port 18996`）；非回环来源实测时以 `HOST=0.0.0.0` 起服并经本机 LAN IPv4（<test-server>）访问 |
| 实测脚本 | `node data/sec-pentest.mjs`（主套件：未鉴权矩阵/XSS/路径遍历/SSRF/SQLi/token 伪造/暴力登录/密钥处理/安全头/Host 伪造，结果 **PASS 35 / FAIL 1 / INFO 17**）；`node data/sec-gate-test.mjs`（F-01 首登改密门经非回环来源，结果 **PASS 8 / FAIL 0**）；`node data/sec-probe-ssrfgate.mjs`（pipeline SSRF 闸调用形态探针）。脚本为一次性验证件，报告完成后已随沙箱一并清理 |
| 静态核对 | 全量通读 src/server/*（app/router/auth/httpKit/errors/views/paramsWhitelist + routes/*）、src/config/configStore.mjs、src/db/store.mjs、src/crawler/httpInfra.mjs、src/engine/{manager,pipeline}.mjs、public/admin.html 渲染链、run.mjs、docker-compose.yml、.dockerignore |
| 清理 | 每轮测毕 `taskkill /T /F` 杀进程树并 `rm -rf data/tmp-sec`；确认端口无残留 |

> 如实声明：以下所有「实测」结论均来自本轮在 18996 端口真实起服的请求/响应与文件取证；「代码核对」结论标注了 file:line 但未做运行时复现（均为无法低成本构造的形态，已逐条注明）。

---

## 1. 依赖风险（npm audit）

命令与输出（本轮在本仓库实际执行）：

```
$ npm audit --omit=dev
found 0 vulnerabilities

$ npm audit --omit=dev --json
{ "metadata": { "vulnerabilities": { "info":0,"low":0,"moderate":0,"high":0,"critical":0,"total":0 },
    "dependencies": { "prod":70, "dev":0, "optional":1, "peer":0, "peerOptional":0, "total":70 } } }

$ npm audit            # 对照：含 dev 也无发现
found 0 vulnerabilities
```

**结论：依赖风险当前为 0**（生产依赖 70 个，registry 可达、报告真实返回）。与 iteration-plan §0.4 的上一轮扫描口径一致，本轮为修复后代码的复核。运行时引擎为 Node 24 内置 `node:sqlite`，无原生数据库驱动依赖。

---

## 2. 接口渗透清单逐项实测

### 2.1 未鉴权访问矩阵 —— 状态：已防护（实测通过）

- 21 条 `/api/*` 路由（config GET/POST、tasks GET/POST、jobs、crawl、output、accounts GET/POST/PATCH/DELETE、maintenance/clear、auth/feishu-status/feishu-login、logout、tasks/:id 详情/events/resume/pause/stop/targets refetch）**无凭据请求一律 401**（`src/server/app.mjs:38-39` 统一鉴权门，路由默认 `auth:'admin'`）。
- 公开面仅 `GET /`、`GET /admin`（静态登录页）与 `POST /api/login`；未知路径 404 无栈泄漏（实测 `GET /api/nonexist → 404`）。
- 会话伪造：`Authorization: Bearer ffff…（64 位）→ 401`。token 为 32 字节 CSPRNG hex（`auth.mjs:20-24 randomBytes(32)`），会话真源在 DB sessions 表（`store.mjs:146-167`），改密即吊销（见 §3.11）。
- 下载直链无凭据：无 token / 错 token / 「不存在任务 + 错 token」**三种形态统一 401 且等响应**（实测），不存在「404=任务存在」探测面（`download.routes.mjs:34/62` F-58 口径）。

### 2.2 XSS 注入点 —— 状态：已防护（实测通过，含 1 条加固建议 S-06）

实测方法：payload 经 API 真实入库 → 用 **admin.html 自身的内联脚本**（提取 `<script>` 块置入 node:vm，打桩 DOM/localStorage）对线上 API 响应执行真实渲染函数，断言输出无可执行标签。

| 步骤 | 结果 |
|---|---|
| `POST /api/tasks` name=`<img src=x onerror=alert(1)>";<script>alert(2)</script>` | 200，服务端不消毒原样入库（`tasks.routes.mjs:90` 仅 trim+截断 80） |
| `GET /api/tasks/:id` | meta.name 原样返回；`Content-Type: application/json; charset=utf-8` + `X-Content-Type-Options: nosniff`（传输面无 HTML 注入载体） |
| `POST /api/accounts` name=`<svg onload=alert(3)>` | 200 入库 |
| `renderNewTaskRow/renderAccRow/renderTargetRow/renderFileLine/esc` 对上述线上数据渲染 | **全部输出为 `&lt;img src=x onerror=…` 实体，无未转义 `<img`/`<script`/`<svg`**（转义函数 `admin.html:630`，5 个 escape 位 5/5 覆盖：任务名/目标/错误/通道/完整性原因/账号名/站点/cookie 掩码/文件名） |
| 任务列表全量线上响应过渲染链 | 全部安全（`statusBadge` 仅输出固定文案徽章 `admin.html:947-957`；事件日志经 `textContent` 插入 `admin.html:927/1249`，结构性免疫） |
| 响应头 | 所有响应携带 nosniff / X-Frame-Options: DENY / Referrer-Policy: no-referrer / CSP `default-src 'self'; script-src 'self' 'unsafe-inline'; …`（`httpKit.mjs:13-18`，实测 `/` 与 API 响应均有） |

加固建议（S-06，low）：`renderTargetRow`（admin.html:1176）与 `headerActions`（admin.html:1018）把 id 以 JS 字符串嵌入内联 `onclick="refetchTarget('${esc(taskId)}','${esc(g.id)}')"`。esc 转义了引号，且实测 id 均为服务端生成 hex（`store.mjs:171/230/455`），当前不可利用；但事件处理器属性内嵌 JS 串属于脆弱形态（未来若有用户可控值进入同槽位即 breakout）。建议改 `data-*` + `addEventListener`。

### 2.3 路径遍历（畸形 id / URL）—— 状态：已防护（实测通过）

| 探针 | 结果 |
|---|---|
| `GET /api/tasks/..%2F..%2F..%2Fdata%2Fconfig.json/download` | 404 |
| `GET /api/tasks/%2E%2E%2Fconfig/download` | 404 |
| `GET /api/tasks/..%252f..%252fconfig/download`（双重编码） | 404 |
| `GET /api/tasks/....//....//data/config.json/download` | 404（路由正则 `[^/]+` 不跨段） |
| `GET /api/tasks/%FF%FE/download` | 404 |
| `GET /api/tasks/%FF%FE`（非法 UTF-8 序列详情） | 404（`decodePath` 吞 URIError，`httpKit.mjs:43-46`） |
| 原始套接字 `GET /../../data/config.json` | 404（静态层仅 `/` 与 `/admin` 两个字面量，`app.mjs:30`） |

结构性原因：直链的 `id` 必须与库内行 `output_dir` 或产物目录名前缀 `<id>_` 精确匹配（`views.mjs:86-94 findTaskDir`），`../` 形态无法命中任何目录；`/api/output` 只扫 `settings.outputDir` 树内且跳过点文件（`views.mjs:68-83`）。
配套实测（F-60 工作区约束，`configStore.mjs:134-142/173`）：`POST /api/config {outputDir:"C:/Windows"}`、`"../../outside"`、`"\\\\evil-host\\share"` **全部 400**；控制组 `./output → 200`。

### 2.4 SSRF（只验证防御逻辑，未做任何内网扫描）—— 状态：已修复（F-02 主体 + S-01 均已实测通过）

**① `assertPublicUrl` 策略矩阵 11/11 实测通过**（对沙箱自身 httpInfra 模块逐一调用）：

```
169.254.169.254(云元数据)=reject；10/8=reject；192.168/16=reject；172.16/12=reject；
100.64/10(CGNAT)=reject；[fe80::1]=reject；[fc00::1]=reject；
file://=reject(仅允许 http/https)；gopher://=reject；
无法解析域名=fail-closed reject；127.0.0.1=allow（环回默认放行）
```
（段表实现在 `httpInfra.mjs:40-124`，含 IPv6 v4-mapped/ULA/组播/文档段。）

**② 环回开关实测**：`FETCH_ALLOW_LOOPBACK=0` 后 `127.0.0.1` 亦被拒（`httpInfra.mjs:121` 现读 env）。环回默认放行是 fixture 依赖的既定取舍（`httpInfra.mjs:7-8` 注释自证）；Docker 单容器部署下环回=容器自身，风险有限，生产建议收紧（见 S-05）。

**③ 任务链路端到端实测**：提交目标 `http://169.254.169.254/latest/meta-data/` 与 `http://10.9.9.9:8080/` 的任务 → 目标以 `channel=gated`、合计 **0 章节/0 文件** 收敛，未发起任何内网连接。机制：探测请求经 `timedFetch` 首跳闸（`httpInfra.mjs:131`）拒绝 → 不可达 → 兜底决策树⑤「不可达或需授权，如实标注不爬」（`registry.mjs:53`），gated 是哨兵不执行任何通道（`manager.mjs:62-63`）。

**④ 其他闸位**（代码核对）：重定向逐跳复检 `httpInfra.mjs:164`（manual 跟随）；跨 origin 剥离 Cookie/Authorization（`httpInfra.mjs:174-181`）；kb/repo 通道入口自闸 `kbDownload.mjs:27`、`repoMirror.mjs:25`；图片闸 `assets.mjs:40-45`；LLM 决策产出 URL 过闸 `llmAgent.mjs:227/256`。

**S-01（medium）pipeline 二道闸失效——实测实锤（已修复，2026-10-10 复核）**：`engine/pipeline.mjs:49` 原为 `try { _assertPublicUrl(url); } catch (e) {…}`——async 函数**未 await**，同步 try/catch 捕不到异步 rejection。探针（`node data/sec-probe-ssrfgate.mjs`，以项目自身 `assertPublicUrl` 复现同一调用形态）输出：

```
sync_result: NOT_CAUGHT_SYNC (gate passed)
await_result: REJECTED_AS_EXPECTED -> UrlPolicyError | 目标命中内网/保留地址段（private）…
UNHANDLED_REJECTION_CAPTURED: UrlPolicyError | …
```

即：违规 URL 在该闸位**放行**，同时产生 unhandledRejection（全仓无 `process.on('unhandledRejection')` 兜底，Node ≥15 默认行为为进程终止）。**当前不可达**：`ctx.http.binary/image` 的全部现有调用点均自带正确闸（§2.4④），主链路不受影响；但该闸本为 F-02 交付的第二道防线，其既有/未来直调点（如新增通道直接 `ctx.http.binary`）将失去防护并可能触发进程崩溃。

**修复状态（2026-10-10 复核）**：已按原建议改为 `try { await _assertPublicUrl(url); } catch …`（`engine/pipeline.mjs:43` 实测），闸位恢复同步语义，S-01 关闭。

**⑤ DNS rebinding / 连接 TOCTOU（本次安全复审确认的 high 项，已修复，2026-11-03）**：原实现的公网结论可缓存 60 秒，且 `classifyHostname()` 的 DNS 检查与 `fetch(current)` 的 undici 建连独立解析；因此攻击者可在检查与连接之间切换到环回、私网或元数据地址（原残余风险注释见旧 `httpInfra.mjs:155-160`）。现改为 `resolvePublicUrl()` 每跳获取全部地址并逐条复检（`httpInfra.mjs:157-177`），不缓存可访问结论；`pinnedDispatcher()` 的自定义 lookup 只返回该跳已复检地址，连接仍使用原 hostname 保持 Host/TLS SNI/证书语义（`httpInfra.mjs:185-205`、`:348-360`）。首跳和每个重定向均重新解析、复检、钉扎（`:315`、`:362-374`）。受控回归 `node --test tests/unit-dns-pinning.mjs` 为 **10 pass / 0 fail**；该测试未进行真实外部 DNS rebinding 或内网扫描。

### 2.5 SQL 注入 —— 状态：已防护（代码核对 + 实测通过）

- **代码核对**：`src/db/store.mjs` 为全仓唯一触库层，所有语句经 `prepare(sql)` + `?` 占位（`store.mjs:71-73`）；动态拼接仅出现在**内部常量标识符**：表名来自字面量调用点（`insertRow` store.mjs:131-134）、SET 列名来自白名单映射 `TASK_PATCH/TARGET_PATCH/ACCOUNT_PATCH_KEYS`（store.mjs:192-196/243-247/459-478 的 `applyPatch`）、`W`/`ph` 均为固定片段+`?`（store.mjs:183-188/327-342）。无任何用户输入进入 SQL 文本。
- **实测**：name=`x'; DROP TABLE tasks;--` 创建任务成功 → `GET /api/tasks total=2`（任务表存活，payload 原样入库仅作数据）；路径 id 注入 `x' OR '1'='1` → 404 无 SQL 错文；status 过滤注入 `completed';--` → 200 空结果；账号 id 注入（`DELETE /api/accounts/acc' OR 1=1--`）→ 200 deleted=0 幂等。

### 2.6 直链 token 伪造与 TTL —— 状态：已防护 + 1 处偏差（S-02，low）

实测（ taskId=muvx1lpg17b9c0，token 32 hex）：

| 场景 | 结果 |
|---|---|
| `?token=<正确>` | 200（application/gzip 582B） |
| `?token=<token>00`（篡改） | 401 |
| `?token=`（空） | 401 |
| 无任何凭据 | 401（统一等响应，存在性不可探测） |
| `Authorization: Bearer`（登录轨） | 200 |
| **24h TTL 实测** | 将库内 `created_at` 回拨 25h 后 `?token=<正确明文>` → **401**（`download.routes.mjs:17/24-27`，真实跑通而非仅代码核对） |

**S-02（low）哈希轨「双重哈希」偏差——实测实锤**：`?token=<sha256hex(明文token)>` → **200**。根因：`download.routes.mjs:18-23` 的 `eqSafe` 对两侧各做一次 sha256 再 `timingSafeEqual`，使「哈希轨」实际语义变成 *presented === sha256hex(token)*——即**持有 `download_token_hash` 即可通过直链校验**，与 F-57 注释宣称的 `sha256(明文)==库内哈希` 不符（正确实现应为 `timingSafeEqual(sha256Buf(输入), Buffer.from(hash,'hex'))`）。当前定 low 的理由：`download_token_hash` 仅存于 DB，且同表相邻列就是明文 `download_token`（`store.mjs:177`）、镜像 `_task.json` 亦含明文——「只拿到哈希」的攻击路径在现状下不存在。**但**若后续按 F-54 同类思路移除明文列只留哈希，本偏差即升级为「哈希即可下载」。建议随明文列收敛一并修正。

### 2.7 暴力登录（429 防护）—— 状态：已修复（F-59，实测通过）

实测序列（同一来源 IP）：

```
首错 → 401 {ok:false,error:"密码错误"}
连错第 2~4 次 → 429,429,429（retryAfterMs 递增至 3888，指数退避 2^n×2s 封顶 15min）
第 5 次错 → 429 (retryAfterMs=1856~3888)
锁定期内提交【正确密码】→ 429（正确口令也无法绕过退避）
等待退避窗 → 正确密码 → 200，且成功即清该 IP 计数（auth.mjs:83）
```

（`auth.mjs:55-83`：单 IP 指数退避 + 全局 200 次/15min 熔断 + 伪 IP 洪泛 Map 上限 10000。全局熔断与 Map 上限为代码核对口，未做 200 次全量压测——会污染单 IP 退避序列，如实注明。）

### 2.8 Host/Origin 白名单（F-56）—— 状态：已修复（实测通过）

原始套接字实测：

```
GET /api/config HTTP/1.1  +  Host: evil.example.com        → HTTP/1.1 403 Forbidden
Host: 127.0.0.1:18996 + Origin: http://evil.example.com    → HTTP/1.1 403 Forbidden
```

（`auth.mjs:26-53`：回环名/IP 字面量/ADMIN_ALLOWED_HOSTS 白名单；DNS rebinding 载体（伪造 Host）与跨域 Origin 双面均拒。）

### 2.9 请求体上限与畸形请求 —— 状态：已防护

- 1.1MB 登录体 → 连接被服务端 `req.destroy()` 重置（客户端 ECONNRESET）；413 映射存在（`errors.mjs:11`）但超限即刻断连、响应难送达——行为为「一律拒绝且无副作用」，仅提示语未达客户端（`httpKit.mjs:21-34` maxBytes=1e6）。属可接受的体验小瑕疵（见 S-08，info 级）。
- 空 body / 非 JSON body → 400「请求体格式错误」（`httpKit.mjs:29-31`）。

### 2.10 首登强制改密门（F-01 P0）—— 状态：已修复（经非回环来源端到端实测，8/8 通过）

> 2026-12-11 更新：非回环绑定且仍为出厂默认口令时，服务现在直接拒绝启动；需设置 `ADMIN_PASSWORD` 或先在回环实例中改密。以下原始实测记录保留作历史留痕。

以 `HOST=0.0.0.0` 起服、经本机 LAN IPv4（<test-server>:18996）模拟非回环来源：

```
① 启动即 log.err「安全告警：服务绑定在非回环地址…且管理员密码仍为出厂默认」（adminServer.mjs:80-89）
② 回环来源豁免：loopback 登录/建任务均 200（本机/冒烟可信面，auth.mjs:92-99）
③ 非回环 + 默认密码：POST/GET /api/tasks → 403「首次登录：管理员仍为出厂默认密码，请先修改密码…」
④ 豁免闭环可达：login=200、GET /api/config=200（脱敏）
⑤ POST /api/config {adminPassword} → 200，门解除，同会话建任务 → 200
⑥ 改密吊销其它旧会话 → 旧 token GET /api/tasks → 401（auth.mjs:107-122）
⑦ 旧密码 admin123 再登录 → 401；新密码登录 → 200
```

### 2.11 会话/登出/改密吊销 —— 状态：已修复

- 会话落 DB（重启存活），登出删除行（`auth.routes.mjs:30-33`）；改密吊销全部会话仅保留操作者当前会话（`config.routes.mjs:22-27` + `auth.mjs:107-122`），§2.10⑥ 实测通过。
- 启动清理过期会话（`adminServer.mjs:36`）+ 惰性过期删除（`store.mjs:157`）。

---

## 3. 密钥处理审计（llmApiKey / feishuCookies）

### 3.1 API 回读面 —— 已防护（实测）

- `GET /api/config`：llmApiKey/feishuCookies/adminPasswordHash **一律不出明文**——空值为空串、非空为唯一占位符 `••••••••`（`configStore.mjs:120-127`，MASK 单一字面量）。写入侧掩码占位符=未修改、llmApiKey 空串=未修改（F-10，`configStore.mjs:145-157`）。
- `GET /api/accounts`：cookies 一律脱敏为 `••••••••`（F-01，`accounts.routes.mjs:33`）；PATCH 对 cookies===MASK 跳过，防「脱敏回显→原样保存」把真 cookie 覆盖成掩码（`accounts.routes.mjs:74`）。

### 3.2 落盘面 —— 见发现 S-03/S-04（medium/low）

- **未设加密 env 时明文落盘**（实测沙箱复现）：`data/config.json` 的 llmApiKey/feishuCookies 为明文（T1-03 冻结口径，F-53 设计为可选）。**当前工作区 `data/config.json` 即持真实明文 llmApiKey（sk-…，116 字符）与 feishuCookies（2443 字符）**，且 adminPasswordHash 等于 `sha256('admin123')`（本轮实算比对）——即部署面凭据明文 + 默认口令同时成立（P0 攻击面由 §2.10 改密门 + 非回环 403 压制，但文件面无防护）。
- **加密开关实测有效**：设 `CONFIG_CRYPTO_KEY` 重启后写入 → `config.json` 两字段均为 `enc:v1:<iv>.<ct>.<tag>`（AES-256-GCM，`configStore.mjs:66-94`），明文不可检索；缺 key 时解密回退空串并告警（宁缺勿假）。账号矩阵侧 `DC_CREDENTIAL_KEY` 同型实测通过（`store.mjs:408-437`）。
- `docker-compose.yml` 当前未注入上述两个 env（compose.yml environment 仅 TZ/HOST）→ 开箱部署即明文形态，见 S-03。

### 3.3 泄漏路径扫描 —— 实测通过（未发现明文外泄）

对植入的哨兵值（sk-SECTEST-…、leakcanary-cookie-…、should-be-encrypted-…）做全量检索：**app.db 主库、app.db-wal、task_events 全部行、服务进程 stdout 日志、output/ 全部产物与 _task.json/_manifest.json 镜像，均未出现明文**。代码侧同向印证：cookie 仅注入 fetch/浏览器（`httpInfra.mjs:214-219/338-379`），注入失败仅记 `e.message` 不记值；LLM key 仅传 OpenAI SDK 构造器（`llmAgent.mjs:15`）；`log.mjs` 各通道只回放显式传入的字符串。

### 3.4 已知明文存储项（设计口径，如实体现在报告）

| 项 | 位置 | 说明 | 状态 |
|---|---|---|---|
| sessions.token 明文 | `store.mjs:143-152` | F-54 备注：哈希化与冻结测试断言冲突，留待联调；DB 文件读取者可复用会话 | S-05（low） |
| download_token 明文双轨 | `store.mjs:177`、_task.json 镜像 | 三轨直链兼容轨（哈希‖明文‖镜像），F-57 保留 | S-02 关联（low） |
| 加密前存量 accounts.cookies 行 | app.db | 实测：设 `DC_CREDENTIAL_KEY` 前写入的 1 行仍为明文，无自动迁移（文档口径「随编辑自然收敛」，`store.mjs:405`） | S-04（low） |

---

## 4. 发现汇总（S-01…S-08）

| 编号 | 风险 | 标题 | 证据 | 状态 | 修复建议 |
|---|---|---|---|---|---|
| S-01 | ~~**medium**~~ **已关闭** | pipeline SSRF 二道闸失效（`_assertPublicUrl` 未 await：违规放行 + unhandledRejection） | engine/pipeline.mjs:43（原 :49）；探针输出（§2.4）；全仓无 process 级 rejection 兜底 | **已修复（2026-10-10 复核）**：改为 `await _assertPublicUrl(url)`，闸位恢复同步语义 | 已按原建议落地一行修复；另建议全局补 `process.on('unhandledRejection', log.err)` 防连锁崩溃（未落地） |
| S-02 | **medium** | 部署面明文凭据：data/config.json 持明文 llmApiKey/feishuCookies，且口令仍为出厂默认（sha256('admin123') 实算吻合）；compose 未默认注入 CONFIG_CRYPTO_KEY/DC_CREDENTIAL_KEY | 本轮对工作区 data/config.json 的实读比对；docker-compose.yml environment 段；沙箱实测「设 env 即 enc:v1:」 | 建议项（API 面已由改密门/脱敏压制，文件面无防护） | compose environment 默认注入两个加密 env；部署后立即改密；轮换当前 sk-… key（其已长期驻留工作区文件）；加密迁移后删除明文遗留 |
| S-03 | low | 直链哈希轨双重哈希：`?token=<sha256hex(token)>` 实测 200，持有 download_token_hash 即可下载 | download.routes.mjs:18-23（eqSafe 两侧各 sha256）；实测输出（§2.6） | 建议项（现状下哈希无独立泄漏路径；明文列收敛前必须先修） | `timingSafeEqual(sha256Buf(输入), Buffer.from(hash,'hex'))`，保留 TTL 与统一 401 口径 |
| S-04 | low | 加密启用前写入的 accounts.cookies 存量行保持明文，无自动迁移 | store.mjs:405 文档口径；实测 DB 中 1 行明文（§3.4） | 建议项 | 提供「启用 key 后一次性批量重写」的维护命令或启动迁移 |
| S-05 | low | sessions.token 明文落库（DB 读取者可直接复用会话）；download_token 明文双轨 + _task.json 镜像明文 | store.mjs:143-152/177；§2.6/§3.4 实测 | 已知项（F-54 冻结冲突，留待联调） | 随 F-54 迁移哈希化；镜像明文轨在存量任务清零后移除 |
| S-06 | low | admin.html 内联 onclick 以 JS 字符串嵌入 id（esc 转义引号 + id 服务端生成，当前不可利用） | admin.html:1018/1176；id 生成点 store.mjs:171/230/455 | 建议项（加固） | 改 `data-*` 属性 + `addEventListener`，消除事件属性内嵌 JS 串形态 |
| S-07 | low | 环回目标默认放行（fixture 依赖的既定取舍；Docker 内环回=容器自身，但生产可收紧） | httpInfra.mjs:7-8/121；实测 FETCH_ALLOW_LOOPBACK=0 生效 | 已知设计 + 建议 | 生产 compose 追加 `FETCH_ALLOW_LOOPBACK=0`（若无需爬本机服务） |
| S-08 | low(体验) | 超限请求体被 `req.destroy()` 断连，413 文案实际不可达（客户端见 ECONNRESET） | httpKit.mjs:21-34；errors.mjs:11；实测 §2.9 | 建议项（cosmetic） | 先 `send(res,413,…)` 再 destroy，或以 `Content-Length` 预检拒绝 |

**未发现（如实声明）**：本轮未能在以下面构造出可利用缺陷——未鉴权访问、XSS、路径遍历、SQL 注入、会话伪造、登录绕过、Host/Origin 绕过、日志/事件/镜像密钥泄漏。测不出即报测不出，未做推断性填写。

**未覆盖（如实声明）**：① 登录全局熔断（200 次/15min）与伪 IP Map 上限未做全量压测（会污染单 IP 退避序列，代码核对口）；② 直链 TTL 以「回拨 created_at 25h」方式实测，未做真实 24h 等待；③ 浏览器端真实 DOM 执行（playwright 驱动 admin.html 点击流）未做，XSS 结论基于 admin.html 自身渲染代码在 vm 中的函数级执行 + 响应头防嗅探，属「代码级实测」而非「浏览器级实测」；④ 时序侧信道仅核对了 timingSafeEqual 的使用面（`download.routes.mjs:20-23`），未做统计学测量。

---

## 5. 攻击面 → 结论对照（已防护/已修复 清单）

| # | 攻击面 | 结论 | 关键证据 |
|---|---|---|---|
| 1 | 未鉴权矩阵（21 路由） | 已防护 | 全部 401（§2.1） |
| 2 | 会话伪造 / 直链无凭据探测 | 已防护 | 401 等响应；32B CSPRNG（§2.1/§2.6） |
| 3 | Host 伪造 / Origin 跨域 | 已修复（F-56） | 原始套接字 403×2（§2.8） |
| 4 | 安全响应头 | 已修复（F-55） | nosniff/DENY/no-referrer/CSP（§2.2） |
| 5 | 暴力登录 | 已修复（F-59） | 401→429 指数退避、锁定期正确密码亦拒（§2.7） |
| 6 | 默认密码接管（P0） | 已修复（F-01） | 非回环 403 改密门 8/8（§2.10） |
| 7 | XSS | 已防护 | esc 全插值位函数级实测 + JSON/nosniff 传输面（§2.2） |
| 8 | 路径遍历 / 畸形 id | 已防护 | 7 类探针全 404 + outputDir 工作区约束（§2.3） |
| 9 | SQL 注入 | 已防护 | prepare()+? 全参数化 + 实测探针（§2.5） |
| 10 | SSRF 主体（段表/协议/DNS fail-closed/重定向复检/凭据剥离） | 已修复（F-02） | 11/11 矩阵 + 任务链路 gated 零连接（§2.4） |
| 11 | 直链伪造 / TTL | 已防护 | 篡改/空/无凭据 401；回拨 25h → 401（§2.6） |
| 12 | 配置/账号 API 回读凭据 | 已防护（F-01/F-48） | 脱敏占位符 + 掩码 PATCH 语义（§3.1） |
| 13 | 静态加密（config/accounts） | 已修复（F-53，实测有效） | enc:v1: 落盘；缺 key 宁缺勿假（§3.2） |
| 14 | 日志/事件/镜像密钥泄漏 | 已防护 | 哨兵值全量检索零命中（§3.3） |
| 15 | 改密会话吊销 | 已修复（F-61） | 旧 token 401（§2.10⑥） |

---

## 7. 收口三轮安全复审（2026-10-15，只读逐行审计 + 修复后代码核对）

本轮对 `src/server/**`+`src/config/**` 与 `src/engine/**`+`src/crawler/**` 两域做逐行复审（对照 §1-§6 与本报告已修项排除重复），**新发现 3 项 P1 与 12 项安全相关 P2**，均已修复并经回归门验证。逐条明细见 [CHANGELOG-v0.1.0.md](CHANGELOG-v0.1.0.md)「收口三轮」节，此处只记安全面的结论。

### 7.1 新发现并已修复（P1）

| # | 攻击面 | 原状态 | 修复 |
|---|---|---|---|
| S-09 | **默认密码接管经 download 档绕过 F-01 门** | 可利用：默认口令 + 非回环时，`admin123` 登录后经 `GET /api/tasks/<id>/download` 拉走全量产物 tar.gz（门只在 admin 档生效，download 档在 switch 处提前 return；token 轨同样不过门） | `enforceFirstLoginGate` 上提到档位 switch 之前，仅 `public` 档豁免（app.mjs） |
| S-10 | **SSRF 重定向目标不过闸（含响应体外带）** | 可利用：过闸的公网 URL 经 302 跳 `169.254.169.254`/`10.x`/`::1`，原生 `fetch(redirect:'follow')` 与 `page.goto` 均不逐跳复检；**且 binary/image 的响应体原样落盘进产物**，随 24h 直链外带云元数据凭据（§2.4 的 11/11 矩阵只覆盖 timedFetch 一条路径） | binary/image 改走 `timedFetch`（manual 逐跳 + 每跳 assertPublicUrl + 跨 origin 剥凭据）；浏览器路径加 `page.route('**/*')` 逐请求复检，违规 abort |
| — | 多任务调度饿死 | 可用性问题（非安全）：领先任务占满执行并发后，后续任务目标永不被领取 | `claimTarget` 增 `skipTaskIds`，runLoop 同轮内跳过已达上限的任务 |

### 7.2 新发现并已修复（安全相关 P2，摘要）

- **越权删除面**：`isInsideWorkspace` 原允许 `r === ROOT`——任务行 `output_dir` 被污染/写为 ROOT 时，维护清除会对**整个项目根** `rm -rf`。已与 configStore 口径对齐排除 ROOT。
- **信息面扩大**：`views.tree('')` 回落 cwd 会把整个项目目录树（名称+大小，上限 2 万条）当产物树返回给任何能调 `/api/output` 的会话。已空值早退。
- **错误信息泄露**：引擎错误原文（SqliteError 文本/绝对路径/栈片段）原样进 409/400 响应体；`目标类型非法：${it.type}` 反射用户输入且经 `log.warn` 进 task_events 持久化。两处均改静态文案，原因只进服务端日志。
- **布尔语义反转**：`PARAM_BOOL` 宽进把字符串 `'false'` 转成 `true`——经 `targets[i].params.noImages='false'` 提交可静默反转「关图」请求。已改严格口径（`v===true||v==='true'`，与 legacy jobs 路由的 finding #18 一致）。
- **爆破防护可被洪泛重置**：登录失败计数达 1 万伪 IP 时 `clear()` 清空**所有** IP 的退避计数——伪 IP 洪泛恰好能把全部真实防护重置（F-40「集合只增不清」教训的反向形态）。已改为驱逐最旧 10%；同时持久化加 5s 节流（原每次失败全量写库）。
- **降级路径被哨兵打破**：`DECRYPT_FAILED` 用 Symbol 作哨兵，而所有消费点用 truthiness 判空（`Boolean(Symbol())===true`）——`CONFIG_CRYPTO_KEY` 缺失/轮换时 `settings.llmApiKey` 变 Symbol，`hasLlm()` 返回 true、首次请求抛 TypeError 整链 500，而非 F-53 设计的「宁缺勿假」静默降级。已归一为 `''` + 诊断集合。
- **维护互斥门半接线**：`POST /api/tasks`（现行前端主入口）未检查 `isMaintenanceActive()`——维护清除 10s 排空窗内新建任务，其产物会被随后的二次兜底 wipe 清空。已补门。
- **refetch 无上限**：`body.urls` 原无数量上限与元素类型过滤，1MB 请求体可塞数万条 URL 放大 forceUrls 写库与执行面（主提交路由有 500 上限，此通道漏了）。已复用上限 + 过滤非字符串。
- **pause 冻结可被静默解除**：`#defer` 无条件写 `nextRunAt=now+1000`，在 claimTarget 选中冻结行与 admission 双检之间的极窄窗口内会解除暂停。已改为冻结行只还租约、不改时刻。
- **终态复活无原子守卫**：sweep/refetch 的「读-判-写」与 cancel 并发时 last-writer-wins，可把 canceled 任务翻回 queued 并真实重跑（取消是显式终止意图，finding #23）。已改 `updateTask` 带 `whereStatuses` 状态条件。
- **凭据扫描覆盖缺口（A4 的边界，如实记录）**：`core/secrets.mjs` 只接入 repo/kb 两个文件型通道；siteCrawl 产出来自公开网页正文，误报面更大且泄露面不同，**未接入**。

### 7.3 结论

- **critical × 0，high × 0**（S-09/S-10 在修复前属 high 级可利用路径，均已闭合）。
- medium 级遗留仍为 S-02（部署面明文凭据，需部署方处置）。
- 未覆盖（如实声明）：本轮为**代码级复审 + 修复后核对**，未对 S-09/S-10 做端到端利用复现（构造「默认密码 + 非回环 + download」与「公网 URL 302 到元数据段」两类实弹攻击需真实网络与默认口令环境，风险与成本均高）；相关修复均经 `node --check` + selftest + smoke + a4/a5 + e2e 五套件回归确认无行为破坏。

---

## 6. 复现口径

```
npm audit --omit=dev && npm audit --omit=dev --json        # §1
node data/sec-pentest.mjs                                   # §2.1-2.9/§3（脚本本轮已随清理删除，报告 §2 内嵌全部输出）
node data/sec-gate-test.mjs                                 # §2.10（HOST=0.0.0.0 + LAN IPv4）
node data/sec-probe-ssrfgate.mjs                            # S-01 探针（输出见 §2.4）
```

（报告完成后 data/tmp-sec/ 沙箱与三个一次性脚本均已删除；端口 18996 无残留。）

---

## 8. 审计轮（2026-10-31，五域并行只读审计 + 修复确认）

五域（crawler / engine / server / publisher / periph）并行只读审计，对既有发现按「已知项不重复报告」口径排除后，确认下列安全相关项并已修复。逐条修复明细见 [CHANGELOG-v0.1.0.md](CHANGELOG-v0.1.0.md) §6.1（编号沿用该节 C1…P6）。

### 8.1 本轮确认并修复的安全项

| # | 域 | 严重度 | 发现 | 修复（代码核实） |
|---|---|---|---|---|
| 1 | crawler | **high**（可利用） | `detectApiViaBrowser` 浏览器 XHR 探测路径完全没有 SSRF 闸（S-10/P1 只封了 `httpInfra.fetchHtmlRendered` 一条浏览器路径）：公网页面的 302/子资源可让 Chromium 替我们探内网（169.254.169.254/10.x/::1 等），探到的端点还会进 LLM 决策。实测 `FETCH_ALLOW_LOOPBACK=0` 下子资源请求照发，而 `fetchHtmlRendered` 同场景抛 UrlPolicyError | 与 fetchHtmlRendered 同款双闸：入口 `await assertPublicUrl(url)` 违规抛 UrlPolicyError（`recon.mjs:197-201`）；`page.route('**/*')` 逐请求复检、违规 `abort('blockedbyclient')`（`recon.mjs:216-220`），finally 卸载（`:237`）——页面自跟随的 302 与子资源/XHR 在请求发出前被拦，被拦端点不进响应监听。实测：闸开时内网目标服务器 0 请求、被拦端点恰 abort 1 次；合法 SPA 页 fetch 正常收集（零误伤） |
| 2 | publisher | **high**（可利用） | `localizeImages` 的「图片必须仍在产物目录内」防逃逸检查在 win32 可被绕过：`path.relative` 对**跨盘绝对路径**（`C:\Users\...\secret.png`）与 **UNC**（`\\evil.com\share\x.png`）返回绝对路径而非 `..` 开头——任意文件读后上传图床，UNC 还会触发 SMB 凭据外泄（实测复现） | 越界检查改为 `rel.startsWith('..') \|\| isAbsolute(rel)`（`publish.mjs:114-116`，isAbsolute 加入 `node:path` 现有 import）。实测三类形态均拦截计入 imageReport.failed，仅产物内图片上传 |
| 3 | publisher | **high**（可利用） | `markdownToWp` 对链接/图片 URL 未做 scheme 白名单：`javascript:`/`vbscript:`/`data:` 直通 WP——发布账号需 manage_categories 即管理员（unfiltered_html），构成存储型 XSS（实测输出） | 新增 `safeUrl(raw,{allowDataImage})`（`markdownToWp.mjs:25-33`）：scheme 白名单 http/https/mailto/tel（图片另放行 `data:image/*` 爬取产物内联图合法形态）、无 scheme 相对地址放行、判定前按 WHATWG URL 语义剔除浏览器会忽略的控制字符（防 `\x01javascript:` 变体）；三处内插点全部套用（`:68/:76/:165`），白名单外一律 `#`。实测 23 项断言全过，普通 URL 行为与既有 78/78 测试一致 |
| 4 | publisher | medium（可用性） | WP/MinIO 请求响应头已送达、体中途 RST（断链）时 Promise 永不结算——发布挂死（两次实测复现；res 的 'aborted'/'error' 是唯一信号但从未挂处理器） | `wpClient.raw()` 与 `minioStore.rawRequest()` 同构修复：attempt 内 settled 守卫 + `retryOrFail`，res 补挂 'aborted'/'error'（`wpClient.mjs:57-58`、`minioStore.mjs:128-129`），res 'end' 与 req 'error' 同走守卫防重复重试。实测断链场景 2.5s/3.6s 内结算、无重复重试、正常响应回归不变 |
| 5 | publisher | medium（完整性） | 并发发布无互斥：同一任务并发两次发布产生双倍 WP 写与台账竞态（实测 createPost 4 次） | 进程内任务级互斥 `publishLocks` + `acquirePublishLock()`（`publish.mjs:175-208`），publishTask 改薄锁壳（签名/返回契约不变），路由与 autoPublish 两条入口共用一把锁。实测并发两次 createPost 2 次、台账无孤儿、不同任务互不阻塞 |
| 6 | publisher | medium（重试语义） | autoPublish 部分失败仍记指纹：下次收敛被指纹幂等吞掉，失败发布单元永不重试 | kv 写入按结果分支：失败改写 `{at, ok:false, failures}` 且不带 fingerprint（`autoPublish.mjs:88-91`），指纹幂等不再拦截下次收敛。实测拒连→恢复→自动收敛三步链路 |
| 7 | engine | bug（可用性） | `#settle` 引用未定义变量 `targets`：带合成条目（撞键/非法目标）的任务 submit 等待者永久挂起、resume 抛 ReferenceError（端到端复现） | 合并行改 `[...(result.targets \|\| []), ...synthetic]` + 构建收进同一 try、catch 内降级 resolve 等待者（`manager.mjs:990-1004`）；停机兜底 `#closeEventBuffer` 同口径补合成条目合并（`:843-852`）。「等待者必被 resolve」由结构保证。端到端复现脚本修复前 TIMEOUT/THREW → 修复后 resolved |

### 8.2 审计发现但本轮未修复（留档）

- **publisher 域 1 项 medium**：公共桶 SVG 存储型 XSS（MinIO/S3 公共桶上 SVG 可执行脚本——属图床部署面事项，需桶策略/Content-Disposition 处置）。**5 项 low** 未修复。
- **server 域 7 项 low**（审计全发现）：`hostAllowed` 把含冒号 Host 一律放行、下载三轨语义/死代码缺陷 ×2、POST/PATCH 账号接口明文回读 cookies（违反域内 F-01 口径，运行时证实）、维护互斥 TOCTOU、`resetConfig` 先改缓存后落盘（与 setConfig P2 修复同形态）、监听失败无 error handler 以未处理异常崩溃（EADDRINUSE 亲历）、`//api/tasks` 归一化注释失实。全部为 low 级，留待后续轮。
- **crawler 域剩余裸响应体读取**：recon.mjs:110、webSearch.mjs 四处（llmAgent 主探测两处已修——CHANGELOG §6.1 C5 的 `readJsonCapped` 修复）。
- 会话 token 明文落库为 `auth.mjs:196-200`/`store.mjs:152-153` 代码内已裁定推迟项（tests 冻结冲突），延续 §4 S-05 口径，未列为新发现。

### 8.3 依赖修复

- `npm audit fix`（cheerio@1.2.0 的 7.x semver 范围内补丁）：间接依赖 **undici 7.30.0 → 7.30.1**（含 GHSA-4qv8-2p9j-2685、GHSA-2m5v-pch6-74hx、GHSA-4w7w-5xrc-9h26 等 8 条高危公告的官方修复）。`package.json` 未动、零新增依赖；复跑 `npm audit --omit=dev` → `found 0 vulnerabilities`（修复前 1 条 high 归零）；`node run.mjs --selftest` 通过。

### 8.4 本轮门禁与未覆盖项

- 门禁 12 项全过（语法检查全量 / selftest / unit-httpinfra / unit-publisher 78 通过 / unit-robots 29 通过 / unit-sitemap 20 通过 / unit-pagination 28 通过 / a4-secrets-cleanup / a5-rearchive / smoke / e2e-gate / npm-audit）；其中 unit-robots/unit-sitemap/unit-pagination/unit-publisher 四项在文档收口时于本仓库实测复跑确认，其余为审计轮交付时实测。
- 未覆盖（如实声明）：24h 会话/直链 TTL 真实到期、会话吊销失败注入路径、WP/MinIO 真实端到端、CONFIG_CRYPTO_KEY/DC_CREDENTIAL_KEY 加密落盘路径（env 未设，仅代码审读）、多进程 WAL 争用压测、LLM autoTune 实调（不外呼）。

---

## 9. 正式化收口轮复审（2026-11-02，只读逐行复审 + 修复后代码核对）

> 本节为【只追加】复审记录：对 2026-11-02「正式化收口轮」（两阶段调研 + 三桶施工 + 集成收尾）涉及安全面的变更做修复后代码核对，并对 §8.2 留档项逐条给处置结论；本轮新发现按 S-09-01…S-09-08 编号。逐条修复明细见 [BUG-FIXES-20261102.md](BUG-FIXES-20261102.md)，门禁汇总见 [CHANGELOG-v0.1.0.md](CHANGELOG-v0.1.0.md) §7.0。

### 9.1 本轮审查方法（如实记录）

- **修复核对**：对三桶 63 个改动文件中的安全相关项（scrypt KDF、账号级硬阈值、受信代理 IP、写接口脱敏、配置写链、下载哈希轨、listen error、Origin/Host 校验、首登门顺序、svg attachment、env 解析、命名修正）逐项 Read/grep 核对最终代码，与 [CHANGELOG-v0.1.0.md](CHANGELOG-v0.1.0.md) §7.2 清单一致。
- **实测复跑**（本会话）：`node tests/unit-integration-b.mjs` 9 通过 / 0 失败（覆盖 B-02/B-03/B-04/B-16/B-17/B-18/B-21/B-22/B-23 九项安全相关行为）；另复跑 unit-publisher 95/0、unit-converter 14/0、unit-robots 33/0、unit-manager-a 7/0、unit-sitecrawl-a 13/0。e2e auth-session 16/16、config 19/19 取自集成收尾实跑记录。
- **IPv6 判定实测**（本会话直接 import 项目模块）：`isPrivateIp('64:ff9b:1::a9fe:a9fe')` → `null`（公网放行）；`isPrivateIp('64:ff9b::a9fe:a9fe')` → `"private"`；`isPrivateIp('::ffff:0:a9fe:a9fe')` → `null`；`isPrivateIp('::ffff:a9fe:a9fe')` → `"private"`；`assertPublicUrl('http://[64:ff9b:1::a9fe:a9fe]/')` → ALLOW。
- **未运行项**（如实）：WP/MinIO 真实端到端、加密落盘路径（env 未设）、24h TTL 真实到期、npm audit（本轮零新增依赖、package.json 未动）。

### 9.2 §8.2 留档项的处置结论

| 留档项（§8.2） | 严重度 | 本轮处置 | 代码核实 |
|---|---|---|---|
| 公共桶 SVG 存储型 XSS（publisher medium） | medium | **已修复** | `.svg` 上传经 putObject extraHeaders 加 `content-disposition: attachment`（`minioStore.mjs:182/:192`），直链打开不再内联执行脚本；unit-integration-b B-21 例固化 |
| hostAllowed 含冒号 Host 一律放行（server low） | low | **已修复** | 裸 IPv6 改 `isIP(bare)===6` 精确判定，其余含冒号 Host 拒绝（auth.mjs B-17②）；13 项放行/拒绝矩阵全过 |
| POST/PATCH 账号接口明文回读 cookies（server low） | low | **已修复** | POST/PATCH/feishu-login 响应经 `maskCookies` 回传（`accounts.routes.mjs:34/:66/:76`）；沙箱实测响应体不含明文 |
| 维护互斥 TOCTOU（server low） | low | **未修复（留档）** | 本轮 23 项 B 桶任务未含该项；建议后续轮以「单管理员模型下维护操作互斥锁」处置 |
| resetConfig 先改缓存后落盘（server low） | low | **已修复** | 纳入 setConfig 同一串行链，按 persist→cache 顺序提交并内部 reload（configStore B-07）；并发两字段保存双方都在（实证） |
| 监听失败无 error handler（server low） | low | **已修复** | `server.on('error')` + EADDRINUSE 友好提示后 exit(1)（`adminServer.mjs:57-62`）；占用端口实测 exit=1、stderr 无原始堆栈 |
| `//api/tasks` 归一化注释失实（server low） | low | **已修复** | 按 `new URL('//api/tasks', base)` 协议相对解析与 raw socket 实测改写为如实描述（router.mjs B-20） |
| 下载三轨语义/死代码 ×2（server low） | low | **已修复** | 哈希轨改 sha256hex(queryToken) 与存储哈希 timingSafeEqual 直接比较（`download.routes.mjs:18-21`），隔离实证（清空明文列后哈希轨仍 200）；直链响应合并 SECURITY_HEADERS |
| publisher 域 5 项 low | low | **已修复** | 表格转义竖线（B-01）、rel 越界误判（B-06②）、5xx 透明重试孤儿文章（B-06⑤）、台账增量落账（B-06①）、哈希域扩展（B-06④）——unit-publisher 78→95 例固化 |
| crawler 域剩余裸响应体读取 | low | **已修复** | recon（4MB）与 webSearch 四源（各 2MB）改走 readCapped（A-25）；本会话 grep 证实 llmAgent/recon/webSearch 均无裸 `res.text()` 残留 |
| 会话 token 明文落库（延续 §4 S-05） | low | **未修复（留档）** | tests/e2e/auth-session T1-09 冻结冲突，延续 baseline 口径 |

### 9.3 本轮新发现（均未在本轮修复，附修复方案，建议后续轮处置）

**S-09-01 · SSRF 闸 NAT64 本地前缀缺口（medium，可利用性受部署网络前置条件限制）**

- 位置：`src/crawler/httpInfra.mjs:125`（实现）对照 `:100`（注释声称已覆盖）。
- 问题：NAT64 分支只判 `g[0]===0x0064 && g[1]===0xff9b && g[2]===0 && …`，即只覆盖 `64:ff9b::/96`；`:100` 注释明确写「含 64:ff9b:1::/48 本地前缀形态」，但 `g[2]===1` 时整条分支不命中，落入 `firstGroupVerdict` 返回 null（=公网放行）。**本会话实测**：`isPrivateIp('64:ff9b:1::a9fe:a9fe')` → `null`，`assertPublicUrl('http://[64:ff9b:1::a9fe:a9fe]/')` → ALLOW。
- 利用路径：被爬页面/图片/归档链接写成 `http://[64:ff9b:1::a9fe:a9fe]/`，在启用 NAT64 本地前缀（RFC 8215，`64:ff9b:1::/48`，用于经 NAT64 网关到达本地 IPv4 节点）的网络中，网关把该地址翻译成 169.254.169.254（云元数据）或 10.x，首跳闸与逐跳重定向闸同时失效；binary/image 响应体随后原样落盘进产物目录，并随 24h 直链外带。前置条件：部署网络需配置 `64:ff9b:1::/48` 本地前缀（非默认形态），现实利用面受限；但后果正是本闸存在的目的（私网 IPv4 可达），且注释已宣称覆盖形成潜在陷阱。
- 修复方案：NAT64 分支放宽为覆盖两个前缀：`if (g[0]===0x0064 && g[1]===0xff9b && (g[2]===0x0000||g[2]===0x0001) && g[3]===0 && g[4]===0 && g[5]===0) return classifyIpv4(hexToIpv4(g[6],g[7]));`，并把 `:100` 注释改成与实现一致的事实描述。

**S-09-02 · SSRF 闸 IPv4-translated 段缺口（low，纵深）**

- 位置：`src/crawler/httpInfra.mjs:117-122`（v4-mapped ② 分支）。
- 问题：② 分支要求 `ffff` 落在 `g[5]`（标准 `::ffff:a.b.c.d` 形态）。`::ffff:0:a9fe:a9fe`（RFC 2765 已废弃的 IPv4-translated 段 `::ffff:0:0/96`）展开后 `ffff` 落在 `g[4]`，分支不命中 → 返回 null 放行。**本会话实测**：`isPrivateIp('::ffff:0:a9fe:a9fe')` → `null`（对照 `::ffff:a9fe:a9fe` 与 `0:0:0:0:0:ffff:a9fe:a9fe` 均正确判 private）。
- 利用路径：需 IPv6 路由 + RFC 2765 翻译器，现实面很小，属纵深缺口而非可直接利用路径。
- 修复方案：② 分支补一条 `g[0..3]===0 && g[4]===0xffff` 的判定，解出 `g[6]/g[7]` 低 32 位后按 IPv4 复判（与既有 ③④⑤ 分支同构）。

**S-09-03 · 解包链软链口径不一致，不可信归档可致目录外读取（low）**

- 位置：`src/channels/base.mjs:100-106`（topEntries）、`:111-124`（walkMdRoots，:115 用 `stat()`）、`:131-136`（archiveRoots）；调用点 `src/channels/kbDownload.mjs:84`、`src/channels/repoMirror.mjs:58`（均为 `archiveRoots(await topEntries(extractDir))`）。
- 问题：`walkMd`（:88-97）与 `views.tree`（`views.mjs:104`）都显式 `e.isSymbolicLink()` 跳过，而 `walkMdRoots` 的 :115 用 `stat()`（跟随软链）判 isDirectory，topEntries/archiveRoots 也不筛软链条目。本会话构造含 SymbolicLink 条目的 tar.gz 实测：`tar.t` 清单确认归档可携带 `docs/escape(SymbolicLink)` 条目；`tar.x` 在**本 Windows 主机**对该条目抛 TAR_ENTRY_ERROR 并跳过（无 symlink 权限），故本机不可复现；kbDownload/repoMirror 的 `tar.x({file,cwd})` 未传 onwarn，该告警被静默丢弃。Linux/Docker（项目既定部署形态）下软链会按原样创建。
- 利用路径：恶意站点提供的知识库 tar.gz 顶层放一个指向 `/etc`、`~/.ssh`、`/app/data` 的 symlink → archiveRoots 因 `tops[0].isDir===false` 把它当 root → walkMdRoots 的 stat() 跟随 → 解包目录外的 .md 被 readFile（kbDownload.mjs:147 / repoMirror.mjs:115）并经 store() 写进产物目录，随 24h 直链 tar.gz 分发。
- 修复方案：topEntries 与 walkMdRoots 改 `lstat()` 并 `isSymbolicLink()` 一律跳过（与 walkMd/views.tree 口径对齐）；`tar.x` 传 onwarn 把 TAR_ENTRY_ERROR 记进事件留痕，避免静默丢条目。

**S-09-04 · .gitignore 缺 `.env` 规则，与项目 AGENTS.md §3.3/§5.4 冲突（low）**

- 位置：`.gitignore`（全文无 .env 规则）、`.zcodeignore`（同步段同样缺失）、`.dockerignore`；密钥来源 `src/config/config.mjs:3`（`process.loadEnvFile()`）与 `.env.example:4/17/36/38`。
- 问题：config.mjs:3 显式把 CWD 的 `.env` 作为 LLM_API_KEY / FEISHU_COOKIES / CONFIG_CRYPTO_KEY / DC_CREDENTIAL_KEY / OUTPUT_DIR 的来源，.env.example 也逐项引导用户填写真实值；但三个 ignore 文件都没有 `.env` 规则。**本会话实测** `grep -c "\.env" .gitignore` → 0；当前工作区只有 .env.example、无 .env（尚未发生泄漏）。
- 利用路径：按 .env.example 建 .env 填真实 key 后 `git add .` → 明文密钥直入版本库（或误入交付压缩包）。
- 修复方案：.gitignore 与 .zcodeignore 增加 `.env`、`.env.*`、`!.env.example`、`项目名-secrets/`；.dockerignore 同步加 `.env`。

**S-09-05 · .bak 数据库备份不轮换，一键清除后仍可恢复凭据（low）**

- 位置：`src/db/store.mjs:29-34`（backupDbFile）、`:602-607`（clearTaskData——实测 :602-607 恰为函数全体，DELETE 三表 + `_eventsTrimAt.clear()`）；`src/server/routes/maintenance.routes.mjs:38-139`（`register(add)`，clearTaskData 调用点在 :92）。
- 问题：backupDbFile 在每次 getDb() 开库时把 app.db / app.db-wal / app.db-shm 复制成 .bak（仅当 .bak 不存在），此后永不轮换/清理。clearTaskData 只 DELETE task_events/task_targets/tasks 三表，sessions 与 accounts 保留，.bak 完全不受维护清除影响。而 sessions.token 明文入库（store.mjs:158）、tasks.download_token 明文双轨（store.mjs:185）、accounts.cookies 在未设 DC_CREDENTIAL_KEY 时明文。
- 利用路径：取得 data/ 目录读权限者（备份外发、容器逃逸、误打包）在管理员执行「一键清除」后仍可从 .bak 恢复下载令牌明文与旧会话 token。
- 修复方案：backupDbFile 改为「按时间戳轮换 + 启动清理超期 .bak」，或把备份移出 data/ 并收紧权限；clearTaskData 至少补 DELETE FROM sessions（或文档明确声明清除不含会话）。

**S-09-06 · 发布端点配置零校验 + 默认第三方 MinIO 主机（low）**

- 位置：`src/config/configStore.mjs:45/:51/:86/:92`（wpSiteUrl/minioEndpoint 仅 `{type:'string', allowEmpty:true}`；DEFAULTS.minioEndpoint 硬编码 `https://minio.example.com`）；`src/server/routes/publish.routes.mjs:8-11`（B-19 豁免 F-02 闸，口径明示为刻意设计）。
- 问题：B-19 刻意让发布端点绕过 assertPublicUrl（内网 WP/MinIO 的合法场景，注释已自证），但配置层对这两个 URL 零校验：任意字符串（含 `http://10.x`、`http://169.254.169.254`、非 http scheme）都能落盘，随后 POST /api/publish/test-wp 与 test-minio 会用该地址真实发请求并按 200/502 回差异。
- 利用路径：已鉴权管理员（或被盗 Bearer token）POST /api/config {wpSiteUrl:'http://<内网目标>'} → POST /api/publish/test-wp，用 200/失败差异做内网服务与端口探测；或保留默认 minioEndpoint + 填 bucket/keys，图片自动外传到该第三方主机。
- 修复方案：SCHEMA 给 wpSiteUrl/minioEndpoint 加格式校验（`^https?://` + 合法 host，拒绝用户信息段；内网段显式告警而非静默）；DEFAULTS.minioEndpoint 改空串，空值即「未配置」（publishChannelsReady 已能识别）。

**S-09-07 · 请求体超限 413 送不达（low，延续 baseline S-08）**

- 位置：`src/server/httpKit.mjs:36-40` 与 `:45-47`。
- 问题：Content-Length 预检超限与流式首片超限两条路径都是 `req.destroy()` 后 reject(PayloadTooLargeError)，413 响应实际送不达客户端（客户端见 ECONNRESET）。与上一轮 baseline S-08 完全一致，本轮未改动；本轮未做 1.1MB 实测复现（baseline 已实测过）。
- 修复方案：先 `send(res,413,{error:'请求体超过大小上限'})` 再 destroy；或以 Content-Length 预检直接回 413 不断连。

**S-09-08 · 设计项 / 潜在脆弱形态（info，本轮逐条核对，均未构成可利用缺陷）**

- ① sessions.token 明文入库（baseline S-05 延续，tests/e2e/auth-session T1-09 冻结冲突）；② 环回目标默认放行，FETCH_ALLOW_LOOPBACK=0 实测可收紧（baseline S-07 延续）；③ /api/tasks 列表与详情回传 downloadToken 明文，前端拼成 location.origin 直链存入 dlUrls；④ minioStore.uploadImage 失败信息含绝对路径，经 imageReport.failed 回 API 与 task_events（仅管理员可见）；⑤ feishuAuth 扫码登录浏览器不经 acquireBrowser 池、不挂 page.route 闸（loginUrl 为硬编码默认，无 API 可控入参）；⑥ admin.html 动态 id 拼 CSS 选择器（当前 id 均为服务端随机 hex：store.mjs:179/276/556，不可利用，属潜在脆弱形态）；⑦ hostAllowed 放行任意 IPv4/IPv6 字面量（局域网按 IP 访问的既定设计）。
- 处置：①随 F-54 测试同步迁移哈希化；②生产 compose 追加 FETCH_ALLOW_LOOPBACK=0（若无需爬本机服务）；③镜像明文轨在存量任务清零后移除；④uploadImage 失败文案改静态「图片读取失败」；⑥改 `CSS.escape(id)` 或 data-* 定位。

### 9.4 本轮结论

- **critical 0 / high 0**（§8.1 的 3 项 high 已在前轮修复并复核仍在位）；新发现 **medium 1（S-09-01）/ low 6（S-09-02…07）/ info 1（S-09-08）**。
- §8.2 留档项（publisher 1 medium + 5 low、server 7 low、crawler 1 项，共 14 项）中 **13 项本轮已修复并核实**；仅剩「维护互斥 TOCTOU」未修复（另会话 token 明文落库延续 §4 S-05 口径、请求体 413 延续 S-08，均未列为本轮新发现）。
- 新发现 6 条 low/medium 均附带修复方案但**本轮未修复**（三桶任务已收口，按「不可逆/非安全紧急不扩范围」纪律留档）；S-09-01 建议优先处置（唯一 medium，且注释与实现不一致形成陷阱）。


---

## 10. 2026-11-03 续接轮：DNS rebinding 高危修复收口 + S-09-04 修复（只追加）

> 本节记录 2026-11-03「续接未完成任务」轮的安全面变更：对上一轮（§9.3）留档的 S-09-01/02 之外新暴露的
> DNS rebinding 高危项做修复收口，并补齐 S-09-04。全部结论依据本会话实测命令与代码现状。

### 10.1 DNS rebinding / SSRF 连接钉扎（本轮新发现，high → 已修复）

- **位置**：`src/crawler/httpInfra.mjs`（`resolvePublicUrl` / `pinnedDispatcher` / `timedFetch` 首跳与逐跳）。
- **问题**：原实现仅在 `classifyHostname` 层做 DNS 解析与地址分类，且「公网可访问」结论带 60s 缓存；
  随后 `fetch(current)` 由 undici 自行再次解析域名并连接——**检查与连接之间出现时间窗**，攻击者可让域名
  首答公网 IP 过闸、次答 `169.254.169.254`/`10.x`，构成经典 DNS rebinding，SSRF 闸被绕过。
- **修复**：解析、复检、连接共享同一份快照——每次解析全部地址并逐条分类（私网/环回/元数据/保留段一律拒绝），
  再用 `undici@7.30.1` 的自定义 `lookup` 把已复检地址绑定到实际 socket；**不再缓存「可访问」结论**，
  重定向每一跳重新解析复检（同域亦不复用）。URL 保留原 hostname，Host/TLS SNI/证书校验语义不变。
- **验证（本会话实测）**：
  - 修复前 `node --test tests/unit-dns-pinning.mjs`：**3 pass / 6 fail**；
  - 修复后同命令：**9 pass / 0 fail**（10 例覆盖：检查与连接间 rebinding、缓存切换、各类重定向、
    混合/空/失败 DNS、开关、流式响应、取消、超时）；
  - `node tests/unit-httpinfra.mjs` 28/28、`node tests/unit-robots.mjs` 33/33、`node tests/unit-publisher.mjs` 95/95；
  - 改动文件 `node --check` 全部 exit=0。

### 10.2 S-09-04 .gitignore 缺 .env 规则（low → 已修复）

- **问题复述**：`src/config/config.mjs` 显式以 CWD 的 `.env` 作为 LLM_API_KEY / FEISHU_COOKIES /
  CONFIG_CRYPTO_KEY / DC_CREDENTIAL_KEY / OUTPUT_DIR 的来源，`.env.example` 亦引导填写真实值；但
  `.gitignore` / `.zcodeignore` / `.dockerignore` 三个 ignore 文件均无 `.env` 规则——按模板建 `.env`
  并填真实 key 后 `git add .` 会让明文密钥入库，`docker build` 亦可能把 `.env` 带入镜像上下文。
- **修复**：三个 ignore 文件统一新增 `.env`、`.env.*`、`!.env.example`、`*-secrets/` 排除规则。
- **验证（本会话实测）**：`grep -n '\.env' .gitignore .zcodeignore .dockerignore` 三文件均命中新增规则。

### 10.3 本轮结论与剩余项

- **critical 0 / high 0**：§10.1 的 DNS rebinding 高危已修复并以 `tests/unit-dns-pinning.mjs` 固化；
  §9.3 留档的 S-09-01（NAT64 本地前缀缺口，medium）与 S-09-02（IPv4-translated 段缺口，low）
  为**地址分类覆盖面**问题，与 §10.1 的连接钉扎属不同攻击面，仍按原方案留档待后续轮处置
  （S-09-01 建议优先：唯一 medium，且注释与实现不一致形成陷阱）。
- S-09-05（.bak 不轮换）、S-09-06（发布端点零校验 + 默认第三方 MinIO）、S-09-07（413 送不达）、
  会话 token 明文落库（§4 S-05）、维护互斥 TOCTOU 均维持原口径留档，处置条件见 §9.3 各行修复方案。
- 本轮未做真实公网/内网靶机的端到端利用复现（DNS rebinding 需可控权威 DNS 与双答案切换），
  以受控单测（`tests/unit-dns-pinning.mjs`）+ 静态代码核对作为验证口径，如实声明。
