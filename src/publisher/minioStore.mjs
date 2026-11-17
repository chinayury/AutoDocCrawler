// MinIO/S3 兼容图床客户端（发布链路；零依赖——node:crypto + node:http(s)）
// - AWS SigV4 path-style 签名（/<bucket>/<key>），us-east-1（MinIO 对非本地区域按 us-east-1 校验）
// - HTTPS 一律强制 TLS1.2 上限：实测 minio.example.com 的 nginx 前端会忽略 Node 默认的 TLS1.3 ClientHello
//   导致握手挂死（见 deploy-tools 侧 minio-upload.ps1 注释）；TLS1.2 为全兼容底线，不做成配置项
// - 幂等上传：PUT 前 HEAD 探测，对象已存在即跳过（发布重跑/多章节同图零重复上传）
// - 对象键：<prefix>/<yyyyMM>/<sha1(内容)>.<ext> —— 内容寻址：同一张图跨任务/跨章节天然去重
import { createHash, createHmac } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { basename, extname } from 'node:path';
import { log } from '../core/log.mjs';
import { WpError } from './wpClient.mjs'; // T20③：畸形 endpoint 中文校验错误与 wpClient 同款（无环：wpClient 不依赖本模块）

const REGION = 'us-east-1';
const SERVICE = 's3';
const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

// 发布图片体积上限：图床对象不是归档产物，超限（如误把视频/大 PDF 塞进 assets）直接拒绝并计入失败
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const CT_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
};

const sha256hex = (b) => createHash('sha256').update(b).digest('hex');
const hmac = (k, d) => createHmac('sha256', k).update(d, 'utf8').digest();

// ListObjectsV2 响应里 <Key> 的 XML 实体回解（MinIO 对 & < > 等 returns 实体形态）
function decodeXmlEntities(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&'); // &amp; 最后回解（避免二次解码吞掉字面 &amp;）
}

