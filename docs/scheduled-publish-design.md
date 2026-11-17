# 定时发布策略 — 技术设计文档

> 状态：**已实现**（落地：`src/publisher/schedule.mjs`，门禁 `tests/unit-schedule.mjs` / `tests/unit-schedule-strategy.mjs`；配置入口在参数中心「WordPress 发布」卡。以下为设计稿 **v3** 原文留档——v2 已吸收设计评审 7 条意见：起始时刻补设计、assignedDate 悬挂指针修复、测试登记修正、patternMsg、跨字段合并读取、hint 矛盾重写、UI 静态契约断言；v3 追加：perDay 沿用「留空不提交」数值键惯例、off+startTime 配套语义写死）
> 范围：`src/publisher/schedule.mjs`（排程引擎）、`src/publisher/publish.mjs`（任务链路）、`src/server/routes/wp.routes.mjs`（助手链路）、`src/config/configStore.mjs`（参数中心）、`public/admin.html`（UI）
> 阅读前提：本设计基于以下真实代码事实写成（行号以当前工作区为准）：
> - 现有递增排程引擎 `src/publisher/schedule.mjs`：kv `wp:schedule:<scope>` = `{at, next}`，步长恒为 `SCHEDULE_STEP_DAYS = 1` 天（schedule.mjs:36），`nextScheduleDate`（schedule.mjs:105）分配即把游标 +1 天落 kv，`rollbackScheduleDate`（schedule.mjs:141）按「游标 next === 本篇+1天」守卫归还槽位。
> - 任务链路消费点 `src/publisher/publish.mjs:524-534`：仅 `status=publish`（`scheduleOn`，publish.mjs:351）分配槽位；unchanged/preUnchanged 单元不占槽（publish.mjs:478-501）；`assignedDate` 记录「本轮新分配」槽位，失败时归还（publish.mjs:580-588）。
> - 助手链路决策纯函数 `resolveAssistantDate`（`src/server/routes/wp.routes.mjs:155-163`）：显式 date（body/front-matter）优先且不占槽；`effectiveStatus` 为状态单一真源；返回 `{date, allocated}`，`allocated=true` 才归还。
> - 配置层 `src/config/configStore.mjs`：白名单 SCHEMA 逐键校验（configStore.mjs:85-139），`wpScheduleStart` 用 `pattern: /^\d{4}-\d{2}-\d{2}$/` 校验（configStore.mjs:116）；跨字段校验目前只有 adminPassword 特例块（configStore.mjs:359-363）。
> - UI：参数中枢「WordPress 发布」卡片的排程字段在 `public/admin.html:544-546`；配置回填 `public/admin.html:1200-1202`；保存 payload `public/admin.html:1365-1366`；发布助手「指定本篇发布时间」提示 `public/admin.html:925-927`。
> - 事件通道：`appendEvents` 无 taskId 不入库（`src/db/store.mjs:445`「无任务上下文的日志不入库」）——助手链路没有 taskId。
> - 测试组织：`package.json:16` `test:unit` 是显式链式（`node tests/unit-httpinfra.mjs && node tests/unit-naming.mjs`），新测试文件必须登记才会被跑；现有排程单测集中在 `tests/unit-schedule.mjs`（含 configStore 校验、任务链路、助手路由 handler 集成、回滚与显式 date 回归用例）。
> - **评审修订补充的代码事实（v2 版）**：
>   - `publish.mjs:473` 的 `assignedDate` 在单元循环**外**声明（:531 赋值、仅失败 catch :585-587 清空，成功路径悬挂）：后续单元走「不分配新槽位的失败」（复用台账槽位后 updatePost 抛错 publish.mjs:545/:554，或分配前 ensureCategory/ensureTag 抛错 :460/:467）时，catch 会拿**上一单元已消耗的槽位**调 `rollbackScheduleDate`——v1 守卫（schedule.mjs:151）必过 → 游标错误回退 → 再下一单元复用同日期撞期（**现状潜在缺陷**；tests/unit-schedule.mjs:403-421 只覆盖单单元失败，未覆盖）。
>   - `configStore.mjs:350` 的 pattern 失败分支文案**硬编码**为「`${key} 必须是 YYYY-MM-DD 日期（留空表示立即发布）」」——新增 pattern 键直接复用会得到语义不符的 400 文案。
>   - `tests/unit-schedule.mjs` **未登记进任何 npm script**（本会话已跑 `grep -rn "unit-schedule" package.json tests/e2e-gate.mjs run.mjs`，输出为空、exit 1）——「现状回归门禁」目前不可执行。
>   - UI 静态断言的既有惯例：`tests/unit-wp-assistant.mjs:341-417`（readFileSync admin.html + 字符串断言 + grabFn 抠内联函数打桩执行）；`tests/unit-cfg-layout.mjs` 同为纯静态断言文件（且该文件本身也未被任何 script 登记）。

---

## 一、需求规格（口径原文，用户已拍板，不得更改）

1. 参数中心新增「定时发布策略」，任务发布链路与发布助手链路全局共用。
2. 开始时间=起始日期（YYYY-MM-DD）+可选起始时刻；允许早于当前时间——已过期的槽位按原时间提交、由 WP 立即发布（补发），不做静默截断，UI 明确提示。
3. 每天篇数=固定 N 篇（正整数）。
4. 时间模式两种可切换：定点=固定时刻列表（如 09:00、15:00），每天按篇数依次取用，不够时在列表内循环复用；随机=发布时段（如 09:00–18:00）内每天随机取 N 个互不重复的分钟点、升序分配，时段分钟容量不足 N 时截断并写告警事件。
5. 发布机制不变：status=publish + date 提交，未来时间 WP 自动转 future 由 wp-cron 到点发布；不新增常驻定时器。
6. 向后兼容：未配置新策略时保持现状（每日一篇、槽位时刻与现状一致、沿用 wpScheduleStart 起始日期）。
7. 引擎不变量：跨请求/跨重启续增、日期单调不重复、发布失败槽位回滚不撞期、旧 kv 游标平滑兼容。
8. 随机逻辑用可注入 RNG，保证单元测试可复现。

### 1.1 范围边界

| 类别 | 内容 |
|---|---|
| 必做 | 参数中心 **6 个**新配置键（含口径 2「可选起始时刻」对应的 `wpScheduleStartTime`，且 **startTime↔start 配套校验**）；schedule.mjs 游标 v2 与槽位分配算法；任务/助手两条链路接入；**publish.mjs `assignedDate` 按单元重置（现状悬挂指针缺陷修复，评审 high）**；失败回滚 v2；configStore patternMsg 专属文案；UI 表单与提示（含 admin.html:546 既有 hint 整句重写；**`wpSchedulePerDay` 留空不提交**）；测试登记修正（**补登 unit-schedule.mjs** + 新测试文件登记）与 UI 静态契约断言 |
| 不实现 | 常驻定时器 / 进程内 setTimeout 调度（口径 5）；按任务覆盖策略（策略是全局的，与口径 1「全局共用」一致）；多用户/多站点维度拆 scope（沿用 schedule.mjs:21-32 既有单管理员口径） |
| 待定（开放问题） | 见第六节：策略开启+起始日留空的语义、fixed 列表重复项处置、perDay 上限等 |

### 1.2 术语

- **槽位（slot）**：一次分配给一篇文章的发布时间，本地墙钟秒级串 `YYYY-MM-DDTHH:MM:SS`（匹配 `RE_WP_DATE`，schedule.mjs:39）。
- **日计划（day plan）**：某一天的 N 个槽位有序列表。定点=列表序循环取用；随机=窗口内 N 个互不重复分钟点升序。
- **游标（cursor）**：kv `wp:schedule:<scope>` 的值，v1=`{at,next}`（现状），v2 见 §3.2。
- **补发**：槽位时间已过 → 按原时间提交，WP 端立即发布。游标照常推进，不快进、不丢弃。

---

## 二、总体设计

```
cfgRaw(6 新键) ──scheduleStrategyOf()──▶ strategy|null ─┐
                                                        ▼
