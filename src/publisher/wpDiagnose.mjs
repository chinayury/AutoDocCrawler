// WordPress 发布错误的中文诊断（发布报告/管理后台复用；零依赖）
// - explainWpError：把 HTTP 状态码、网络错误码、超时消息翻译成「标题 + 现象 + 下一步动作」，
//   文案面向使用者而非开发者，口径参照《WordPress 发布机制详解》第七章的排查表
// - maskSecret：日志/测试输出脱敏。应用密码一旦出现在日志或报错截图里就等于泄露，
//   凡是把凭据带进可展示文本的地方都应先过这一层
// 说明：这里只做「翻译」，不判断错误是否可重试——重试口径由 wpClient.raw 统一掌握，
// 两处各说一套会让调用方无所适从

// 网络层错误码 → 中文。这些错误没有 HTTP 状态，但修复动作最具体，故优先于状态码分支
const NETWORK_HINTS = {
  ENOTFOUND: {
    title: '域名解析失败（ENOTFOUND）',
    detail: '无法把站点域名解析成 IP，请求根本没有到达服务器。',
    hint: '检查站点地址拼写与 DNS 设置；内网站点确认本机能解析该域名（可先 ping 或 nslookup）。',
  },
  EAI_AGAIN: {
    title: 'DNS 查询暂时失败（EAI_AGAIN）',
    detail: 'DNS 服务器暂时不可用或响应超时，通常是本机网络抖动。',
    hint: '稍后重试；反复出现时更换 DNS 服务器或检查 VPN/代理。',
  },
  ECONNREFUSED: {
    title: '连接被拒绝（ECONNREFUSED）',
    detail: '目标主机可达，但对应端口没有服务在监听或被防火墙拒绝。',
    hint: '确认协议与端口（http 通常是 80、https 是 443）、站点服务是否运行、防火墙/安全组是否放行。',
  },
  ECONNRESET: {
    title: '连接被重置（ECONNRESET）',
    detail: '连接建立后被对端或中间设备强制断开，常见于 WAF/代理掐断或长连接被回收。',
    hint: '重试一次；若稳定复现，检查站点 WAF、CDN 与反向代理的超时设置。',
  },
  ETIMEDOUT: {
    title: '连接超时（ETIMEDOUT）',
    detail: '在超时时间内没有完成 TCP 连接或读取响应。',
    hint: '检查网络与站点负载；大文章/大图片处理慢时把客户端超时调到 90~120 秒。',
  },
};

// TLS 证书类错误码：Node 与 OpenSSL 的命名不完全一致，常见几种都收进来
const TLS_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_PACKET_LENGTH_MISMATCH',
  'EPROTO',
]);

function explainTls(code) {
  const map = {
    CERT_HAS_EXPIRED: ['站点 HTTPS 证书已过期', '证书过期后客户端会直接拒绝握手。', '联系站点管理员续期证书，或临时改用 http 地址（仅限内网调试）。'],
    DEPTH_ZERO_SELF_SIGNED_CERT: ['站点使用了自签名证书', '自签名证书不在系统信任链里，握手被拒绝。', '让管理员换成正式证书；内网确需自签时把 CA 加入本机信任库，不要关闭证书校验。'],
    SELF_SIGNED_CERT_IN_CHAIN: ['证书链含自签名证书', '证书链中间存在不受信任的自签证书。', '让管理员补全证书链（fullchain），或把内部 CA 加入信任库。'],
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: ['证书链不完整', '服务器只下发了站点证书，缺少中间证书，客户端无法验证。', '让管理员在 Web 服务器配置 fullchain 证书链。'],
    ERR_TLS_CERT_ALTNAME_INVALID: ['证书与站点域名不匹配', '证书签发的域名和实际访问的域名不一致。', '核对站点地址是否用了别名/临时域名，或改用证书覆盖的域名。'],
    ERR_SSL_WRONG_VERSION_NUMBER: ['HTTPS 协议不匹配', '当前地址的端口上跑的可能不是 HTTPS 服务。', '确认站点地址是 https:// 且端口正确（通常 443），不要把 http 端口写成 https。'],
    ERR_SSL_PACKET_LENGTH_MISMATCH: ['HTTPS 握手异常', '对端返回的不是 TLS 数据，常见于地址/端口写错或代理拦截。', '核对协议与端口，排查中间代理。'],
    EPROTO: ['TLS 协议错误', '握手阶段协商失败，常见于协议/端口不匹配或中间设备干扰。', '核对站点地址协议与端口；用浏览器直接访问同一地址验证证书是否正常。'],
  };
  const [title, detail, hint] = map[code] || ['TLS 证书校验失败', 'HTTPS 握手时证书校验没有通过。', '用浏览器打开站点确认证书是否正常，再按提示修正证书或域名。'];
  return { title, detail, hint };
}

