// 任务参数白名单（F-13 拆分；arch-spec §4.3 L5 入口）
// 系统保留键 forceUrls/forceAll/forceReason/autoTuned 用户面不得注入（白名单外键丢弃，由调用方 log.warn）。
// 注意（finding #58）：browserPoolSize / batchSize / flushIntervalMs 虽在白名单内，但消费方是进程级单例
//（引擎启动参数/EventBuffer 批量落库），任务级传值不会按任务隔离生效——保留是为兼容历史提交不报错，
// 语义上等同全局设置，勿在文档中承诺「每任务独立」。
export const PARAM_NUM = ['concurrency', 'targetConcurrency', 'retries', 'retryBaseMs', 'requestTimeoutMs', 'ratePerMinute', 'rateBurst', 'batchSize', 'flushIntervalMs', 'maxDepth', 'browserPoolSize', 'integrityMaxAgeDays', 'probeCacheTtlMs', 'rearchiveIntervalMs', 'paginationBudget'];
// F-09：任务级 autoTune 开关进入白名单（此前勾选后被静默丢弃，任务实际只按全局 autoTuneEnabled 执行；
// 引擎侧 #autoTune/#resolveParams 的任务级消费点由引擎域联动落地）。
// A4：secretsScan 任务级开关（产物落盘前凭据形态扫描，默认开；误报时可按任务关闭）。
// 发布：autoPublish 任务级开关（完成后自动发布 WordPress；三态优先级同 autoTune——显式 true/false
// 覆盖全局 wpAutoPublish，未设置沿用全局，全局默认 false）。
// B-16②：revalidate（A-17 条件重校验的默认关开关）、rawHtml（A-20 原文存证开关）键名先行加白——
// 键入白无害（引擎消费点由 A 桶联动落地前，仅多透传一个无人读取的布尔字段）。
export const PARAM_BOOL = ['noImages', 'autoTune', 'secretsScan', 'autoPublish', 'revalidate', 'rawHtml', 'nativeMarkdown'];
// robots/sitemap/翻页接线（字符串参数）：robotsMode 任务级三态覆盖全局 robotsMode；sitemapUrl 显式指定
// sitemap 导入源（siteCrawl.plan 消费，仅导入不跟随）。
export const PARAM_STR = ['robotsMode', 'sitemapUrl'];
const ROBOTS_MODES = new Set(['log', 'enforce', 'off']);

// 白名单清洗：白名单外键丢弃不报错（返回 dropped 供调用方告警，兼容既有 log.warn 口径）
// 「0 是合法语义值」的参数（rearchiveIntervalMs：0=不周期；paginationBudget：0=关闭翻页展开；
// B-16① ratePerMinute：0=不限流——audit 域2#7，任务级 0 原被 n>0 门槛静默丢弃+dropped 告警，
// 用户「配了没生效」。全局键名 rateLimitPerMin 的任务级对应键即 ratePerMinute（Params 契约名））
// 不能用统一的 n > 0 门槛——那会把显式的 0 静默丢弃，用户「配了没生效」且 dropped 告警只说键名不说原因。
// 这类键走 n >= 0（负值仍丢弃，交由路由层按文档给 400）；其余键维持 n > 0。
const ZERO_IS_VALID = new Set(['rearchiveIntervalMs', 'paginationBudget', 'ratePerMinute']);
export function sanitizeParams(input) {
  const params = {}; const dropped = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { params, dropped };
  for (const [k, v] of Object.entries(input)) {
    if (PARAM_NUM.includes(k)) {
      const n = Number(v);
      const min = ZERO_IS_VALID.has(k) ? 0 : 1;
      if (Number.isFinite(n) && n >= min) {
        params[k] = n;
        // F-26 预留（arch-spec §6.2）：显式携带的 maxDepth 产生来源标记，下游（采集层 apiClient）以
        // 存在性判断替代「!==5」数值哨兵——用户显式 5 与代码默认 5 不可区分的根因在此消除。
        if (k === 'maxDepth') params.maxDepthExplicit = true;
      } else dropped.push(k);
    } else if (PARAM_BOOL.includes(k)) {
      // P2 修复（2026-10-15 收口三轮）：布尔宽进会把字符串 'false' 转成 true（Boolean('false')===true），
      // 用户的「关图」请求被静默反转。与 legacy jobs 路由的 finding #18 严格口径对齐：仅 true/'true' 为真。
      params[k] = (v === true || v === 'true');
    } else if (PARAM_STR.includes(k)) {
      // 字符串参数（robots/sitemap 接线）：归一后非法值丢弃并告警（与白名单外键同口径，不静默生效）
      const s = String(v ?? '').trim();
      if (k === 'robotsMode') {
        const m = s.toLowerCase();
        if (ROBOTS_MODES.has(m)) params[k] = m; else dropped.push(k);
      } else if (k === 'sitemapUrl') {
        if (/^https?:\/\//i.test(s)) params[k] = s; else dropped.push(k);
      } else dropped.push(k);
    }
    else dropped.push(k);
  }
  return { params, dropped };
}