publish.mjs:530 ──────┐                        ┌──────────────────────┐
wp.routes resolveAssistantDate ──────────────▶│ schedule.mjs         │
                                              │  nextScheduleSlot()  │──▶ { date, warnings }
                                              │  （v1/v2 双游标分派）  │──▶ kv {at,v,day,left,last}
                                              │  rollbackScheduleDate│
                                              └──────────────────────┘
warnings：任务链路 → evt(taskId,'warn')；助手链路 → log.warn + HTTP 响应字段
```

核心原则：

1. **策略关闭 = 逐字节现状**。`strategy === null` 时走现有 v1 代码路径（同一函数内分派，行为与 `nextScheduleDate`/`rollbackScheduleDate` 当前实现完全一致），`SCHEDULE_STEP_DAYS=1`、`{at,next}` 游标、00:00 槽位时刻均不变（口径 6）。
2. **发布机制零改动**。产出仍是 `status=publish` + `date` 字符串，经 `wpClient.createPost/updatePost` 原样下发；不新增任何定时器（口径 5）。
3. **游标仍是唯一真源**。策略开启后游标升级为 v2 结构；`start`（wpScheduleStart）只在游标为空/坏数据时参与初始化，已初始化后忽略（与现状一致，tests/unit-schedule.mjs:136 已冻结该行为）。
4. **scope 隔离不变**。任务 `task:<taskId>`、助手 `assistant`（schedule.mjs:21-32、assistantScopeFor），策略只是生成规则的参数，不改变 scope 划分（口径 1 的「全局共用」指两条链路读同一份配置，不是共享同一条序列）。

---

## 三、技术设计

### 3.1 新配置项（参数中心「WordPress 发布」卡片）

| 键名 | 类型/SCHEMA | 默认值 | 校验 | 说明 |
|---|---|---|---|---|
| `wpScheduleMode` | string，`values: ['off','fixed','random']` | `'off'` | 枚举（SCHEMA values 即可） | `'off'`=每日一篇模式（不启用定点/随机）。**「未配置新策略」的精确判定（口径 6 的适用条件，评审 v3 写死）= `mode='off'` 且 `wpScheduleStartTime` 为空**——此时逐字节现状（00:00 每日一篇）；`mode='off'` 且 startTime 非空 = 已配置「起始时刻」策略成分（口径 2），首篇时刻偏离 00:00 是用户显式选择，不违反口径 6；`fixed`=定点时刻；`random`=随机时段 |
| `wpScheduleStartTime` | string，`allowEmpty:true`，pattern `/^\d{2}:\d{2}$/` | `''` | 单键正则（文案走 patternMsg，见下）+ 跨字段块校验 HH<24、MM<60、**与起始日期配套** | **起始时刻**（口径 2「开始时间=起始日期+可选起始时刻」的对应物）：**仅 off（每日一篇）模式消费**——首篇槽位 = `wpScheduleStart` + 该时刻，之后每日同刻 +1 天顺延；留空 = 00:00:00（与现状逐字节一致，schedule.mjs:74 现为写死 00:00，口径 6 保持）。**配套规则（评审 v3 写死，不做静默忽略）**：`wpScheduleStart` 留空（立即发布）时填写本项 → 跨字段块 400 拒绝（起始日留空=立即发布、时刻无意义）；引擎侧同规则防御（手工改 config.json 绕过校验的坏组合 → throw，与非法 start 同形）。fixed/random 模式下不消费（日计划时刻由模式全权生成；该取舍列入开放问题 Q7，UI hint 同步注明「定点/随机下不生效」） |
| `wpSchedulePerDay` | int，`min:1, max:100` | `1` | 整数 + 范围 | 每天篇数 N（口径 3，正整数）。上限 100 为防误配把单日排爆的合理性边界（口径只要求正整数，上限值列入开放问题 Q3） |
| `wpScheduleFixedTimes` | string，`allowEmpty:true`，pattern `/^(\d{2}:\d{2})(\s*,\s*\d{2}:\d{2})*$/` | `''` | 单键正则 + 跨字段块 | 定点时刻列表，逗号分隔 `HH:MM`（24 小时制，HH<24、MM<60），**保留用户顺序**（「依次取用」的取用序）。跨字段块校验：mode=fixed 时必须非空、逐项时刻合法、**重复时刻直接拒绝**（报错列出重复项，不做静默去重——理由：fixed 循环复用本身会产生同日同时刻槽位，列表内重复会叠加成三连发，透明报错优于静默；列入开放问题 Q4） |
| `wpScheduleRandomFrom` / `wpScheduleRandomTo` | string，`allowEmpty:true`，pattern `/^\d{2}:\d{2}$/` | `''` / `''` | 单键正则 + 跨字段块 | 随机窗口起止（24 小时制）。跨字段块校验：mode=random 时两者必须非空、各自合法、`from < to`（跨零点窗口不支持，报错说明）；**端点包含**：容量 = `toMin - fromMin + 1` 分钟（口径未明说，按闭区间取整，见开放问题 Q5） |

**patternMsg（SCHEMA additive 扩展，评审 medium）**：`configStore.mjs:350` 的 pattern 失败文案硬编码为「`${key} 必须是 YYYY-MM-DD 日期（留空表示立即发布）`」——`wpScheduleFixedTimes`/`wpScheduleRandomFrom/To`/`wpScheduleStartTime` 直接复用会得到「时刻键报日期文案」的语义错乱 400。SCHEMA 规则新增**可选字段 `patternMsg`**：命中 pattern 分支时 `rule.patternMsg ?? 现状默认文案`。`wpScheduleStart` **不提供** patternMsg（文案逐字节不变，tests/unit-schedule.mjs:278 冻结断言不破）；四个新键各配专属中文文案（如 `wpScheduleFixedTimes` →「必须是逗号分隔的 HH:MM 时刻列表（如 09:00,15:00）」、`wpScheduleStartTime` →「必须是 HH:MM 起始时刻（24 小时制，留空表示 00:00）」）。

**跨字段校验块**：SCHEMA 是逐键循环（configStore.mjs:325-356），单键无法表达「mode=fixed 才要求时刻非空」。在 `setConfig` 的 per-key 循环之后、`adminPassword` 特例块（configStore.mjs:359）同层新增一个「定时发布策略」校验块：

```
【取值来源（评审 medium，写死）】块内一律读「合并快照 next」——逐键循环已把
「key in input ? 本批写入值 : cur[key]（存量值）」写入 next（被逐键校验拒绝的键保持存量值），
绝不直接读 input。否则「存量 mode=fixed + 已有合法时刻、本批仅改 perDay」会被误判为
时刻为空而 400 误伤。本批已有逐键 errors 时块仍执行（可能追加冗余错误，可接受——同批 400 一次性报全优于静默半报）。
若合并后 mode === 'off' → 直接跳过（off 不强制清空其余键，用户临时关策略再开不必重填）。
  mode==='fixed'   → next.wpScheduleFixedTimes 非空、逐项 HH:MM 合法、无重复（重复→errors.push("定点时刻列表存在重复项：09:00")）
  mode==='random'  → next.from/to 非空且 from<to（→errors.push("随机时段起始时刻必须早于结束时刻（不支持跨零点窗口）")）
  wpScheduleStartTime（任意 mode 都校验）→ 形态合法（HH<24、MM<60），非法→errors.push(专属 patternMsg 文案)
  【配套规则（评审 v3）】next.wpScheduleStartTime 非空 且 next.wpScheduleStart 为空
    → errors.push("起始时刻仅在已填写起始日期时生效（起始日期留空=立即发布，时刻无意义）：请填写起始日期，或清空起始时刻")
    ——不做静默忽略（宁响勿哑）；该组合在正常配置面不可达，引擎侧另有防御（见 §3.2）