// 原始错误文本截断：WP 的 HTML 错误页可能带上整页标签，全塞进报告会把其他信息挤掉
const clip = (s, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);

function readErr(err) {
  const status = Number(err?.status);
  return {
    status: Number.isFinite(status) ? status : 0,
    code: typeof err === 'string' ? '' : String(err?.code || ''),
    message: typeof err === 'string' ? err.trim() : String(err?.message || '').trim(),
    stage: typeof err === 'string' ? '' : String(err?.stage || ''),
  };
}

/**
 * 把发布链路错误翻译成中文诊断。
 * @param {Error|object|string} err WpError/Node 网络错误/任意异常
 * @returns {{title: string, detail: string, hint: string}}
 */
export function explainWpError(err) {
  const { status, code, message, stage } = readErr(err);
  // 原始信息附在 detail 末尾：翻译后的文案负责「看懂」，原始信息负责「对日志」
  const origin = [status ? `HTTP ${status}` : '', code ? `code=${code}` : '', clip(message)]
    .filter(Boolean).join('；');
  const withOrigin = (detail) => (origin ? `${detail}（原始错误：${origin}）` : detail);

  if (NETWORK_HINTS[code]) return { ...NETWORK_HINTS[code], detail: withOrigin(NETWORK_HINTS[code].detail) };

  // 代码不在 map 里但消息里带着关键字（部分代理/运行时会把它包一层再抛）
  const netByMsg = Object.keys(NETWORK_HINTS).find(k => code !== k && message.includes(k));
  if (netByMsg) return { ...NETWORK_HINTS[netByMsg], detail: withOrigin(NETWORK_HINTS[netByMsg].detail) };

  if (TLS_CODES.has(code) || /self.signed certificate|certificate has expired|unable to verify the first certificate/i.test(message)) {
    const t = explainTls(TLS_CODES.has(code) ? code : '');
    return { ...t, detail: withOrigin(t.detail) };
  }

  // 超时：raw() 内部把 req 'timeout' 统一抛成「请求超时（>Nms）」，ETIMEDOUT 也已被上面的 NETWORK_HINTS 覆盖
  if (/请求超时/.test(message) || /socket hang up/i.test(message)) {
    return {
      title: '请求超时',
      detail: withOrigin('在限定时间内没有拿到响应，请求可能已在服务器端继续执行（大文章或图片处理较慢时尤其明显）。'),
      hint: '适当调大超时（建议 90~120 秒）后重试；创建文章超时不要立刻重建，先用 slug/标题查重避免重复发文。',
    };
  }

  // probe() 已把两步探测的失败分类，stage 比状态码更贴近真实原因（例如安全插件让 /wp-json/ 也返回 401）
  if (stage === 'rest') {
    return {
      title: 'REST API 无法访问',
      detail: withOrigin('站点根路径 /wp-json/ 请求失败，请求还没走到具体接口。'),
      hint: '确认站点地址指向 WordPress 根目录（不是 /wp-admin）；检查是否安装 Disable REST API 类插件或被 WAF/安全插件拦截。',
    };
  }
  if (stage === 'auth') {
    return {
      title: '认证失败',
      detail: withOrigin('REST API 可访问，但当前凭据没能通过认证。'),
      hint: '用户名填登录名（不是邮箱）；到 后台→用户→资料→应用密码 重新生成，粘贴时不要带空格；确认账号具备发文权限。',
    };
  }

  if (code === 'rest_term_invalid') {
    return {
      title: '分类/标签 ID 不存在',
      detail: withOrigin('提交的 category/tag ID 在站点上找不到，通常是站点重建或跨站迁移后 ID 变化。'),
      hint: '先拉取分类/标签列表确认实际 ID，或改为按名称自动创建后再发布。',
    };
  }

  if (status === 400) {
    return {
      title: '请求参数有误（400）',
      detail: withOrigin('WordPress 拒绝了提交的数据。'),
      hint: '核对定时发布时间格式是否为 YYYY-MM-DDTHH:MM:SS 且晚于当前时间、分类/标签 ID 是否为数字、状态值是否在允许范围内。',
    };
  }
  if (status === 401) {
    return {
      title: '认证失败（401）',
      detail: withOrigin('用户名或应用密码不正确，或站点不接受 Basic Auth。'),
      hint: '用户名填登录名而非邮箱；到 后台→用户→资料→应用密码 重新生成；纯 HTTP 站点需设置 WP_ENVIRONMENT_TYPE=local 才允许应用密码。',
    };
  }
  if (status === 403) {
    return {
      title: '权限不足（403）',
      detail: withOrigin('凭据有效，但当前账号没有执行该操作的权限。'),
      hint: '使用 Editor 或 Administrator 角色账号（需 publish_posts、upload_files 权限），并检查安全插件是否拦截了该 REST 路由。',
    };
  }
  if (status === 404) {
    return {
      title: '接口或资源不存在（404）',
      detail: withOrigin('请求的 REST 路径或文章 ID 在站点上不存在。'),
      hint: '确认站点地址与固定链接设置；检查 REST API 是否被禁用；若是按 ID 更新，先确认文章未被删除。',
    };
  }
  if (status === 413) {
    return {
      title: '请求体过大（413）',
      detail: withOrigin('服务器拒绝了过大的请求体（长文章或大图片）。'),
      hint: '把图片压缩到 2MB 以内、长文分段发布；或让管理员调大 client_max_body_size / upload_max_filesize / post_max_size。',
    };
  }
  if (status === 429) {
    return {
      title: '请求过于频繁（429）',
      detail: withOrigin('触发了站点的速率限制或防火墙规则。'),
      hint: '增大发布间隔（建议 2~5 秒/篇），或把本机 IP 加入安全插件白名单后重试。',
    };
  }
  if (status >= 500) {
    return {
      title: status === 504 ? '网关超时（504）' : `服务器错误（${status}）`,
      detail: withOrigin('站点或反向代理内部出错，常见于对象存储插件处理图片超时、PHP 内存/执行时间不足。'),
      hint: '等几秒重试；大图/长文把超时调到 90~120 秒；持续出现时查看 WordPress debug.log 与主机错误日志。',
    };
  }

  if (status) {
    return {
      title: `HTTP ${status} 请求失败`,
      detail: withOrigin('站点返回了未归类的状态码。'),
      hint: '4xx 先核对参数与权限，5xx 稍后重试；同时查看站点 debug.log 获取更具体的原因。',
    };
  }

  // 兜底：即使认不出类型，也要给出可执行的下一步，而不是只回显一句英文
  return {
    title: '发布失败',
    detail: withOrigin('未能识别的错误类型。'),
    hint: '检查网络连通性与站点地址/凭据；开启 WordPress debug 日志后重试，并保留原始错误信息以便定位。',
  };
}

/**
 * 凭据脱敏：保留首尾各 2 位，长度不足 5 位时全部掩码。
 * 首尾各留 2 位是为了在排错时还能区分「是不是同一串密码」，同时不足以还原。
 * @param {string} s
 * @returns {string}
 */
export function maskSecret(s) {
  const v = String(s ?? '');
  if (v.length < 5) return '***';
  return v.slice(0, 2) + '***' + v.slice(-2);
}