// 路径段百分号编码（保留 / 分隔符；桶名/对象键用）
function uriEncodePath(s) {
  const unreserved = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  let out = '';
  const str = String(s);
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (unreserved.includes(c) || c === '/') out += c;
    else for (const byte of Buffer.from(c, 'utf8')) out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

// SigV4 签名（导出仅供单测对已知向量断言）
export function signRequest({ method, endpoint, bucket, key, query = '', body = Buffer.alloc(0), extraHeaders = {}, accessKey, secretKey, amzDate }) {
  const u = new URL(endpoint);
  const hostHeader = u.host; // 含非默认端口
  // T20②：endpoint 的 pathname 前缀（反代子路径部署，如 https://host/minio）并入 canonicalUri，
  // 与 wpClient 的 base 拼接同口径；根路径端点（pathname='/'）前缀为空串，AWS 官方 SigV4 向量不受影响。
  const basePath = u.pathname.replace(/\/+$/, '');
  // 空桶（桶级操作 / 虚拟主机式端点）时路径即 /<key>，否则 path-style /<bucket>/<key>
  const canonicalUri = basePath + (key !== undefined
    ? (bucket ? `/${bucket}/` : '/') + uriEncodePath(key)
    : `/${bucket || ''}/`);
  const payloadHash = sha256hex(body);

  const headers = {
    host: hostHeader,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    ...extraHeaders,
  };
  if (body.length) headers['content-length'] = String(body.length);

  // 键统一小写后排序（extraHeaders 可能带大写）
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = String(v).trim();
  const names = Object.keys(lower).sort();
  const canonicalHeaders = names.map(h => `${h}:${lower[h]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, canonicalUri, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${amzDate.slice(0, 8)}/${REGION}/${SERVICE}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(Buffer.from(canonicalRequest, 'utf8'))].join('\n');
  let k = hmac(Buffer.from('AWS4' + secretKey, 'utf8'), amzDate.slice(0, 8));
  k = hmac(k, REGION); k = hmac(k, SERVICE); k = hmac(k, 'aws4_request');
  const signature = createHmac('sha256', k).update(stringToSign, 'utf8').digest('hex');
  return {
    headers: {
      ...lower,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    path: canonicalUri + (query ? `?${query}` : ''),
  };
}

// RFC3986 严格百分号编码（预签名 query 参数用）。encodeURIComponent 不转义 !'()*~，
// 且对空格给 '%20' 之外还涉及大小写口径，与 AWS SigV4 规范的字节级 %XX 编码不一致——
// 签名与 MinIO 服务端复核会因为同一字符的两种编码形态而对不上，必须按字节统一。
function pctEnc(s) {
  const unreserved = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  let out = '';
  for (const byte of Buffer.from(String(s), 'utf8')) {
    const c = String.fromCharCode(byte);
    out += unreserved.includes(c) ? c : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}

// 对象键模板渲染（putBuffer 用）。支持 {prefix} {yyyy} {mm} {dd} {sha1} {md5} {ext} {name}。
// {ext} 不带点（模板默认形如 `{sha1}.{ext}`，点号是模板里的字面量）；{name} 为去扩展名的文件主名。
// 未识别的占位符原样保留：模板若拼错让键带残留 `{xx}`，宁可让用户可见而非静默替换成空串。
function renderObjectKey(template, vars) {
  return String(template || '').replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

// rename 冲突键：在最后一个扩展名点之前插入 `-<suffix>`（保扩展名合法）；键无扩展名时直接尾部追加。
function suffixKey(key, suffix) {
  const dot = key.lastIndexOf('.');
  if (dot > key.lastIndexOf('/')) return key.slice(0, dot) + '-' + suffix + key.slice(dot);
  return key + '-' + suffix;
}

export function createMinioClient({ endpoint, bucket, accessKey, secretKey, prefix = 'wp-media', timeoutMs =30000, retries =2, conflictPolicy = 'rename', keyTemplate = '', urlMode = 'public', presignTtlSec =3600, requestImpl = null }) {
  if (!/^https?:\/\//i.test(String(endpoint || ''))) throw new WpError('MinIO endpoint 必须以 http(s):// 开头');
  // T20③：前缀校验只拦协议形态，`https://` 这类缺主机名输入会让 new URL 抛裸 TypeError，
  // 路由层 httpStatusOf 归 500「内部错误」无修复指引——转 WpError 中文提示（与 wpClient 同款）。
  let u;
  try { u = new URL(endpoint); } catch { throw new WpError('MinIO endpoint 不是合法 URL（缺主机名）'); }
  // T20②：endpoint 子路径前缀（反代部署 https://host/minio）——canonicalUri / 请求 path / publicUrl /
  // doPresign 四处统一带前缀（publicUrl/doPresign 的 URL 拼接原本就用完整 endpoint，天然已带前缀，
  // 此处补齐签名与请求路径两处即可对齐）。
  const basePath = u.pathname.replace(/\/+$/, '');
  const isHttps = u.protocol === 'https:';
  // TLS1.2 上限：见文件头注释（nginx 前端兼容），http 端点不受影响
  const agent = isHttps
    ? new https.Agent({ maxVersion: 'TLSv1.2', keepAlive: true, rejectUnauthorized: true })
    : new http.Agent({ keepAlive: true });

  function monthKey() {
    const d = new Date();
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  function objectKey(name) {
    const p = String(prefix || '').replace(/^\/+|\/+$/g, '');
    return (p ? p + '/' : '') + monthKey() + '/' + name;
  }
  function publicUrl(key) { return `${String(endpoint).replace(/\/+$/, '')}/${bucket}/${uriEncodePath(key)}`; }

  function rawRequest(method, key, { body = Buffer.alloc(0), extraHeaders = {}, query = '', attempts = retries + 1 } = {}) {
    return new Promise((resolve, reject) => {
      const attempt = (left) => {
        let settled = false; // 单次尝试只结算一次（res 'error'/'aborted' 与 req 'error' 可能接连触发）
        const retryOrFail = (message) => {
          if (settled) return;
          settled = true;
          if (left > 0) { log.dim(`  MinIO ${method} 失败重试（${message}）`); const t = setTimeout(() => attempt(left - 1), 800); t.unref?.(); } // E5：unref 防重试窗口拖住进程退出
          else reject(new Error(`MinIO ${method} 请求失败：${message}`));
        };
        const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
        // T20②：签名端点带子路径前缀（u.origin + basePath）——canonicalUri 与实际请求 path（signed.path）
        // 由此统一含前缀，子路径反代部署下不再错位。
        const signed = signRequest({ method, endpoint: u.origin + basePath, bucket, key, query, body, extraHeaders, accessKey, secretKey, amzDate });
        const mod = isHttps ? https : http;
        const req = mod.request(
          { hostname: u.hostname, port: u.port || (isHttps ? 443 : 80), method, path: signed.path, headers: signed.headers, agent, timeout: timeoutMs },
          (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            // 响应头已送达但响应体中途断链（RST/断网）时，'end' 与 req 'error' 都不触发，
            // res 的 'aborted'/'error' 是唯一信号——不在其上收尾则 Promise 永不结算（调用方永久挂起）
            res.on('aborted', () => retryOrFail('响应中断（响应体未完整接收）'));
            res.on('error', (e) => retryOrFail(e?.message || '响应流错误'));
            res.on('end', () => {
              if (settled) return;
              settled = true;
              resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
            });
          });
        req.on('timeout', () => { if (!settled) req.destroy(new Error(`MinIO 请求超时（>${timeoutMs}ms）`)); });
        req.on('error', (e) => retryOrFail(e.message));
        if (body.length) req.write(body);
        req.end();
      };
      attempt(attempts);
    });
  }

  // 外链形态：public = 公网直链（同步拼接）；presign = 预签名 URL（会过期，需异步生成）。
  // 预签名核心逻辑抽成闭包函数（不依赖 this）：既供 urlFor 复用，也作为 returned.presignGet 的实现，
  // 避免 urlFor 箭头函数里 this 绑定到 createMinioClient 本身（无意义）的坑。
  const doPresign = (key, expiresSec) => {
    const ttl = Math.max(1, Math.min(604800, Math.floor(Number(expiresSec) || presignTtlSec || 3600)));
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const hostHeader = u.host;
    const canonicalUri = `${basePath}/${bucket}/${uriEncodePath(key)}`; // T20②：与请求路径同口径带子路径前缀
    // query 参数排序 + 严格百分号编码：值与 URI 编码口径不同（pctEnc 是逐字节 RFC3986），
    // 不能复用 uriEncodePath（它保留 / 供键用），两套编码混用会让签名对不上服务端复核。
    const scope = `${amzDate.slice(0, 8)}/${REGION}/${SERVICE}/aws4_request`;
    const credential = `${accessKey}/${scope}`;
    const params = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', credential],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(ttl)],
      ['X-Amz-SignedHeaders', 'host'],
    ];
    const canonicalQuery = params.map(([k, v]) => `${pctEnc(k)}=${pctEnc(v)}`).join('&');
    const signedHeaders = 'host';
    const canonicalHeaders = `host:${hostHeader}\n`;
    const payloadHash = 'UNSIGNED-PAYLOAD'; // 预签名 GET 不携带 payload，按 SigV4 常量
    const canonicalRequest = ['GET', canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(Buffer.from(canonicalRequest, 'utf8'))].join('\n');
    let k = hmac(Buffer.from('AWS4' + secretKey, 'utf8'), amzDate.slice(0, 8));
    k = hmac(k, REGION); k = hmac(k, SERVICE); k = hmac(k, 'aws4_request');
    const signature = createHmac('sha256', k).update(stringToSign, 'utf8').digest('hex');
    const query = canonicalQuery + `&X-Amz-Signature=${signature}`;
    const url = `${String(endpoint).replace(/\/+$/, '')}/${bucket}/${uriEncodePath(key)}?${query}`;
    return { url, expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
  };
  const urlFor = (key) => (urlMode === 'presign' ? Promise.resolve(doPresign(key)) : Promise.resolve({ url: publicUrl(key) }));

  // ===== P23/T20①（borrow:P23 ensureBucket）：连接自检扩为「探测 + 缺失自建桶」 =====
  // 桶探测不用 HEAD（既有网关会把 HEAD 改写成 GET 转发、SigV4 必 403，见 exists 注释）——与 ping/exists
  // 同口径走 GET ListObjects（max-keys=1）：200=桶在；404/NoSuchBucket=桶缺 → PUT /{bucket} 建桶
  // （SigV4 复用 signRequest，零新增依赖）；其余状态如实抛错（网络/凭据问题不该被「建桶」语义吞掉）。
  // urlMode='public' 且【本次确因缺失新建】时附带尝试公读桶策略（Effect:Allow/Principal:*/Action:s3:GetObject）；
  // 失败降级进程级一次性 warning、不阻断。已存在的桶不碰策略（避免覆盖管理员自定义策略）。
  // 「admin 事件」口径：本层无任务上下文（task_events 不收无任务事件），告警经 core/log 落服务端日志。
  let publicPolicyWarned = false;
  async function ensureBucketImpl() {
    const probe = await rawRequest('GET', undefined, { query: 'max-keys=1' });
    if (probe.status === 200) return { created: false };
    const code = /<Code>([^<]+)<\/Code>/.exec(probe.body.toString('utf8'))?.[1] || String(probe.status);
    if (probe.status !== 404 && !/NoSuchBucket/i.test(code)) throw new Error(`MinIO 连接失败（${code}）`);
    const put = await rawRequest('PUT', undefined, { attempts: 1 });
    if (put.status < 200 || put.status >= 300) {
      const putCode = /<Code>([^<]+)<\/Code>/.exec(put.body.toString('utf8'))?.[1] || String(put.status);
      throw new Error(`MinIO 桶「${bucket}」不存在且自动创建失败（${putCode}）：自检清单——endpoint/桶名拼写、AccessKey/SecretKey、AccessKey 是否具备 CreateBucket 权限`);
    }
    if (urlMode === 'public') {
      try {
        const policy = JSON.stringify({
          Version: '2012-10-17',
          Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`] }],
        });
        const pr = await rawRequest('PUT', undefined, { query: 'policy', body: Buffer.from(policy, 'utf8'), extraHeaders: { 'content-type': 'application/json' }, attempts: 1 });
        if (pr.status < 200 || pr.status >= 300) throw new Error(`HTTP ${pr.status}`);
      } catch (e) {
        if (!publicPolicyWarned) {
          publicPolicyWarned = true;
          log.warn(`MinIO 桶「${bucket}」公读策略设置失败（urlMode=public 时公网直链需桶匿名可读）：${e?.message || e}；可手动配置 s3:GetObject 公读策略，或改用 urlMode=presign`);
        }
      }
    }
    return { created: true };
  }
  // 上传路径的懒自检：首个上传动作前 ensureBucket（客户端实例级只做一次；失败不缓存，下次动作重试）
  let ensureOnce = null;
  const ensureBucketMemo = () => {
    if (!ensureOnce) ensureOnce = ensureBucketImpl().catch(e => { ensureOnce = null; throw e; });
    return ensureOnce;
  };

  return {
    // 连通性/凭据/桶状态探测（P23）：list-objects-v1 取 1 条；桶缺失时自动建桶（成功即视为连通）
    async ping() {
      await ensureBucketImpl();
      return true;
    },
    // 显式入口：探测+缺失自建（发布编排/诊断可用；不缓存结果——调用方需实时结论时用）
    async ensureBucket() { return ensureBucketImpl(); },
    // 存在性探测：ListObjectsV2 prefix 精确比对。
    // 不用 HeadObject：minio.example.com 前面的 nginx 会把 HEAD 改写成 GET 转发，SigV4 按签名方法
    // HEAD 计算、服务端按 GET 校验 → 已存在对象也必 403（SignatureDoesNotMatch），HEAD 不可用；
    // list 走 GET 签名路径（ping/归档上传实测可用）。探测失败保守按「不存在」处理，由 PUT 暴露真实错误。
    async exists(key) {
      // prefix 查询值 = 键的逐段编码（键段内已是安全字符集；此编码只做一次，绝不先 uriEncodePath 再
      // encodeURIComponent 双重编码——那会把 %20 变 %2520，含空格/中文的键将永远探测不命中）
      const q = 'list-type=2&max-keys=1&prefix=' + String(key).split('/').map(encodeURIComponent).join('%2F');
      const r = await rawRequest('GET', undefined, { query: q });
      if (r.status !== 200) return false;
      const hit = /<Key>([^<]+)<\/Key>/.exec(r.body.toString('utf8'))?.[1];
      // XML 实体回解（&amp; 等）后再比对；键含 & 时 MinIO 返回 &amp; 形态
      return decodeXmlEntities(hit) === String(key);
    },
    // 幂等上传：存在（内容寻址键）→ 跳过；否则 PUT（显式 Content-Type；extraHeaders 透传给签名与请求头）
    // P23：上传前懒自检 ensureBucket（桶缺失自动建桶，实例级只做一次）
    async putObject({ key, body, contentType, extraHeaders = {} }) {
      await ensureBucketMemo();
      if (await this.exists(key)) return { key, url: publicUrl(key), existed: true, bytes: body.length };
      const put = await rawRequest('PUT', key, { body, extraHeaders: { 'content-type': contentType, ...extraHeaders } });
      if (put.status !== 200) {
        const code = /<Code>([^<]+)<\/Code>/.exec(put.body.toString('utf8'))?.[1] || put.status;
        throw new Error(`MinIO 上传失败（${code}）`);
      }
      return { key, url: publicUrl(key), existed: false, bytes: body.length };
    },
    // 发布图片：读文件 → 内容哈希键 → 幂等上传 → 公网直链
    // B-21（audit 域4#3）：SVG 处置——爬取产物 SVG 来自不可信页面，image/svg+xml 公网直链被浏览器
    // 渲染时内嵌脚本会在图床源执行（图床与站内 Cookie 同源）。上传时强制 Content-Disposition:
    // attachment（浏览器触发下载而非内联渲染，直链打开不再执行脚本）；其余图片类型不受影响。
    // 已上传的存量对象不受影响（内容寻址新键才会带此头；如需历史对象治理请另行清理桶内对象）。
    async uploadImage(absPath) {
      const st = await stat(absPath).catch(() => null);
      if (!st || !st.isFile()) throw new Error(`图片文件不存在：${absPath}`);
      if (st.size > MAX_IMAGE_BYTES) throw new Error(`图片超过 ${MAX_IMAGE_BYTES} 字节上限`);
      const body = await readFile(absPath);
      const ext = extname(absPath).toLowerCase();
      const contentType = CT_BY_EXT[ext];
      if (!contentType) throw new Error(`不支持的图片类型：${ext || '(无扩展名)'}`);
      const extra = ext === '.svg' ? { 'content-disposition': 'attachment' } : {};
      const name = `${createHash('sha1').update(body).digest('hex').slice(0, 24)}${ext}`;
      const r = await this.putObject({ key: objectKey(name), body, contentType, extraHeaders: extra });
      return { ...r, localPath: absPath, contentType };
    },
    // 通用缓冲上传：键按 keyTemplate 渲染（可配 {name}/{md5} 等非内容寻址键，冲突需按策略处置），
    // 与 putObject 的内容寻址幂等正交——putObject 保留老行为，本方法服务于 API 的 base64 内联图转存。
    async putBuffer({ filename = 'file', contentType = 'application/octet-stream', body, conflictPolicy: pol }) {
      await ensureBucketMemo(); // P23：与 putObject 同口径的上传前懒自检（桶缺失自动建桶）
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body ?? []);
      const extFull = extname(String(filename)).toLowerCase();
      const ext = extFull.replace(/^\./, '');
      const name = String((basename(String(filename)) || 'file').replace(/\.[^.]+$/, ''));
      const now = new Date();
      const vars = {
        prefix: String(prefix || '').replace(/^\/+|\/+$/g, ''),
        yyyy: String(now.getFullYear()),
        mm: String(now.getMonth() + 1).padStart(2, '0'),
        dd: String(now.getDate()).padStart(2, '0'),
        // 默认模板 {sha1} 与老内容寻址键 <sha1前24> 等价，故 sha1 占位符固定取前 24 位；
        // md5 无历史口径约束，取完整 32 位十六进制。
        sha1: createHash('sha1').update(buf).digest('hex').slice(0, 24),
        md5: createHash('md5').update(buf).digest('hex'),
        ext,
        name,
      };
      // 模板未配置（空串）时回退与老行为等价的缺省形态，保证历史上传的键不因升级而漂移
      const tpl = String(keyTemplate || '').trim() || '{prefix}/{yyyy}{mm}/{sha1}.{ext}';
      const baseKey = renderObjectKey(tpl, vars);
      const policy = String(pol || conflictPolicy || 'rename');
      // SVG 与 uploadImage 同口径：attachment 处置（图床直链打开不再内联执行内嵌脚本）
      const extra = extFull === '.svg' ? { 'content-disposition': 'attachment' } : {};
      const doPut = async (key) => {
        const put = await rawRequest('PUT', key, { body: buf, extraHeaders: { 'content-type': contentType, ...extra } });
        if (put.status !== 200) {
          const code = /<Code>([^<]+)<\/Code>/.exec(put.body.toString('utf8'))?.[1] || put.status;
          throw new Error(`MinIO 上传失败（${code}）`);
        }
      };
      let key = baseKey;
      if (policy === 'skip') {
        if (await this.exists(key)) return { key, url: (await urlFor(key)).url, bytes: buf.length, deduped: true };
        await doPut(key);
      } else if (policy === 'overwrite') {
        await doPut(key);
      } else { // rename：同键已存在时用内容寻址后缀追加，不同内容各得其键、相同内容天然复用
        const contentSuffix = createHash('sha256').update(buf).digest('hex').slice(0, 6);
        if (await this.exists(key)) {
          let candidate = suffixKey(baseKey, contentSuffix);
          let i = 1;
          // 极端冲突时（同内容后缀仍撞）加序号兜底；通常一轮即命中
          while (await this.exists(candidate) && i < 100) { candidate = suffixKey(baseKey, contentSuffix + i); i++; }
          // 安全审计 L2：100 次仍撞键时显式失败，而非静默覆盖——覆盖会无声替换他人对象
          if (await this.exists(candidate)) throw new Error(`MinIO 键冲突无法消解（已尝试 100 个候选键）：${baseKey}`);
          key = candidate;
        }
        await doPut(key);
      }
      const url = (await urlFor(key)).url;
      return { key, url, bytes: buf.length, deduped: false };
    },
    // AWS SigV4 query 预签名（GET）：query 参数里带签名，客户端可匿名直取；URL 会过期，返回 expiresAt 供界面提示。
    // 安全审计 L4：key 必须落在配置的前缀内——虽然密钥本由管理员持有、越桶实际会被 S3 判 403，
    // 但入口钳制能把「签任意路径」的攻击面直接关掉，且报错更明确。
    async presignGet(key, expiresSec) {
      const k = String(key || '').replace(/^\/+/, '');
      const p = String(prefix || '').replace(/^\/+|\/+$/g, '');
      if (p && !k.startsWith(p + '/')) throw new Error(`预签名键必须位于配置前缀「${p}/」之内`);
      if (k.includes('..')) throw new Error('预签名键不允许包含 ..');
      return doPresign(k, expiresSec);
    },
    // ===== BP-14（borrow:rclone check）：归档一致性校验 =====
 //按 manifest期望清单核对远端对象。**绝不使用 HEAD**——目标端点前置 nginx会把 HEAD改写为
 // GET转发，SigV4按 HEAD签名必然403（见 exists注释）。改用 `Range: bytes=0-0`的 GET，
 //从 Content-Range读总长度做尺寸比对；服务端忽略 Range返回200时退化用 Content-Length。
 //结果四分类：matched / missing-on-dst / differ / error（另有 skipped：键非法）。
 //报告只含对象键与尺寸，不含凭据或签名 URL。未配置 MinIO的降级由调用方（engine）负责。
 async archiveCheck(entries, { fast = true } = {}) {
 const req = typeof requestImpl === 'function' ? requestImpl : rawRequest;
 const list = Array.isArray(entries) ? entries : [];
 const report = { mode: fast ? 'size' : 'size', checked:0, matched:0, missing:0, differ:0, error:0, skipped:0, results: [] };
 const push = (key, status, extra = {}) => { report.results.push({ key, status, ...extra }); };
 for (const raw of list) {
 const item = typeof raw === 'string' ? { key: raw } : (raw || {});
 const key = String(item.key ?? '').replace(/^\/+/, '');
 //路径穿越/空键直接跳过（不发出请求），避免校验逻辑被用来探测桶外路径
 if (!key || /(^|\/)\.\.(\/|$)/.test(key)) { report.skipped++; push(key, 'skipped', { reason: 'invalid-key' }); continue; }
 report.checked++;
 try {
 const r = await req('GET', key, { extraHeaders: { range: 'bytes=0-0' } });
 const status = Number(r?.status) ||0;
 if (status ===404) { report.missing++; push(key, 'missing-on-dst'); continue; }
 if (status !==200 && status !==206) { report.error++; push(key, 'error', { httpStatus: status }); continue; }
 let total = null;
 const cr = r?.headers?.['content-range'] ?? r?.headers?.['Content-Range'];
 if (cr) {
 const m = /^bytes\s*(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(cr).trim());
 if (m && m[3] !== '*') total = Number(m[3]);
 }
 if (total === null && status ===200) {
 const cl = r?.headers?.['content-length'] ?? r?.headers?.['Content-Length'];
 if (cl !== undefined && cl !== null) total = Number(cl);
 }
 const expected = item.size === undefined || item.size === null ? null : Number(item.size);
 if (expected !== null && Number.isFinite(expected)) {
 if (total === null || !Number.isFinite(total)) {
 report.error++; push(key, 'error', { reason: 'size-unknown' }); continue;
 }
 if (total === expected) { report.matched++; push(key, 'matched', { size: total }); }
 else { report.differ++; push(key, 'differ', { expectedSize: expected, actualSize: total }); }
 } else {
 //无期望尺寸：内容寻址键「存在即等价」，只判存在性
 report.matched++; push(key, 'matched', total === null ? {} : { size: total });
 }
 } catch (e) {
 report.error++;
 push(key, 'error', { reason: String(e?.message || e).slice(0,160) });
 }
 }
 report.ok = report.missing ===0 && report.differ ===0 && report.error ===0;
 return report;
 },
 close() { agent.destroy?.(); },
  };
}