```

错误信息全部中文，走既有 `errors` 数组 400 回执；除 patternMsg 外，跨字段块文案手写中文（不依赖 :350 硬编码分支）。

**运行时解析**：`schedule.mjs` 新增纯函数 `scheduleStrategyOf(cfgRaw)`：

- `wpScheduleMode` 为 `'off'/''/undefined` → 返回 `null`（走现状路径）。
- `fixed` → `{ mode:'fixed', perDay, times:[HH:MM...] }`（顺序保留）；时刻非法/缺失 → `throw`（中文提示，与 `initialNext` 的坏 start 处置一致，schedule.mjs:71——**不做静默降级**，坏配置让发布单元失败，宁响勿哑）。
- `random` → `{ mode:'random', perDay, fromMin, toMin }`；窗口非法 → `throw`。
- 该函数被 `publish.mjs`（cfgRaw 来自路由/autoPublish）与 `wp.routes.mjs`（`getConfigRaw()`）调用；策略解析失败在调用点的 try/catch 内表现为单元错误/路由 400，与「非法 wpScheduleStart」现状同形（tests/unit-schedule.mjs:261-269 已覆盖同类路径）。
- **startTime 不经本函数**：作为独立参数直传 v1 初始化分支；`mode=off` 恒走 v1 路径（无论 startTime 是否非空），「off+startTime 是否算已配置策略」的判定（§3.1 mode 行）只影响口径 6 的表述与 UI 文案，不影响 v1/v2 分派。

### 3.2 kv 游标 v2 与旧格式兼容

kv 键不变：`wp:schedule:<scope>`（`SCHEDULE_KV_PREFIX`，schedule.mjs:40）。

| 版本 | 结构 | 判定 |
|---|---|---|
| v1（存量） | `{ at: <ms>, next: 'YYYY-MM-DDTHH:MM:SS' }` | 无 `v` 字段 |
| v2（新增） | `{ at: <ms>, v: 2, day: 'YYYY-MM-DD', left: ['YYYY-MM-DDTHH:MM:SS', ...], last: 'YYYY-MM-DDTHH:MM:SS' }` | `v === 2` |

v2 字段语义：

- `day`：当前日计划所属日期；`left` 内所有槽位的日期部分都等于 `day`。
- `left`：当日**剩余**槽位（生成序：fixed=列表序循环展开；random=升序）。分配即 pop 头部。
- `last`：最近一次分配出去的槽位（v2 回滚守卫用，见 §3.5）。
- 存剩余槽位而非存「已消耗到第几个」的原因：随机模式的当日计划是 RNG 一次性抽取的结果，进程重启后不能重抽（否则剩余槽位漂移、跨重启续增被破坏，口径 7）；定点模式虽然可确定性重算，但统一用 `left` 一套结构最简单且两模式共用迁移/回滚逻辑。

**读取分派（读路径兼容矩阵）**：

| 游标形态 | strategy=null（off） | strategy 非 null（fixed/random） |
|---|---|---|
| 无记录/坏数据 | 现状 v1 初始化扩展：`next = start ? start日 + (startTime \|\| '00:00:00') : now`（schedule.mjs:68-77 的 `initialNext` 增加 `startTime` 参数；**startTime 留空时行为与现状逐字节一致**）；start/startTime 非法照现状 throw 中文提示；**start 留空且 startTime 非空（仅手工改 config.json 可达，配置层已拒绝）→ throw 中文提示且不写 kv——不做静默丢弃（评审 v3：宁响勿哑，与非法 start 同形）** | v2 初始化：`day = start \|\| 今天`，按策略生成当日计划（**startTime 不参与** fixed/random 日计划生成）；start 非法照现状 throw 中文提示 |
| v1 `{at,next}` | 现状 v1 路径（逐字节不变） | **迁移**：`{v:2, day:datePart(next), left:[next], last:next}`——旧 pending 槽位**原样消费一次**，耗尽后从 `next` 所在日的**下一天**起按策略生成日计划。理由：旧 next 是「下一篇的真实槽位」，丢弃或重排都会撞期/跳日；从次日开始则策略槽位与旧游标推进不重叠 |
| v2 | **降级**：取 `left[0]` 作为 `next` 进入 v1 路径（之后每篇 +1 天）；`left[1:]` 静默不消费——这些槽位从未分配出去，丢弃不产生撞期 | v2 路径 |

补充规则：

- **起始时刻只参与「首访初始化」**：游标为空/坏数据时的首篇基点；已初始化后游标是真源，`start` 与 `startTime` 一并忽略（与「已初始化后忽略 start」同一口径，tests/unit-schedule.mjs:136 冻结）。**起始时刻必须与起始日期配套**（配置层拒绝 + 引擎侧防御，见 §3.1/上表；「off+startTime 是否算已配置策略」的判定规则见 §3.1 mode 行）。
- **配置中途变更**：当日剩余 `left` 按旧配置继续用完（日计划一次性生成、不因配置变更重排）；从下一天起按新配置生成。避免「改了 N 就把今天的时刻重排」的不可预期行为（列入开放问题 Q4）。
- **策略 fixed↔random 切换**：同上，当日 `left` 用完即切换，游标结构无感知。
- **补发不快进**（口径 2）：起始日早于今天时，游标逐槽推进，历史日/当日已过时刻的槽位照样逐个分配、按原时间提交，由 WP 立即发布。绝不「跳到今天」。UI 提示见 §3.6。

### 3.3 槽位分配算法（`nextScheduleSlot`）

`schedule.mjs` 新增核心函数，`nextScheduleDate` 保留为兼容薄壳：

```js
// 新增：返回 { date, warnings }；warnings 为 string[]（当前实现只有随机截断告警会非空）
// startTime（口径 2 起始时刻）：仅 strategy=null 的 v1 初始化分支消费（首篇=日期+时刻）；fixed/random 忽略；
//   start 留空且 startTime 非空 → throw 中文提示且不写 kv（评审 v3 防御：配置层已拒绝该组合，此处兜手工改库）
export function nextScheduleSlot({ scope, start, startTime, strategy, rng } = {})
// 兼容薄壳（现有测试与潜在外部调用零破坏）：等价 nextScheduleSlot({scope, start, startTime}).date
export function nextScheduleDate({ scope, start, startTime } = {})
```

伪代码（v2 路径；strategy=null 时整体等价现有 v1 实现 schedule.mjs:105-118，仅初始化分支按上表扩展 startTime）：

```
读 kv → 按上表分派/迁移/初始化，得 cursor {day, left, last}（或 v1 状态）
若 left 为空：                       # 当日耗尽（含迁移后首耗尽）
    day = shiftDays(day, 1)          # 与现状 shiftDays 同一口径（schedule.mjs:80-84，跨月/年由 Date 自算）
    left = 生成日计划(day, strategy)  # fixed / random，见下
    落 kv
slot = left.shift()                  # 本篇槽位
last = slot
落 kv { at: Date.now(), v: 2, day, left, last }
return { date: slot, warnings }

生成日计划(day, strategy):
  fixed:  for i in 0..perDay-1: times[i % times.length] → `${day}T${HH}:${MM}:00`   # 列表序循环复用（口径 4）
  random: universe = fromMin..toMin 全部分钟（容量 = toMin-fromMin+1，闭区间）
          k = min(perDay, universe.length)
          取 k 个互不重复分钟：partial Fisher–Yates，随机源 = rng（默认 Math.random，可注入，口径 8）
          升序排列 → `${day}T${HH}:${MM}:00`
          k < perDay 时 warnings.push(`随机时段容量不足：${from}-${to} 共 ${capacity} 分钟，今日仅排出 ${k}/${perDay} 篇（已截断，次日按策略继续）`)
```

要点：

- **不重复性**：random 模式当日分钟点互不重复（口径 4「互不重复的分钟点」）；fixed 模式同日同时刻重复是口径 4「列表内循环复用」的**明确允许结果**（如 N=3、列表 2 项 → 09:00,15:00,09:00）。引擎不变量（口径 7）据此精确表述为：**跨天日期严格递增；同日内按生成序分配、游标绝不回退；fixed 的同日同时刻重复是策略本身允许的形态**。
- `warnings` 每次命中截断的分配都会返回（逐日逐槽都可能带）；调用方自行合并去重（任务链路按 run 内 Set 去重后写事件，见 §3.4）。
- `rng` 参数默认 `Math.random`；单测注入确定性序列（如固定步进 LCG 或逐值数组）即可复现（口径 8）。

### 3.4 两条链路接入

**任务链路（`src/publisher/publish.mjs`）**——改动点在 `publish.mjs:524-534`：

```js
if (scheduleOn) {
  const priorDate = prior?.wpId ? String(prior.date || '') : '';
  if (RE_WP_DATE.test(priorDate)) { date = priorDate; }         // 沿用台账槽位（不变）
  else {
    const slot = nextScheduleSlot({ scope: scheduleScope, start: cfgRaw.wpScheduleStart,
                                    startTime: cfgRaw.wpScheduleStartTime ?? '',
                                    strategy: scheduleStrategyOf(cfgRaw) });
    date = slot.date; assignedDate = date;                       // 见下方「按单元重置」硬性要求
    for (const w of slot.warnings) if (!runWarned.has(w)) { runWarned.add(w); evt(taskId, 'warn', w); }
  }
  u.date = date;
}
```

**`assignedDate` 按单元重置（评审 high：现状悬挂指针缺陷，随本次实现一并修复，硬性要求）**：
`publish.mjs:473` 现把 `assignedDate` 声明在单元循环**外**且成功路径不清空。单元 A 成功分配槽位 S1 后，若单元 B 走「不分配新槽位的失败」——复用台账槽位后 `updatePost` 抛错（publish.mjs:545/:554）或分配前 `ensureCategory`/`ensureTag` 抛错（:460/:467）——catch（:585-587）会拿 A 的 S1 调 `rollbackScheduleDate`：此时游标恰停在 S1+1 天（A 分配后无人再推进），v1 守卫（schedule.mjs:151）**必过** → 游标错误回退，单元 C 再分配又拿到 S1 → 同日期撞期；v2 随机模式下即同日同分钟重复，直接破坏口径 4「互不重复」与口径 7「回滚不撞期」。实现要求：`assignedDate` 改为**循环体内按单元作用域声明**（每个单元独立，成功/失败都随作用域终结），或等效的「成功路径立即置 `''`」——二选一，以用例 43-45 通过为准。本修复对单单元失败场景（tests/unit-schedule.mjs:403-421）行为不变，属纯缺陷修复。

其余要点：

- `scheduleStrategyOf(cfgRaw)` 抛错（坏策略配置）被既有 per-unit try/catch（publish.mjs:580）捕获 → 单元错误 + 中文提示，与现状坏 start 同形。
- 台账槽位复用（`prior.date`）、unchanged/preUnchanged 不占槽、失败归还判据（`assignedDate` 为本轮新分配值）、`ledger.posts[].date` 登记——语义全部保留；唯一的调用方行为变化是上文的按单元重置。
- `report.schedule`（publish.mjs:596-598）**additive** 扩展：`{applied, step, scope, start, mode: strategy?.mode ?? 'daily', perDay: strategy?.perDay ?? 1}`——`step` 字段保留（既有消费方兼容）。
- autoPublish（`src/publisher/autoPublish.mjs`）经 `publishTask` 透传 cfgRaw（autoPublish.mjs:87），策略自动生效于任务完成钩子，**无需改动该文件**。

**助手链路（`src/server/routes/wp.routes.mjs`）**——改动点在 `resolveAssistantDate`（:155-163）与 `/api/wp/publish` handler（:316-341）：

```js
export function resolveAssistantDate(body = {}, cfg = {}, frontMatter = {}) {
  // …显式 date 优先、effectiveStatus 判定，全部不变…
  const slot = nextScheduleSlot({ scope: assistantScopeFor(cfg), start: cfg.wpScheduleStart,
                                  startTime: cfg.wpScheduleStartTime ?? '',
                                  strategy: scheduleStrategyOf(cfg) });
  return { date: slot.date, allocated: true, warnings: slot.warnings };  // warnings 为 additive 字段
}
```

- 返回值新增 `warnings`（多数调用为 `[]`）。既有单测按字段解构断言 `d1.date / d1.allocated`（tests/unit-schedule.mjs:299-323），additive 键不破坏。
- handler 内截断告警落点：助手链路无 taskId，`appendEvents` 不收（store.mjs:445），因此 **`log.warn(...)`（服务端日志）+ HTTP 响应透出**：响应已带 `warnings` 字段（wp.routes.mjs:341，来自 publishMarkdown），与排程告警合并（排程告警文案带「排程」前缀避免混淆）。口径 4 的「写告警事件」在助手侧受事件表结构限制，按最接近方式落地，列入开放问题 Q6。
- 失败归还：`allocated === true` 才调 `rollbackScheduleDate`（wp.routes.mjs:335-337）——判据与现状一致，显式 date（含 front-matter date）永不归还的 MUST-FIX 回归保护原样保留（tests/unit-schedule.mjs:423-523 已冻结）。

### 3.5 失败回滚语义（v2）

`rollbackScheduleDate({scope, date})` **签名不变**，内部按游标形态分派：

- v1 游标：现有守卫逐字节保留（`next === 本篇+SCHEDULE_STEP_DAYS天`，schedule.mjs:151）。
- v2 游标守卫：`cur.last === date && datePart(date) === cur.day` 才归还——把 `date` unshift 回 `left` 头部，`last` 置为归还后状态（`left` 头部即本篇，无需另记前值）。守卫含义与 v1 同构：**只有当本篇是「最近一次分配」时才归还**；若后续已有分配（`last` 已变）则拒绝，宁跳日不撞期（口径 7，与 schedule.mjs:122-134 的保守语义一脉相承）。
- 已知边界（fixed 循环复用模式下）：同日两个相同时刻的槽位先后分配后，先分配方的回滚请求可能因 `last` 字符串相等被误判通过——后果是当日多出一个与已分配槽位同时刻的槽位，而「同日同时刻」在 fixed 循环复用下本就是口径允许形态，观察结果与循环复用一致，不破坏跨天单调。若实现阶段要求绝对精确，可引入分配序号 token（见裁量点 D2）。
- 调用方义务（评审 high 后收紧）：① 只对「本轮从 nextScheduleSlot 新分配的槽位」回滚（`assignedDate` / `allocated` 判据，schedule.mjs:129-134 与 wp.routes.mjs:145-150 的注释契约原样有效）；② **publish.mjs 的 `assignedDate` 必须按单元重置**（§3.4）——悬挂指针场景下 v1/v2 守卫都兜不住：守卫只看游标（「游标恰为本篇+步长」/「last===date」），无法分辨 date 属于哪个单元的分配，调用方作用域纪律是唯一防线。

### 3.6 UI（`public/admin.html`）

**参数中枢「WordPress 发布」卡片**——插入位置：现有「递增排程起始日期」字段（admin.html:544-546）之后（起始时刻输入紧随日期，同行或下一行均可）：

1. 「定时发布策略」下拉 `#cfg_wpScheduleMode`：`每日一篇（现状）` / `定点时刻` / `随机时段`，默认「每日一篇」。
2. 「起始时刻」`<input type="time">` `#cfg_wpScheduleStartTime`（口径 2「可选起始时刻」）。hint：「仅『每日一篇』模式生效：首篇 = 起始日期 + 该时刻，之后每日同刻顺延；留空 = 00:00（与现状一致）。需与起始日期配套：起始日期留空（立即发布）时填写本项会被拒绝。定点/随机模式下不生效（当日时刻由策略决定）。」
3. 「每天篇数」数字输入 `#cfg_wpSchedulePerDay`（min=1，mode!=off 时显示）。
4. 「定点时刻列表」文本输入 `#cfg_wpScheduleFixedTimes`（placeholder `09:00,15:00`；mode=fixed 时显示）。
5. 「随机时段」两个 `<input type="time">` `#cfg_wpScheduleRandomFrom` / `#cfg_wpScheduleRandomTo`（mode=random 时显示）。
6. 动态显隐：mode change 切换 2-5 中除起始时刻外各组区块的 display（起始时刻恒显，沿用卡片内现有 `.row`/`.hint` 结构与样式类）。
7. **起始日期 hint 整句重写（评审 medium：不得只追加）**——admin.html:546 既有文案「…填写后首篇用该日期 00:00，之后每篇顺延一天…」与 fixed/random（首篇非 00:00、非每日一篇）直接矛盾，参数中枢提示与实际行为冲突。替换为模式无关静态文案：
   「仅「新文章默认状态=直接发布」时生效：留空=立即发布。填写后从该日期起按上方「定时发布策略」生成槽位（每日一篇=该日起每日一篇，时刻按起始时刻、默认 00:00；定点/随机=按策略时刻生成）。起始日期早于今天时，已过期槽位按原时间提交并由 WordPress 立即发布（补发），不会静默跳过。批量任务与发布助手各自独立计数，重启不归零。」
   选静态文案而非 JS 动态切换的理由：一处文案覆盖三种模式，避免 hint 与下拉状态失同步；模式细节由各控件自身 hint 承担。守卫断言见 §四 50（断言旧句「之后每篇顺延一天」不再出现）。
8. 其余提示文案（不变于 v1 设计）：
   - 定点 hint：「每天按篇数依次取用时刻，篇数多于时刻数时在列表内循环复用（如列表 09:00,15:00、每天 3 篇 → 09:00、15:00、09:00）。」
   - 随机 hint：「每天在时段内随机取 N 个互不重复的分钟点、升序分配；时段分钟数不足 N 时按容量截断并记录告警。」
   - 策略 hint：「策略为全局配置：批量任务发布与发布助手共用同一份策略，但各自独立计数（沿用现有 scope 隔离）；重启续增。」

**配置回填/保存**：`loadConfig`（admin.html:1200-1202 处）按 `??` 语义补全部 **6 个新键**（mode/startTime/perDay/fixedTimes/randomFrom/randomTo；`allowEmpty:true` 的字符串必须 `??` 回填，参考 :1201-1202 既有注释约定）；`saveConfig` payload（:1365-1366 处）分两类提交（评审 v3，防止 400 陷阱）：

- **5 个 allowEmpty 字符串键恒提交**：`wpScheduleMode`/`wpScheduleStartTime`/`wpScheduleFixedTimes`/`wpScheduleRandomFrom`/`wpScheduleRandomTo`——空串是合法值（清空/未配置），照常提交。
- **`wpSchedulePerDay`（int）沿用「留空不提交」惯例**：对齐 admin.html:1324-1336 的 mustNums/tunableNums 既有口径——注释原文「四个必传数值字段与 tunableNums 统一口径：留空 = 不提交该键。原实现 Number('')=0 必传，清空任一项即触发后端 SCHEMA 下限拒绝…整卡 400」。若照「恒提交」实现，用户清空篇数输入 → `Number('')=0` → configStore.mjs:333-338 的 `min:1` 拒为 400「wpSchedulePerDay 不能小于 1」。实现：输入非空且为合法数才写入 payload，留空即不提交该键（后端保留存量值）。

守卫断言见 §四 46-48（48 已按此收窄）。

**发布助手排程提示**：admin.html:927 的 hint 更新为：「留空：状态选『直接发布』时按『参数中心 · WordPress 发布』的定时发布策略自动分配（默认每日一篇；配置定点/随机策略后按策略排布，重启续增）。填写：把本篇固定为精确时间（覆盖排程，仅本篇生效）。」文案原样保留「覆盖排程」语义。

### 3.7 发布机制与常驻定时器

零改动确认（口径 5）：本设计不引入任何 `setTimeout`/`setInterval`/cron；date 仍由 `wpPublishFlow.publishMarkdown`（助手）与 `wpClient.createPost/updatePost`（任务）经 `status=publish + date` 提交，未来时间由 WP 转 future、wp-cron 到点发布。

---

## 四、测试计划

**新文件 `tests/unit-schedule-strategy.mjs`**（离线：`store.setDbPath(':memory:')` + mock WP，与 tests/unit-schedule.mjs 同口径），并在 `package.json` `test:unit` 链登记。**评审 high 修正：既有 `tests/unit-schedule.mjs` 当前未被任何 npm script 登记**（本会话 `grep -rn "unit-schedule" package.json tests/e2e-gate.mjs run.mjs` 输出为空）——「现状回归门禁」必须登记才可执行，故 test:unit 链同时补登两者：

```json
"test:unit": "node tests/unit-httpinfra.mjs && node tests/unit-naming.mjs && node tests/unit-schedule.mjs && node tests/unit-schedule-strategy.mjs"
```

UI 静态契约断言也放在本文件内（沿用 tests/unit-wp-assistant.mjs:341-417 的惯例：`readFileSync` admin.html + 字符串断言 + grabFn 抠内联函数打桩执行），理由：`tests/unit-cfg-layout.mjs` 同类静态断言文件本身未被任何 script 登记，本设计不再新增一个「写了没人跑」的文件。既有 `tests/unit-schedule.mjs` 必须继续全绿（现在它真的会被跑）。

用例名（按节）：

*schedule.mjs 槽位分配*
1. 定点 N=1 单时刻：首日取该时刻，次日 +1 天
2. 定点 N=3 列表 2 项：循环复用（09:00,15:00,09:00），次日重新从列表头取用
3. 定点列表顺序保留：输入 `15:00,09:00` 按输入序分配
4. 定点 N=列表长度：恰好无循环
5. 随机固定 rng：N 个互不重复分钟点、升序、全部落在窗口内（确定性断言）
6. 随机 N=容量：取满全窗口、升序
7. 随机 N>容量：截断为容量个 + warnings 非空且含「容量」文案
8. 随机跨天：次日重新抽取（同 rng 注入序列下逐日可复现）
9. v2 游标落 kv 形态断言：`{at,v:2,day,left,last}`；连续调用跨请求续增
10. v1→v2 迁移：旧 `{at,next}` + 策略开启 → 首 slot 恰为旧 next 原值，随后从次日起按策略
11. v2→v1 降级：v2 游标 + strategy=null → 取 `left[0]` 作 next，之后每日一篇
12. 跨天推进边界：月末（01-31→02-01）、年末（12-31→01-01）
13. 坏数据自愈：v2 记录缺 `left`/`day` 形态坏 → 按 start 重新初始化
14. start 早于当前：槽位逐个按原时间分配，不快进到今天
15. 非法策略配置：fixed 无时刻 / random from>=to / 时刻越界（25:00）→ 中文报错且不写 kv

*回滚*
16. v2 回滚成功：last===date 且同日 → 归还（left 头部插回），重试复用同一槽位不跳日
17. v2 回滚拒绝：last 不匹配（后续已有分配）→ 不归还，游标不变
18. v2 回滚拒绝：date 不属于 cur.day（跨日）→ 不归还
19. 已归还槽位不重复归还

*publish.mjs 接入（任务链路）*
20. 批量 N>1：一次发布 5 章 → createPost 的 date 呈现同日多槽 + 跨日单调
21. 随机截断 → 任务事件出现 `warn`（appendEvents 断言）且 run 内同文案去重
22. 失败回滚 v2：首章失败 → 槽位归还 → 重试复用（对照 unit-schedule.mjs:403-421 同形）
23. 台账槽位复用不受策略影响（内容变更走 update 复用 prior.date）
24. 报告 `schedule.mode/perDay` additive 字段；strategy=off 时 mode='daily'

*助手链路*
25. resolveAssistantDate fixed/random 策略生效 + `allocated:true` 语义不变
26. 显式 date / front-matter date 仍覆盖策略且不占槽（回归：不回归 MUST-FIX）
27. handler 集成：策略槽位发布失败 → 归还；重试不撞期（对照 unit-schedule.mjs:423-523 同形）
28. 截断告警在 HTTP 响应 warnings 透出 + 服务端 log.warn

*configStore 校验（只测拒绝路径，accept 会写盘——与 unit-schedule.mjs:274 同口径）*
29. `wpSchedulePerDay`：0 / 101 / 'abc' → 拒绝
30. mode=fixed 且 fixedTimes 空 → 拒绝；fixedTimes 含重复时刻 → 拒绝；含非法项 `9:0` → 拒绝
31. mode=random 且 from/to 空 → 拒绝；from>=to → 拒绝；非法形态 → 拒绝
32. mode=off 时其余键留空合法（不强制清空）
33. resetConfig 后 6 键回 DEFAULTS（mode='off'、startTime=''）

*起始时刻（口径 2 补设计）*
34. off 模式 + `wpScheduleStartTime='09:30'` + start → 首篇 = 日期 09:30:00，之后每日同刻 +1 天
35. off 模式 + 起始时刻留空 → 首篇 00:00（与现状逐字节一致，unit-schedule.mjs:132 冻结断言不破）
36. fixed/random 模式忽略起始时刻：配置 09:30 后首日计划仍由模式生成（fixed 09:00/15:00、random 窗口内分钟点）
37. 起始时刻非法（25:00）→ configStore 400 且文案为该键专属 patternMsg（不含「YYYY-MM-DD」字样）

*patternMsg 专属文案（评审 medium）*
38. `wpScheduleFixedTimes` 形态错（'9:0'）→ 400 文案含「时刻列表」字样、不含「YYYY-MM-DD」
39. `wpScheduleStart` 文案回归：仍含 'YYYY-MM-DD' 且含 '立即发布'（unit-schedule.mjs:278 冻结断言不破）

*跨字段块合并读取（评审 medium）*
40. 存量 mode=fixed + 已有合法时刻，本批仅改 perDay → 保存成功不误伤（400）
41. 本批 mode off→fixed 且存量 fixedTimes 为空 → 400（时刻缺失被拒）
42. 本批 mode off→fixed 且本批同时给合法时刻 → 保存成功

*assignedDate 按单元重置（评审 high：现状缺陷回归，publish.mjs 多单元场景）*
43. 单元1 成功分配 S1；单元2 复用台账槽位后 updatePost 抛错 → 游标不回退、S1 未被归还；单元3 分配到 S1+1 天（不撞期）
44. 单元1 成功；单元2 分配前失败（ensureCategory 抛错）→ 同 43 断言
45. 单单元失败归还场景（unit-schedule.mjs:403-421 同形）行为不变（修复不改变既有语义）

*UI 静态契约（评审 medium：沿用 unit-wp-assistant.mjs §14 的 readFileSync+字符串断言风格，置于本文件）*
46. 六个控件 id 存在且与后端键一一对应：`#cfg_wpScheduleMode` / `#cfg_wpScheduleStartTime` / `#cfg_wpSchedulePerDay` / `#cfg_wpScheduleFixedTimes` / `#cfg_wpScheduleRandomFrom` / `#cfg_wpScheduleRandomTo`
47. loadConfig 回填含 `c.wpScheduleStartTime ?? ''` 等 `??` 语义锚点（allowEmpty 字符串键不得用 `||` 回填）
48. saveConfig payload 提交口径（评审 v3 收窄）：5 个 allowEmpty 字符串键（mode/startTime/fixedTimes/randomFrom/randomTo）恒提交；`wpSchedulePerDay` 仅在输入非空且为合法数时出现在 payload——**留空不提交**（对齐 mustNums/tunableNums 惯例，admin.html:1324-1336；恒提交会让 `Number('')=0` 撞 min:1 的 400）
49. mode 切换显隐逻辑存在（change 监听/分支引用 fixed、random、perDay 区块）
50. 起始日期 hint 已整句重写：不含旧句「之后每篇顺延一天」，含「补发」与「定时发布策略」关键词
51. 助手 `wpa_date` hint（admin.html:927）含「定时发布策略」

*登记可执行性（评审 high）*
52. `npm run test:unit` 实跑通过且链中含 `unit-schedule.mjs` 与 `unit-schedule-strategy.mjs`（静态断言 package.json 文本 + 实跑双重验证）

*off+startTime 配套语义（评审 v3：off+startTime 是「已配置」状态、配套校验、引擎防御）*
53. mode=off + startTime 非空 + start 非空 → 保存成功；首篇=起始日期+该时刻、每日同刻顺延（「已配置起始时刻」成分生效，偏离 00:00 是显式选择）
54. mode=off + startTime 非空 + start 留空 → configStore 400（文案含「起始时刻仅在已填写起始日期时生效」）
55. 引擎防御：手工构造 cfgRaw（start=''、startTime='09:30'，绕过配置层）直调 nextScheduleSlot → throw 中文提示且不写 kv（与非法 start 同形，宁响勿哑）
56. UI 断言：起始时刻 hint 含「起始日期留空」拒绝提示；saveConfig 中 wpSchedulePerDay 的写入位于「输入非空」条件分支内（静态断言防回归为恒提交）

**验证命令**（改动面为发布/排程链路，按 AGENTS.md「改动面决定跑哪条」）：

```bash
npm run test:unit          # 链式：含补登的 unit-schedule.mjs + 新登记的 unit-schedule-strategy.mjs（见上）
npm run test:publisher     # 任务链路回归
npm run test:wp-assistant  # 助手链路回归
npm run test               # 冒烟（收尾全量确认）
```

---

## 五、改动文件清单

| 文件 | 改动 |
|---|---|
| `src/publisher/schedule.mjs` | 新增 `nextScheduleSlot`、`scheduleStrategyOf`；v2 游标读写/迁移/降级；`initialNext` 扩展 startTime（off 模式首篇=日期+时刻，留空=00:00 现状）；`rollbackScheduleDate` 分派 v2 守卫；`nextScheduleDate` 改为兼容薄壳；文件头契约注释同步 |
| `src/publisher/publish.mjs` | `publish.mjs:524-534` 调用点改用 `nextScheduleSlot`（传 startTime）+ warnings→evt（run 内去重）；**`assignedDate`（:473）改为循环体内按单元作用域声明或成功即置 ''——现状悬挂指针缺陷修复（评审 high，硬性要求见 §3.4）**；`report.schedule` additive 扩展 mode/perDay；顶部 import 调整 |
| `src/server/routes/wp.routes.mjs` | `resolveAssistantDate` 注入 strategy、传 startTime、返回值 additive `warnings`；handler 内 log.warn + 响应 warnings 合并；失败归还判据（`allocated`）不变 |
| `src/config/configStore.mjs` | DEFAULTS **6 键**（含 `wpScheduleStartTime`）+ SCHEMA **6 键** + SCHEMA 新增可选 `patternMsg` 字段（:350 硬编码文案保持为新键未配置时的默认）+ setConfig 跨字段校验块（**读合并快照 next**，adminPassword 特例块同层；含 **startTime↔start 配套拒绝**与「mode=off 且 startTime 空=未配置策略」判定所依赖的语义） |
| `public/admin.html` | 参数中枢卡片策略表单（含 `#cfg_wpScheduleStartTime` 起始时刻）+ 显隐 + 回填/保存（**5 个字符串键恒提交、`wpSchedulePerDay` 留空不提交**——对齐 admin.html:1324-1336 mustNums 惯例，防 `Number('')=0` 撞 min:1 的 400）；**起始日期 hint（:546）整句重写为模式无关文案（去掉写死的「首篇用该日期 00:00，之后每篇顺延一天」）+ 补发提示**；起始时刻 hint 注明配套规则；助手 `wpa_date` hint 更新（:927） |
| `package.json` | `test:unit` 链**补登 `tests/unit-schedule.mjs`**（现状未被任何 script 登记，grep 已验证）+ 新登记 `tests/unit-schedule-strategy.mjs` |
| `tests/unit-schedule-strategy.mjs` | 新建（用例 1-56 见 §四，含 UI 静态契约断言与 off+startTime 配套用例） |
| `tests/unit-schedule.mjs` | **不改动**，但经补登成为可执行回归门禁；若薄壳改造导致个别断言形态受影响，只允许最小适配并在提交说明中列明 |

事实备注（不属本次改动）：`tests/unit-cfg-layout.mjs` 同样未被任何 npm script 登记（现状如此）；本设计的 UI 断言已放进会被 `test:unit` 执行的 `tests/unit-schedule-strategy.mjs`，避免再造一个「写了没人跑」的文件。是否顺带登记 unit-cfg-layout 由实现者顺手决定，不作为本任务门禁。

不改：`autoPublish.mjs`（经 publishTask 透传自动生效）、`wpPublishFlow.mjs`、`wpClient.mjs`、`.env.example`（策略属配置中心键，非环境变量，与 wpScheduleStart 同类）。

---

## 六、开放问题与留给实现阶段的裁量点

**开放问题（口径未覆盖，实现前建议向用户确认；默认按我标注的最合理口径落地）**

- **Q1 策略开启 + wpScheduleStart 为空**：口径 6 只定义了「未配置策略时」沿用现状。策略开启且起始日留空时，本设计定为「起始日=今天，当日计划照常生成，已过时刻槽位按口径 2 补发」。若用户预期「留空=立即逐篇发布、不走策略」，需改 `scheduleStrategyOf` 对空 start 的处理。
- **Q2 fixed 列表重复时刻**：本设计选择**拒绝**（报错列出重复项）而非静默去重。理由见 §3.1。若用户更希望宽容去重，改为「去重保序、首现保留」即可（一处校验代码）。
- **Q3 wpSchedulePerDay 上限 100**：口径只说正整数。100 为防误配的合理性边界；若用户有更大排量需求，调大 max 或去掉上限（fixed 模式下大 N 只是循环列表，random 受窗口容量自然截断，均安全）。
- **Q4 当日剩余槽位在配置变更后是否重排**：本设计定「当日用旧配置用完，次日生效」（§3.2）。若用户期望「改配置立即重排今天剩余槽位」，需在配置保存钩子里重建当日 `left`（有撞期风险：旧 left 已分配部分无法撤销）。
- **Q5 随机窗口端点包含性**：本设计按闭区间（容量 = toMin−fromMin+1）。09:00–18:00 容量 541 分钟。
- **Q6 助手链路截断告警的「事件」形态**：`task_events` 表不收无 taskId 事件（store.mjs:445），助手侧告警以「服务端日志 + HTTP 响应 warnings」落地。若必须入库，需为助手定义一个哨兵 taskId（如 `__assistant__`），但这会污染任务列表 UI，不建议。
- **Q7 起始时刻（wpScheduleStartTime）在 fixed/random 模式下的语义（评审 high 补设计后的遗留口径点）**：口径 2 只定义了「开始时间=起始日期+可选起始时刻」，未说明该时刻在定点/随机模式下的作用。本设计定为【**仅 off（每日一篇）模式消费**：首篇=起始日期+该时刻、之后每日同刻顺延，留空=00:00 与现状一致；fixed/random 日计划时刻完全由模式生成、忽略该键（UI hint 注明「不生效」）】。off 模式下的两个边界已在 v3 写死、不再开放：①「未配置新策略」= mode=off 且 startTime 空（口径 6 适用条件，§3.1 mode 行）；② startTime 必须与 start 配套，start 留空时填 startTime 被 400 拒绝、引擎侧防御 throw（无静默忽略路径）。仍开放的部分：若用户预期起始时刻作为 fixed/random 首日计划的**最早时刻下限**（早于它的槽位剔除或顺延到该时刻），与口径 2「不做静默截断、已过期槽位按原时间补发」存在张力，必须由用户拍板后再改。

**实现裁量点（实现者可自行决定，不必再确认）**

- **D1 日计划数据结构**：`left` 存生成序槽位串（本设计推荐）或 v2 额外存 `planIdx` 确定性重算 fixed——二选一，接口与测试断言不变即可。推荐前者（两模式统一、随机模式必须如此）。
- **D2 回滚守卫强化**：v2 守卫按本设计用 `last === date && 同日`（无 token，签名与两条链路的 `assignedDate`/`allocated` 现有线程完全兼容）；若实现中发现 fixed 循环复用的同日同时刻误判窗口不可接受，可升级为「分配序号 token」（`nextScheduleSlot` 返回 `seq`，`resolveAssistantDate` additive 透传，`rollbackScheduleDate` 增加可选 `token` 参数）——注意 additive，不破坏既有断言。
- **D3 截断告警去重粒度**：任务链路 run 内按文案 Set 去重（本设计）；也可改为逐槽都写事件（更吵但更全）。
- **D4 dryRun 报告的排程说明**：试运行 `schedule.reason`（publish.mjs:447）可顺带展示「将按定点 09:00/15:00 每天 3 篇排布」的预览文案（nice-to-have，不影响门禁）。
- **D5 `formatWpDate`/`parseWpDate` 复用**：日计划生成的时刻拼接可直接复用这两个内部函数（模块内私有），也可独立拼串；以单测断言（用例 1/5/6）通过为准。

---

## 七、与现有约定的一致性自查

- kv 游标键与 scope 前缀不变（`wp:schedule:<scope>`，schedule.mjs:40；`task:<taskId>`/`assistant` 隔离口径 schedule.mjs:21-32 原样）。
- `RE_WP_DATE` 本地墙钟秒级串口径不变（schedule.mjs:39；wp.routes.mjs:106 同名正则同口径）。
- 「台账槽位复用、unchanged 不占槽、显式 date 不占槽不归还」等既有不变量全部保留；本次扩展「一天多个槽位」的生成规则，分配/回滚的函数签名形状不变——**唯一的调用方行为变化是 `assignedDate` 按单元重置（§3.4），这是评审确认的现状缺陷修复**：单单元成功/失败场景行为不变（仅消除多单元场景的错误回滚），tests/unit-schedule.mjs 现有断言不受影响。
- `patternMsg` 为 SCHEMA additive 可选字段：`wpScheduleStart` 不配置 → pattern 文案逐字节不变（unit-schedule.mjs:278 冻结断言不破）；跨字段块读合并快照 `next`，存量配置+增量修改不误伤。
- 起始时刻默认空 → off 模式未配置时首篇仍为 00:00，逐字节现状（口径 6）；起始日期 hint（admin.html:546）重写后旧句「之后每篇顺延一天」不再出现，参数中枢提示与三种模式行为一致。
- off+startTime 组合无静默路径（评审 v3）：「未配置策略」判定写死为 mode=off 且 startTime 空；startTime 非空但 start 留空在配置层 400、引擎层 throw（宁响勿哑）；`wpSchedulePerDay` 沿用数值键「留空不提交」惯例（admin.html:1324-1336），清空篇数不再触发 `Number('')=0` 撞 min:1 的 400。
- 中文错误提示、宁响勿哑（坏配置 throw 不静默降级）与 schedule.mjs:71 既有风格一致。
- 零新增依赖（partial Fisher–Yates 与 LCG 均为十几行纯函数）；中文注释按项目惯例补齐。
