// 旧接口兼容与产物 域 E2E 测试（T6-01..T6-20）
// 运行：node tests/e2e/legacy-compat/run.mjs
// 沙箱：admin=18906 / fixture=18806（独立 DB），只打沙箱，绝不碰 8787。
// 纪律：LLM_API_KEY 由 harness 清零 → 关键词自主发现/autoTune 等 LLM 路径标 blocked；
//       结束 stopAdmin 杀进程树 + stopFixture，沙箱目录保留作证据（closeSandbox keepDir）。
import { createSandbox, pollUntil } from '../../e2e-harness.mjs';
import * as tar from 'tar';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const ADMIN_PORT = 18906;
const FIXTURE_PORT = 18806;
const SANDBOX_NAME = 'legacy-compat';
const CRAWL_TIMEOUT = 240000; // url 模式全流程终态上限

// ───────────────────────── 结果记录 ─────────────────────────
const results = [];
const ev = [];
const E = s => { if (s != null) ev.push(String(s)); };
function record(id, name, type, status, steps, expected, actual, severity) {
  results.push({ id, name, type, status, steps, expected, actual: status === 'pass' ? (actual || '符合预期') : actual, severity: status === 'fail' ? (severity || 'medium') : undefined, evidence: ev.splice(0).join('\n') });
  const mark = { pass: '✓', fail: '✗', blocked: '⊘' }[status];
  console.log(`${mark} ${id} ${name} [${status}]${status === 'fail' ? ` (severity=${results.at(-1).severity})` : ''}`);
}

// 断言失败 → 抛给 case 包装器
function check(cond, msg) { if (!cond) throw new Error(msg); }
const j = (v, n = 260) => { const s = JSON.stringify(v); return s == null ? 'undefined' : (s.length > n ? s.slice(0, n) + `…(len=${s.length})` : s); };

// ───────────────────────── 常量与工具 ─────────────────────────
const OLD_TASK_KEYS = ['id', 'type', 'target', 'status', 'startedAt', 'finishedAt', 'error', 'folder', 'summary', 'downloadToken'];
const SUMMARY_KEYS = ['sections', 'chapters', 'files', 'bytes', 'failures', 'channel'];
const OLD_STATUS_VOCAB = ['running', 'done', 'error'];
const HEX32 = /^[0-9a-f]{32}$/;

let sb = null;

// 显式 token 调用（不动 sb.token 默认 Bearer）
const api = (method, path, body, token) => sb.request(method, path, body, token !== undefined ? { token } : {});
// 原始 fetch（下载/未登录场景，消费完响应体防悬挂）
async function raw(url, { headers, timeoutMs = 90000 } = {}) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  const buf = Buffer.from(await r.arrayBuffer().catch(() => new ArrayBuffer(0)));
  return { status: r.status, headers: r.headers, buf };
}
const dlUrl = (id, token) => `${sb.baseUrl}/api/tasks/${encodeURIComponent(id)}/download${token !== undefined ? `?token=${encodeURIComponent(token)}` : ''}`;

// 轮询旧详情到终态（done/error）
async function waitTerminal(id, { timeoutMs = CRAWL_TIMEOUT, via = '/api/jobs' } = {}) {
  let last = null;
  const seen = [];
  const r = await pollUntil(`任务 ${id} 到终态`, timeoutMs, async () => {
    last = await api('GET', `${via}/${encodeURIComponent(id)}`);
    check(last.status === 200, `${via}/${id} 轮询应 200，实际 ${last.status} ${j(last.json)}`);
    const st = last.json?.status;
    if (st !== seen.at(-1)) seen.push(st);
    if (st === 'done' || st === 'error') return last;
    return null;
  }, { intervalMs: 400 });
  return { ...r, seen };
}

// tar.gz 完整性校验：magic bytes → 列表 → 解包
async function verifyTarGz(buf, gzPath, extractDir) {
  check(buf.length > 100, `tar.gz 字节数应 >100，实际 ${buf.length}`);
  check(buf[0] === 0x1f && buf[1] === 0x8b, `gzip magic 应为 1f 8b，实际 ${buf[0].toString(16)} ${buf[1].toString(16)}`);
  await writeFile(gzPath, buf);
  const names = [];
  const onEntry = e => { const p = e.path; if (!names.includes(p)) names.push(p); };
  await tar.t({ file: gzPath, sync: true, onReadEntry: onEntry, onentry: onEntry });
  check(names.length > 0, `tar.gz 应可列出条目，实际 0 条（文件损坏或非 tar）`);
  await mkdir(extractDir, { recursive: true });
  await tar.x({ file: gzPath, cwd: extractDir, sync: false });
  return names;
}

// ───────────────────────── 主流程 ─────────────────────────
async function main() {
  console.log(`\n══ 旧接口兼容与产物 域 E2E（admin=${ADMIN_PORT} / fixture=${FIXTURE_PORT}）══`);
  sb = await createSandbox({ name: SANDBOX_NAME, adminPort: ADMIN_PORT, fixturePort: 18806 });
  E(`沙箱 root=${sb.root}，node_modules=${sb.nodeModulesMode}，dbPath=${sb.dbPath}`);

  await sb.startFixture();
  E(`fixture 就绪：${sb.fixtureUrl}`);
  await sb.startAdmin();
  E(`admin 就绪：${sb.baseUrl}（pid 见沙箱日志）`);

  const FIXTURE_URL = sb.fixtureUrl; // http://127.0.0.1:18806/

  // ── T6-01 normal：POST /api/crawl url 模式全流程 ──
  await (async () => {
    const id = 'T6-01', name = '旧入口 /api/crawl url 模式全流程（fixture 站）';
    try {
      const lg = await sb.login();
      check(lg.status === 200 && lg.token, `旧 /api/login 应 200 且含 token，实际 ${lg.status} ${j(lg.json)}`);
      E(`POST /api/login → 200，token=${lg.token.slice(0, 10)}…`);

      const cr = await api('POST', '/api/crawl', { url: FIXTURE_URL });
      check(cr.status === 200, `POST /api/crawl 应 200，实际 ${cr.status} ${j(cr.json)}`);
      const jobId = cr.json?.jobId;
      check(typeof jobId === 'string' && jobId.length > 0, `响应应含非空 jobId，实际 ${j(cr.json)}`);
      E(`POST /api/crawl {url:${FIXTURE_URL}} → 200 ${j(cr.json)}`);

      const fin = await waitTerminal(jobId);
      E(`GET /api/jobs/${jobId} 状态流转：${fin.seen.join(' → ')}`);
      check(fin.json.status === 'done', `url 模式应终态 done，实际 ${fin.json.status}（error=${j(fin.json.error)}）`);
      E(`终态详情：status=${fin.json.status}，result=${j(fin.json.result, 200)}`);

      const det = await api('GET', `/api/tasks/${encodeURIComponent(jobId)}`);
      check(det.status === 200, `GET /api/tasks/:id 应 200，实际 ${det.status}`);
      const files = det.json?.files || [];
      const hasManifest = files.some(f => f.name === '_manifest.json' || f.name.endsWith('/_manifest.json'));
      const htmlLike = files.filter(f => f.type === 'file' && /\.(html|md|json|css)$/i.test(f.name)).length;
      check(hasManifest, `文件树应含 _manifest.json，实际 ${j(files.slice(0, 10))}`);
      check(htmlLike > 0, `文件树应含产物文件（html/md/json），实际 ${htmlLike} 个`);
      const disk = det.json?.meta?.outputDir;
      check(typeof disk === 'string' && disk && existsSync(disk), `产物目录应真实落盘：${disk}`);
      E(`文件树 ${files.length} 项（含 _manifest.json=${hasManifest}，产物文件 ${htmlLike}），outputDir=${disk} exists=true`);
      record(id, name, 'normal', 'pass', 'login → POST /api/crawl{url} → 轮询 /api/jobs/:id 至终态 → GET /api/tasks/:id 校验文件树与磁盘', '200{jobId}；终态 done；产物目录落盘且含 _manifest.json 与产物文件');
    } catch (e) { record(id, name, 'normal', 'fail', 'login → POST /api/crawl{url} → 轮询 /api/jobs/:id 至终态 → GET /api/tasks/:id', '200{jobId}；终态 done；产物落盘含 _manifest.json', `${e.message}\n[admin 日志尾部]\n${sb.tail(25)}`); }
  })();

  // ── T6-02 normal：GET /api/jobs 旧 shape ──
  await (async () => {
    const id = 'T6-02', name = 'GET /api/jobs 旧字段 shape（id/type/target/status/startedAt/finishedAt）';
    try {
      const r = await api('GET', '/api/jobs');
      check(r.status === 200, `应 200，实际 ${r.status} ${j(r.json)}`);
      const jobs = r.json?.jobs;
      check(Array.isArray(jobs) && jobs.length >= 1, `jobs 应为非空数组，实际 ${j(r.json)}`);
      check(jobs.length <= 20, `旧口径最近 20 条，实际 ${jobs.length}`);
      const exactKeys = ['id', 'type', 'target', 'status', 'startedAt', 'finishedAt'];
      for (const job of jobs) {
        const keys = Object.keys(job).sort().join(',');
        check(keys === exactKeys.slice().sort().join(','), `旧 /api/jobs 行应仅含 ${exactKeys.join('/')}，实际 ${keys}`);
        check(OLD_STATUS_VOCAB.includes(job.status), `status 应为旧词表 ${OLD_STATUS_VOCAB.join('/')}, 实际 ${job.status}（DB 原值泄漏）`);
        check(typeof job.startedAt === 'number', `startedAt 应为毫秒数，实际 ${j(job.startedAt)}`);
        check(['url', 'keyword'].includes(job.type), `type 应为 url/keyword，实际 ${job.type}`);
      }
      const sortedDesc = [...jobs].every((t, i, a) => i === 0 || (a[i - 1].startedAt ?? 0) >= (t.startedAt ?? 0));
      check(sortedDesc, '列表应按 startedAt 倒序（最近优先）');
      E(`GET /api/jobs → 200，${jobs.length} 行，行 keys=${Object.keys(jobs[0]).join('/')}，statuses=${jobs.map(x => x.status).join(',')}，target 样例=${j(jobs[0].target)}，倒序=true`);
      record(id, name, 'normal', 'pass', 'GET /api/jobs（登录态）', '200 {jobs:[…]}，行仅含 6 个旧字段，status∈旧词表，startedAt 倒序');
    } catch (e) { record(id, name, 'normal', 'fail', 'GET /api/jobs', '旧 shape：6 字段/旧词表/倒序', `${e.message}\n[响应] ${j(ev.at(-1))}`, 'low'); }
  })();

  // 记录 url 任务 id 供后续用例使用
  const urlTaskList = await api('GET', '/api/tasks?limit=50');
  const urlTask = (urlTaskList.json?.tasks || []).find(t => t.type === 'url');
  const URL_ID = urlTask?.id;
  E(`url 任务 id=${URL_ID}`);

  // ── T6-03 normal：GET /api/tasks 旧字段 shape ──
  await (async () => {
    const id = 'T6-03', name = 'GET /api/tasks 旧字段 shape（含 downloadToken/summary 冻结口径）';
    try {
      const r = await api('GET', '/api/tasks');
      check(r.status === 200, `应 200，实际 ${r.status} ${j(r.json)}`);
      const tasks = r.json?.tasks;
      check(Array.isArray(tasks) && tasks.length >= 1, `tasks 应为非空数组，实际 ${j(r.json)}`);
      for (const t of tasks) {
        for (const k of OLD_TASK_KEYS) check(k in t, `旧字段 ${k} 缺失，实际 keys=${Object.keys(t).join(',')}`);
        check(OLD_STATUS_VOCAB.includes(t.status), `status 应为旧词表，实际 ${t.status}（dbStatus=${t.dbStatus}）`);
        check(t.summary && typeof t.summary === 'object', `summary 应为对象，实际 ${j(t.summary)}`);
        const sk = Object.keys(t.summary).sort().join(',');
        check(sk === SUMMARY_KEYS.slice().sort().join(','), `summary 应冻结为 ${SUMMARY_KEYS.join('/')}，实际 ${sk}`);
        check(typeof t.folder === 'string' && t.folder.length > 0, `folder 应非空，实际 ${j(t.folder)}`);
        check(HEX32.test(t.downloadToken || ''), `downloadToken 应为 32 位 hex，实际 ${j(t.downloadToken)}`);
        check(typeof t.startedAt === 'number', `startedAt 应为毫秒数，实际 ${j(t.startedAt)}`);
      }
      E(`GET /api/tasks → 200，${tasks.length} 行；行 keys=${Object.keys(tasks[0]).join(',')}；summary keys=${Object.keys(tasks[0].summary).join(',')}；folder=${tasks[0].folder}；downloadToken=${(tasks[0].downloadToken || '').slice(0, 6)}…；additive 字段=${['dbStatus', 'progress', 'targets'].filter(k => k in tasks[0]).join(',')}`);
      record(id, name, 'normal', 'pass', 'GET /api/tasks（登录态）', '200 {dir,tasks}；行含全部 10 个旧字段；summary 冻结 6 键；status 旧词表；downloadToken 32hex', '全部旧字段在位且口径一致（additive 字段 dbStatus/progress/targets 为契约内增量）');
    } catch (e) { record(id, name, 'normal', 'fail', 'GET /api/tasks', '10 旧字段 + summary 6 键冻结口径', `${e.message}\n[响应样例] ${j(urlTaskList.json?.tasks?.[0], 500)}`, 'high'); }
  })();

  // ── T6-04 normal：GET /api/tasks/:id 详情 + 文件树 ──
  await (async () => {
    const id = 'T6-04', name = 'GET /api/tasks/:id 详情（meta/files 旧形状 + 文件树）';
    try {
      check(URL_ID, '前置失败：url 任务不存在');
      const r = await api('GET', `/api/tasks/${encodeURIComponent(URL_ID)}`);
      check(r.status === 200, `应 200，实际 ${r.status} ${j(r.json)}`);
      const meta = r.json?.meta, files = r.json?.files || [];
      for (const k of ['id', 'type', 'target', 'name', 'mode', 'status', 'dbStatus', 'startedAt', 'finishedAt', 'outputDir', 'downloadToken', 'result', 'summary', 'error']) {
        check(k in (meta || {}), `meta.${k} 缺失，实际 keys=${Object.keys(meta || {}).join(',')}`);
      }
      check(meta.id === URL_ID && meta.status === 'done', `meta.id/status 应 = ${URL_ID}/done，实际 ${meta.id}/${meta.status}`);
      for (const f of files) {
        check(f.name && !f.name.startsWith('.') && !f.name.includes('/.'), `文件树不应含隐藏文件，实际含 ${f.name}`);
        if (f.type === 'file') check(typeof f.size === 'number' && f.size >= 0, `文件项应含 size>=0，实际 ${j(f)}`);
        else check(f.type === 'dir', `type 应为 dir/file，实际 ${j(f.type)}`);
      }
      const targetsDir = files.find(f => f.name === 'targets' && f.type === 'dir');
      const targetManifest = files.find(f => f.name.startsWith('targets/') && f.name.endsWith('_manifest.json'));
      check(!!targetsDir, `文件树应含 targets/ 目录，实际 ${j(files.map(f => f.name).slice(0, 12))}`);
      check(!!targetManifest, `targets/ 下应有 _manifest.json，实际 ${j(files.map(f => f.name).filter(n => n.startsWith('targets/')).slice(0, 12))}`);
      E(`GET /api/tasks/${URL_ID} → 200；meta keys=${Object.keys(meta).join(',')}；status=${meta.status}/dbStatus=${meta.dbStatus}；files=${files.length} 项（targets/ 目录=${!!targetsDir}，targets/*/_manifest.json=${!!targetManifest}）；resumeHint=${j(r.json?.resumeHint)}`);
      record(id, name, 'normal', 'pass', `GET /api/tasks/${URL_ID}`, '200 {meta,files}：meta 旧形状齐备；files 为 name/type/size 树且无隐藏文件、含 targets/*/_manifest.json');
    } catch (e) { record(id, name, 'normal', 'fail', `GET /api/tasks/${URL_ID}`, 'meta/files 旧形状 + 文件树', e.message, 'medium'); }
  })();

  // ── T6-05 normal：直链下载有效 token + tar.gz 完整性 ──
  const urlTaskToken = urlTask?.downloadToken;
  await (async () => {
    const id = 'T6-05', name = '直链下载 ?token=<downloadToken> → tar.gz 完整性（magic/列表/解包）';
    try {
      check(URL_ID && urlTaskToken, '前置失败：url 任务或 downloadToken 缺失');
      const r = await raw(dlUrl(URL_ID, urlTaskToken));
      check(r.status === 200, `有效 token 下载应 200，实际 ${r.status} ${j(r.buf.toString('utf8', 0, 200))}`);
      check((r.headers.get('content-type') || '').includes('gzip'), `Content-Type 应 application/gzip，实际 ${r.headers.get('content-type')}`);
      const cd = r.headers.get('content-disposition') || '';
      check(cd.includes('.tar.gz') && cd.includes('attachment'), `Content-Disposition 应为 attachment .tar.gz，实际 ${cd}`);
      E(`GET /api/tasks/${URL_ID}/download?token=${urlTaskToken.slice(0, 6)}… → 200，Content-Type=${r.headers.get('content-type')}，Content-Disposition=${cd}，bytes=${r.buf.length}`);

      const gzPath = join(sb.root, 'evidence-url-task.tar.gz');
      const extractDir = join(sb.root, 'evidence-url-task-extract');
      const names = await verifyTarGz(r.buf, gzPath, extractDir);
      check(names.some(n => n.replace(/^\.\//, '').endsWith('_manifest.json')), `tar 包应含 _manifest.json，实际前 12 条=${j(names.slice(0, 12))}`);
      check(names.some(n => n.replace(/^\.\//, '').startsWith('targets/')), `tar 包应含 targets/ 目录，实际前 12 条=${j(names.slice(0, 12))}`);
      check(existsSync(join(extractDir, 'targets')), '解包后 targets/ 应存在');
      E(`tar -t 列出 ${names.length} 条目（样例=${j(names.slice(0, 6))}）；解包 ${extractDir} 成功，targets/ 存在=true`);
      record(id, name, 'normal', 'pass', `GET /api/tasks/${URL_ID}/download?token=<downloadToken>（未带 Bearer）→ 写盘 → tar -t 列表 → tar -x 解包`, '200 application/gzip；Content-Disposition *.tar.gz；gzip magic 1f8b；可完整列出并解包（含 _manifest.json 与 targets/）');
    } catch (e) { record(id, name, 'normal', 'fail', `GET /api/tasks/${URL_ID}/download?token=<downloadToken>`, '200 tar.gz 可列出可解包', e.message, 'high'); }
  })();

  // ── T6-06 normal：GET /api/output 目录树 ──
  await (async () => {
    const id = 'T6-06', name = 'GET /api/output 目录树（legacy 产物浏览）';
    try {
      const r = await api('GET', '/api/output');
      check(r.status === 200, `应 200，实际 ${r.status} ${j(r.json)}`);
      check(typeof r.json?.dir === 'string' && Array.isArray(r.json?.files), `应含 {dir,files}，实际 ${j(r.json)}`);
      const taskEntries = r.json.files.filter(f => f.type === 'dir' && (f.name.includes(URL_ID) || /_/.test(f.name)));
      E(`GET /api/output → 200，dir=${r.json.dir}，files=${r.json.files.length} 项 ${j(r.json.files.slice(0, 8))}`);
      if (r.json.files.length === 0) {
        record(id, name, 'normal', 'fail', 'GET /api/output（管理员登录态）',
          '200 {dir,files}，且应能看到旧入口 /api/crawl 任务的产物目录（单管理员模型：任务目录位于 settings.outputDir 根下）',
          `200 但 files=[]（dir=${r.json.dir}）：引擎任务产物应落 settings.outputDir 根下 <taskId>_<name>，legacy /api/output 扫 settings.outputDir=./output 却为空 → 产物树与 /api/output 口径脱节（真实回归，需排查 outputDir 配置或任务落盘路径）`,
          'low');
      } else {
        record(id, name, 'normal', 'pass', 'GET /api/output', '200 {dir,files} 且含任务产物目录');
      }
    } catch (e) { record(id, name, 'normal', 'fail', 'GET /api/output', '200 {dir,files}', e.message, 'low'); }
  })();

  // ── T6-07 normal：GET /api/jobs/:id 旧详情 shape + 与 /api/tasks/:id 一致性 ──
  await (async () => {
    const id = 'T6-07', name = 'GET /api/jobs/:id 旧详情 shape 与 /api/tasks/:id 一致性';
    try {
      check(URL_ID, '前置失败：url 任务不存在');
      const jr = await api('GET', `/api/jobs/${encodeURIComponent(URL_ID)}`);
      check(jr.status === 200, `应 200，实际 ${jr.status} ${j(jr.json)}`);
      const allowed = ['id', 'status', 'target', 'type', 'startedAt', 'finishedAt', 'logs', 'seq', 'result', 'error', 'dbStatus'];
      const extra = Object.keys(jr.json).filter(k => !allowed.includes(k));
      check(extra.length === 0, `旧详情不应出现契约外字段，多余=${extra.join(',')}`);
      check(Array.isArray(jr.json.logs) && jr.json.logs.length > 0, `logs 应为非空数组，实际 ${j(jr.json.logs, 120)}`);
      check(jr.json.logs.every(l => 'level' in l && 'msg' in l && 'ts' in l), `logs 项应为 {level,msg,ts}，实际 ${j(jr.json.logs[0])}`);
      const tsSorted = jr.json.logs.every((l, i, a) => i === 0 || a[i - 1].ts <= l.ts);
      check(tsSorted, 'logs 应按 ts 升序（只追加）');
      const dr = await api('GET', `/api/tasks/${encodeURIComponent(URL_ID)}`);
      const meta = dr.json?.meta || {};
      check(jr.json.status === meta.status, `两接口 status 应一致：jobs=${jr.json.status} tasks=${meta.status}`);
      check(jr.json.type === meta.type && jr.json.target === meta.target, `type/target 应一致：${jr.json.type}/${jr.json.target} vs ${meta.type}/${meta.target}`);
      const sameResult = JSON.stringify(jr.json.result) === JSON.stringify(meta.result);
      check(sameResult, `result 应一致：jobs=${j(jr.json.result, 120)} tasks=${j(meta.result, 120)}`);
      E(`GET /api/jobs/${URL_ID} → 200；keys=${Object.keys(jr.json).join(',')}；logs=${jr.json.logs.length} 条 ts 升序=true；与 /api/tasks/:id 一致性 status/type/target/result 全等=true`);
      record(id, name, 'normal', 'pass', `GET /api/jobs/${URL_ID} 与 GET /api/tasks/${URL_ID} 对照`, 'jobs/:id 返回旧 shape（logs/result/error 等），且 status/type/target/result 与 tasks/:id meta 全等');
    } catch (e) { record(id, name, 'normal', 'fail', `GET /api/jobs/${URL_ID} vs /api/tasks/${URL_ID}`, 'shape 一致', e.message, 'medium'); }
  })();

  // ── T6-08 abnormal：POST /api/crawl 空/缺参 ──
  await (async () => {
    const id = 'T6-08', name = 'POST /api/crawl 空输入/缺参 → 400';
    try {
      const cases = [[{}, '{}'], [{ noImages: true }, '{noImages:true}'], [{ keyword: '' }, '{keyword:""}'], [{ url: '' }, '{url:""}']];
      for (const [body, label] of cases) {
        const r = await api('POST', '/api/crawl', body);
        check(r.status === 400, `${label} 应 400，实际 ${r.status} ${j(r.json)}`);
        check((r.json?.error || '').includes('keyword 或 url'), `${label} 错误信息应提示 keyword 或 url，实际 ${j(r.json?.error)}`);
        E(`POST /api/crawl ${label} → ${r.status} ${j(r.json)}`);
      }
      // 旧行为对照（legacy startJob 同款校验，adminServer.mjs:596）：
      const ws = await api('POST', '/api/crawl', { keyword: '   ' });
      E(`附加观察：POST /api/crawl {keyword:"   "}（纯空白）→ ${ws.status} ${j(ws.json)}（与改造前旧实现同为 truthy 放行口径，非回归）`);
      if (ws.status === 200 && ws.json?.jobId) {
        const k = await api('GET', `/api/jobs/${encodeURIComponent(ws.json.jobId)}`);
        E(`  └ 该空白任务 ${ws.json.jobId} 终态=${k.json?.status}（误建任务，旧实现同口径，记为体验项不判失败）`);
        await api('POST', `/api/tasks/${encodeURIComponent(ws.json.jobId)}/cancel`).catch(() => {});
      }
      record(id, name, 'abnormal', 'pass', 'POST /api/crawl 依次提交 {} / {noImages:true} / {keyword:""} / {url:""}', '均 400 {error:"需提供 keyword 或 url"}，不创建任务', '四个变体均 400；附加观察：纯空白 keyword 与改造前旧实现同为放行口径（非回归，体验项）');
    } catch (e) { record(id, name, 'abnormal', 'fail', 'POST /api/crawl 空/缺参变体', '400 需提供 keyword 或 url', e.message, 'low'); }
  })();

  // ── T6-09 abnormal：非法 URL ──
  await (async () => {
    const id = 'T6-09', name = 'POST /api/crawl 非法 URL → 400 无效的 URL';
    try {
      const cases = [['not-a-url', '字符串'], ['123', '数字'], ['http://', '残缺协议']];
      for (const [u, label] of cases) {
        const r = await api('POST', '/api/crawl', { url: u });
        check(r.status === 400, `url=${u}（${label}）应 400，实际 ${r.status} ${j(r.json)}`);
        check((r.json?.error || '').includes('URL'), `错误信息应含 URL，实际 ${j(r.json)}`);
        E(`POST /api/crawl {url:${j(u)}} → ${r.status} ${j(r.json)}`);
      }
      record(id, name, 'abnormal', 'pass', 'POST /api/crawl 依次提交 url="not-a-url" / url=123 / url="http://"（登录态）', '均 400 {error:"无效的 URL"}（new URL 校验），不创建任务');
    } catch (e) { record(id, name, 'abnormal', 'fail', 'POST /api/crawl 非法 URL', '400 无效的 URL', e.message, 'low'); }
  })();

  // ── T6-10 abnormal：keyword 缺 LLM 的确定性退化 ──
  await (async () => {
    const id = 'T6-10', name = 'POST /api/crawl keyword 缺 LLM → 快速 gated 收尾（不挂死）';
    try {
      const cr = await api('POST', '/api/crawl', { keyword: 'postgres' });
      check(cr.status === 200 && cr.json?.jobId, `应 200 {jobId}（缺 LLM 不应拒绝入口），实际 ${cr.status} ${j(cr.json)}`);
      const jobId = cr.json.jobId;
      E(`POST /api/crawl {keyword:"postgres"} → 200 {jobId:${jobId}}（LLM_API_KEY 为空）`);
      const t0 = Date.now();
      const fin = await waitTerminal(jobId, { timeoutMs: 60000 });
      const elapsed = Date.now() - t0;
      E(`GET /api/jobs/${jobId} 状态流转：${fin.seen.join(' → ')}，耗时 ${elapsed}ms`);
      check(fin.json.status === 'done', `缺 LLM 应 fail-soft 终态（不悬挂/不崩溃），实际 ${fin.json.status}（error=${j(fin.json.error)}）`);
      check(elapsed < 30000, `缺 LLM 应快速收尾（无外呼重试悬挂），实际 ${elapsed}ms`);
      // 引擎事件为批量落库（flushIntervalMs）：1 秒级任务在终态瞬间可能尚未刷出 → 若 logs 空则延迟复取一次
      let job = fin.json;
      if (!(job.logs || []).length) {
        await new Promise(res => setTimeout(res, 2500));
        job = (await api('GET', `/api/jobs/${encodeURIComponent(jobId)}`)).json;
        E(`终态瞬间 logs 为空（事件批量落库时序差），延迟 2.5s 复取后 logs=${(job.logs || []).length} 条`);
      }
      const logsText = (job.logs || []).map(l => l.msg).join('\n');
      check(logsText.includes('LLM') || logsText.includes('未能发现'), `日志应说明无 LLM/未能发现，实际（前 300 字）${logsText.slice(0, 300)}`);
      E(`关键日志命中：${logsText.split('\n').filter(l => /LLM|未能发现/.test(l)).slice(0, 3).join(' | ')}`);
      const det = await api('GET', `/api/tasks/${encodeURIComponent(jobId)}`);
      const s = det.json?.meta?.summary || {};
      check(s.channel === 'gated' && s.failures >= 1, `summary 应为 gated（channel=gated，failures>=1），实际 ${j(s)}`);
      E(`GET /api/tasks/:id meta.summary=${j(s)}；result.note=${j(det.json?.meta?.result?.note)}`);
      record(id, name, 'abnormal', 'pass', 'POST /api/crawl {keyword:"postgres"}（沙箱 LLM_API_KEY 为空）→ 轮询终态 → 校验日志与 summary', '200 {jobId}；快速 fail-soft 终态 done（gated：failures>=1，note=无 LLM key 无法发现），不悬挂不崩溃');
    } catch (e) { record(id, name, 'abnormal', 'fail', 'POST /api/crawl {keyword}（无 LLM key）', '快速 gated 收尾（done、channel=gated、failures>=1，日志含 无 LLM key/未能发现）', `${e.message}\n[admin 日志尾部]\n${sb.tail(25)}`, 'low'); }
  })();

  // ── T6-11 abnormal：不存在任务 id → 404 ──
  await (async () => {
    const id = 'T6-11', name = 'GET /api/tasks/:id、/api/jobs/:id 不存在 id → 404 任务不存在';
    try {
      const bogus = 'zzzznotexist99';
      const r1 = await api('GET', `/api/tasks/${bogus}`);
      check(r1.status === 404, `GET /api/tasks/:id 不存在应 404，实际 ${r1.status} ${j(r1.json)}`);
      check((r1.json?.error || '').includes('任务不存在'), `错误信息应为 任务不存在，实际 ${j(r1.json)}`);
      const r2 = await api('GET', `/api/jobs/${bogus}`);
      check(r2.status === 404, `GET /api/jobs/:id 不存在应 404，实际 ${r2.status} ${j(r2.json)}`);
      E(`GET /api/tasks/zzzznotexist99 → ${r1.status} ${j(r1.json)}；GET /api/jobs/zzzznotexist99 → ${r2.status} ${j(r2.json)}`);
      record(id, name, 'abnormal', 'pass', `GET /api/tasks/${bogus} 与 GET /api/jobs/${bogus}（登录态）`, '均 404 {error:"任务不存在"}');
    } catch (e) { record(id, name, 'abnormal', 'fail', 'GET /api/tasks/:id 与 /api/jobs/:id（不存在 id）', '404 任务不存在', e.message, 'low'); }
  })();

  // ── T6-12 abnormal：畸形 id（遍历编码/超长/NUL）──
  await (async () => {
    const id = 'T6-12', name = '畸形任务 id（路径遍历编码/超长/NUL）→ 4xx 且服务不崩';
    try {
      const weird = [
        ['..%2F..%2Fdata%2Fconfig.json', '遍历编码'],
        ['%2E%2E%2F%2E%2E%2Fetc', '全编码遍历'],
        ['a'.repeat(300), '超长 300 字符'],
        ['%00', 'NUL 字节'],
        ['%FF%FE', '非法 UTF-8 序列'],
      ];
      const codes = [];
      for (const [rid, label] of weird) {
        const r1 = await api('GET', `/api/tasks/${rid}`);
        const r2 = await api('GET', `/api/tasks/${rid}/download?token=x`);
        codes.push([label, r1.status, r2.status, j(r1.json, 60)]);
        E(`GET /api/tasks/${rid}（${label}）→ 详情 ${r1.status} ${j(r1.json, 80)}；下载 ${r2.status} ${j(r2.json, 80)}`);
      }
      const alive = await api('GET', '/api/jobs');
      check(alive.status === 200, `畸形 id 后服务应存活，GET /api/jobs 实际 ${alive.status}`);
      const fiveXX = codes.filter(([, a, b]) => a >= 500 || b >= 500);
      if (fiveXX.length) throw new Error(`出现 5xx（畸形 id 应 4xx）：${j(fiveXX)}`);
      E(`后续 GET /api/jobs → ${alive.status}（服务存活，未崩溃）`);
      record(id, name, 'abnormal', 'pass', '依次 GET /api/tasks/<畸形id> 与 /api/tasks/<畸形id>/download?token=x（5 种畸形：../ 编码×2、超长、%00、%FF%FE）', '均 4xx（404/400），无 5xx 崩溃，后续请求正常');
    } catch (e) { record(id, name, 'abnormal', 'fail', '畸形 id 全家桶', '遍历编码/超长/NUL 等 4xx 且服务存活；URIError 类畸形编码（%FF%FE）理想应为 4xx', `${e.message}；服务本身存活（后续请求 200）`, 'low'); }
  })();

  // ── T6-13 abnormal：下载不存在任务 ──
  await (async () => {
    const id = 'T6-13', name = '直链下载不存在任务：匿名凭据统一 401，有效 Bearer 才 404';
    try {
      // F-58 口径（download.routes.mjs 401/404 分流）：
      //   未认证（无/错 token）→ 一律 401，绝不回 404——否则「404=任务不存在」成为匿名任务存在性探测面；
      //   已认证（有效 Bearer）→ 404 {error:"任务不存在"}（登录者理应知道任务在不在，不误导为「未授权」）。
      // 该口径在 v0.1.0 从「匿名也 404」收紧为「匿名 401」：早期冻结用例断言 404 属探测面泄漏，已随 finding #38 修正。
      const r = await raw(dlUrl('zzzznotexist99', 'a'.repeat(32)));
      check(r.status === 401, `匿名+伪造 token 下载不存在任务应 401（不确认任务存在性），实际 ${r.status} ${j(r.buf.toString('utf8', 0, 120))}`);
      const body = JSON.parse(r.buf.toString('utf8') || '{}');
      check((body.error || '').includes('未授权'), `错误信息应为 未授权，实际 ${j(body)}`);
      const withAuth = await raw(dlUrl('zzzznotexist99', 'a'.repeat(32)), { headers: { Authorization: `Bearer ${sb.token}` } });
      check(withAuth.status === 404, `有效 Bearer 下载不存在任务应 404，实际 ${withAuth.status} ${j(withAuth.buf.toString('utf8', 0, 120))}`);
      const body2 = JSON.parse(withAuth.buf.toString('utf8') || '{}');
      check((body2.error || '').includes('任务不存在'), `错误信息应为 任务不存在，实际 ${j(body2)}`);
      E(`GET /api/tasks/zzzznotexist99/download?token=<32hex>（匿名）→ ${r.status} ${r.buf.toString('utf8', 0, 80)}；同 URL 带有效 Bearer → ${withAuth.status} ${withAuth.buf.toString('utf8', 0, 80)}`);
      record(id, name, 'abnormal', 'pass', 'GET /api/tasks/zzzznotexist99/download?token=<32hex>（匿名）；同 URL 补 Authorization: Bearer <有效会话>', '匿名凭据一律 401 {error:"未授权"}（不向匿名者确认任务是否存在）；有效 Bearer → 404 {error:"任务不存在"}（已登录不误导为未授权）');
    } catch (e) { record(id, name, 'abnormal', 'fail', '下载不存在任务（匿名 / 有效 Bearer 两种凭据）', '匿名 401；有效 Bearer 404', e.message, 'low'); }
  })();

  // ── T6-14 abnormal：无效 token 三连 ──
  await (async () => {
    const id = 'T6-14', name = '直链下载无效 token（错误 token / 他任务 token / 空 token）→ 401';
    try {
      check(URL_ID && urlTaskToken, '前置失败：url 任务缺失');
      const kwTask = (urlTaskList.json?.tasks || []).find(t => t.type === 'keyword');
      const wrong = await raw(dlUrl(URL_ID, 'f'.repeat(32)));
      check(wrong.status === 401, `错误 token 应 401，实际 ${wrong.status} ${wrong.buf.toString('utf8', 0, 80)}`);
      E(`?token=<32 个 f> → ${wrong.status} ${wrong.buf.toString('utf8', 0, 60)}`);
      let cross = null;
      if (kwTask?.downloadToken) {
        cross = await raw(dlUrl(URL_ID, kwTask.downloadToken));
        check(cross.status === 401, `他任务 downloadToken 应 401（token 与任务绑定），实际 ${cross.status}`);
        E(`?token=<keyword 任务的 downloadToken> → ${cross.status} ${cross.buf.toString('utf8', 0, 60)}`);
      }
      const empty = await raw(dlUrl(URL_ID, ''));
      check(empty.status === 401, `空 token 应 401，实际 ${empty.status}`);
      E(`?token=（空）→ ${empty.status} ${empty.buf.toString('utf8', 0, 60)}`);
      record(id, name, 'abnormal', 'pass', `对 url 任务下载端点分别用 伪造 token / keyword 任务的 downloadToken / 空 token（均不带 Bearer）`, '三轨校验（sha256 ‖ DB 明文 ‖ _task.json 明文）均不命中 → 401 {error:"未授权"}');
    } catch (e) { record(id, name, 'abnormal', 'fail', '直链下载无效 token', '401 未授权', e.message, 'high'); }
  })();

  // ── T6-15 abnormal：无 token 且未登录 ──
  await (async () => {
    const id = 'T6-15', name = '直链下载无 token 且未登录 → 401';
    try {
      check(URL_ID, '前置失败：url 任务缺失');
      const none = await raw(dlUrl(URL_ID, undefined));
      check(none.status === 401, `无 token 无登录应 401，实际 ${none.status} ${none.buf.toString('utf8', 0, 80)}`);
      const body = JSON.parse(none.buf.toString('utf8') || '{}');
      check((body.error || '').includes('未授权'), `错误信息应为 未授权，实际 ${j(body)}`);
      const garbage = await raw(dlUrl(URL_ID, undefined), { headers: { Authorization: 'Bearer deadbeef' } });
      check(garbage.status === 401, `无效 Bearer 亦应 401，实际 ${garbage.status}`);
      E(`GET download（无任何凭据）→ ${none.status} ${none.buf.toString('utf8', 0, 60)}；GET download（Authorization: Bearer deadbeef）→ ${garbage.status}`);
      record(id, name, 'abnormal', 'pass', 'GET /api/tasks/<id>/download（无 query token、无 Authorization；再补一枪伪造 Bearer）', '均 401 {error:"未授权"}（§14.3.6 直链必须持有效 token）');
    } catch (e) { record(id, name, 'abnormal', 'fail', '无 token 未登录下载', '401 未授权', e.message, 'high'); }
  })();

  // ── T6-16 interaction：状态流转 + logs 只追加 + 旧词表 ──
  await (async () => {
    const id = 'T6-16', name = '状态流转 running→done 与 logs 只追加（旧轮询游标语义）';
    try {
      const cr = await api('POST', '/api/crawl', { url: `${sb.fixtureUrl}?c=append-only` });
      check(cr.status === 200 && cr.json?.jobId, `POST /api/crawl 应 200，实际 ${cr.status} ${j(cr.json)}`);
      const jobId = cr.json.jobId;
      E(`POST /api/crawl {url:${sb.fixtureUrl}?c=append-only} → 200 {jobId:${jobId}}`);
      const snapshots = [];
      const statusSeen = new Set();
      const deadline = Date.now() + CRAWL_TIMEOUT;
      let done = false;
      while (Date.now() < deadline && !done) {
        const r = await api('GET', `/api/jobs/${encodeURIComponent(jobId)}`);
        if (r.status === 200) {
          statusSeen.add(r.json.status);
          snapshots.push({ t: Date.now(), status: r.json.status, logs: r.json.logs || [] });
          if (r.json.status === 'done' || r.json.status === 'error') done = true;
        }
        await new Promise(res => setTimeout(res, 250));
      }
      check(done, `任务应到终态，实际最后状态=${[...statusSeen].join(',')}`);
      check([...statusSeen].every(s => OLD_STATUS_VOCAB.includes(s)), `流转全程只应出现旧词表状态，实际 ${[...statusSeen].join(',')}（DB 原值 queued/completed 泄漏）`);
      E(`状态序列：${snapshots.map(s => s.status).join(' → ')}（${snapshots.length} 次采样，全程旧词表=${[...statusSeen].every(s => OLD_STATUS_VOCAB.includes(s))}）`);
      // 只追加：前一快照必须是后一快照前缀（key=level|msg|ts）
      const key = l => `${l.level}|${l.msg}|${l.ts}`;
      let appendOk = true, breachAt = -1;
      for (let i = 1; i < snapshots.length; i++) {
        const prev = snapshots[i - 1].logs.map(key), cur = snapshots[i].logs.map(key);
        for (let k = 0; k < prev.length; k++) if (prev[k] !== cur[k]) { appendOk = false; breachAt = i; break; }
        if (!appendOk) break;
      }
      check(appendOk, `logs 应只追加（旧前端 lastLen 游标依赖），第 ${breachAt} 次采样出现改写`);
      E(`logs 只追加校验：${snapshots.length} 次快照，长度 ${snapshots[0].logs.length}→${snapshots.at(-1).logs.length}，前缀一致=${appendOk}`);
      record(id, name, 'interaction', 'pass', 'POST /api/crawl 第二个 url 任务 → 每 250ms 采样 GET /api/jobs/:id 直至终态 → 校验状态词表与 logs 前缀一致性', '全程 status∈{running,done}（无 DB 原值泄漏）；logs 单调只追加（旧前端游标语义成立）');
    } catch (e) { record(id, name, 'interaction', 'fail', 'url 任务轮询采样', '旧词表流转 + logs 只追加', e.message, 'medium'); }
  })();

  // ── T6-17 interaction：logout 吊销旧 token ──
  await (async () => {
    const id = 'T6-17', name = '/api/logout 吊销旧 token → 401 → 重新登录恢复';
    try {
      const lg = await api('POST', '/api/login', { password: 'admin123' }, null);
      check(lg.status === 200 && lg.json?.token, `登录应 200 token，实际 ${lg.status} ${j(lg.json)}`);
      const tok = lg.json.token;
      E(`POST /api/login → 200 token=${tok.slice(0, 10)}…`);
      const before = await api('GET', '/api/tasks', undefined, tok);
      check(before.status === 200, `logout 前 /api/tasks 应 200，实际 ${before.status}`);
      const out = await api('POST', '/api/logout', undefined, tok);
      check(out.status === 200 && out.json?.ok === true, `logout 应 200 {ok:true}，实际 ${out.status} ${j(out.json)}`);
      E(`POST /api/logout（该 token）→ 200 ${j(out.json)}`);
      const after = await api('GET', '/api/tasks', undefined, tok);
      check(after.status === 401, `logout 后旧 token 应 401，实际 ${after.status} ${j(after.json)}`);
      E(`GET /api/tasks（已吊销 token）→ ${after.status} ${j(after.json)}`);
      const relg = await api('POST', '/api/login', { password: 'admin123' }, null);
      check(relg.status === 200 && relg.json?.token, `重新登录应 200，实际 ${relg.status}`);
      const again = await api('GET', '/api/tasks', undefined, relg.json.token);
      check(again.status === 200, `新 token 应恢复访问，实际 ${again.status}`);
      E(`重新登录后 GET /api/tasks → ${again.status}（恢复）`);
      record(id, name, 'interaction', 'pass', 'POST /api/login → GET /api/tasks(200) → POST /api/logout → GET /api/tasks(旧 token) → 重新登录 → GET /api/tasks', 'logout 前 200；logout 200{ok:true}；旧 token 即刻 401；重新登录恢复 200');
    } catch (e) { record(id, name, 'interaction', 'fail', 'logout→401→re-login', '吊销与恢复', e.message, 'medium'); }
  })();

  // ── T6-18 interaction：未登录/伪造 token 越权 + 直链 token 仍可用 ──
  await (async () => {
    const id = 'T6-18', name = '越权：未登录/伪造 token 访问受保护接口 401；持有效 downloadToken 直链（未登录）仍 200';
    try {
      check(URL_ID, '前置失败：url 任务缺失');
      const d1 = await api('GET', `/api/tasks/${encodeURIComponent(URL_ID)}`, undefined, '');
      check(d1.status === 401, `未登录读任务详情应 401，实际 ${d1.status} ${j(d1.json, 100)}`);
      const d2 = await api('GET', '/api/tasks', undefined, '');
      check(d2.status === 401, `未登录读任务列表应 401，实际 ${d2.status}`);
      const d3 = await api('GET', `/api/jobs/${encodeURIComponent(URL_ID)}`, undefined, '');
      check(d3.status === 401, `未登录读 jobs 详情应 401，实际 ${d3.status}`);
      const op = await api('GET', '/api/output', undefined, '');
      check(op.status === 401, `未登录读产物目录应 401，实际 ${op.status} ${j(op.json, 100)}`);
      const fg = await api('GET', `/api/tasks/${encodeURIComponent(URL_ID)}`, undefined, 'deadbeefdeadbeefdeadbeefdeadbeef');
      check(fg.status === 401, `伪造 Bearer 读任务详情应 401，实际 ${fg.status}`);
      E(`未登录访问：tasks/:id → ${d1.status}；tasks 列表 → ${d2.status}；jobs/:id → ${d3.status}；output → ${op.status}；伪造 Bearer → ${fg.status}`);

      const dl1 = await raw(dlUrl(URL_ID, undefined));
      check(dl1.status === 401, `未登录且无 query token 下载应 401，实际 ${dl1.status}`);
      E(`未登录直链下载（无 query token）→ ${dl1.status} ${dl1.buf.toString('utf8', 0, 60)}`);
      const dl2 = await raw(dlUrl(URL_ID, urlTaskToken));
      check(dl2.status === 200, `持有效 downloadToken 直链下载（无 Bearer）应 200（token 即凭证，§14.3.6 刻意设计），实际 ${dl2.status} ${dl2.buf.toString('utf8', 0, 60)}`);
      E(`持有效 downloadToken 直链下载（未登录）→ ${dl2.status}（${dl2.buf.length} bytes）——§14.3.6/§6.2 刻意设计：token 即凭证，存量直链不失效`);
      // 阳性对照：有效登录 Bearer 恢复访问
      const lg = await api('POST', '/api/login', { password: 'admin123' }, null);
      check(lg.status === 200 && lg.json?.token, `重新登录应 200，实际 ${lg.status}`);
      const ok1 = await api('GET', `/api/tasks/${encodeURIComponent(URL_ID)}`, undefined, lg.json.token);
      check(ok1.status === 200, `有效登录 Bearer 读任务详情应 200（对照），实际 ${ok1.status}`);
      record(id, name, 'interaction', 'pass', '未登录/伪造 Bearer 依次访问 tasks/:id、tasks 列表、jobs/:id、/api/output → 直链下载（无凭据 / 持有效 downloadToken）→ 重新登录对照',
        '未登录与伪造 token 一律 401；未登录无 token 下载 401；持有效 downloadToken 下载 200（token 即凭证、存量直链不失效）；有效登录恢复 200');
    } catch (e) { record(id, name, 'interaction', 'fail', '未登录/伪造 token 越权访问', '401 隔离 + 直链 token 仍可用', e.message, 'high'); }
  })();

  // ── T6-19 interaction：status 过滤 + 分页 ──
  await (async () => {
    const id = 'T6-19', name = 'GET /api/tasks?status=（旧词过滤）与 limit/offset 分页';
    try {
      const all = await api('GET', '/api/tasks?limit=50');
      const total = (all.json?.tasks || []).length;
      check(total >= 2, `前置：至少 2 个任务，实际 ${total}`);
      const done = await api('GET', '/api/tasks?status=done');
      check(done.status === 200, `status=done 应 200，实际 ${done.status}`);
      check((done.json?.tasks || []).every(t => t.status === 'done'), `status=done 过滤后应全为 done，实际 ${j(done.json?.tasks?.map(t => t.status))}`);
      check((done.json?.tasks || []).length >= 1, `应有 done 任务被过滤出，实际 ${done.json?.tasks?.length}`);
      E(`GET /api/tasks?status=done → 200，${done.json.tasks.length} 行全为 done（总数 ${total}）`);
      const running = await api('GET', '/api/tasks?status=running');
      check((running.json?.tasks || []).every(t => t.status === 'running'), `status=running 过滤异常：${j(running.json?.tasks?.map(t => t.status))}`);
      const bogus = await api('GET', '/api/tasks?status=bogusword');
      check(bogus.status === 200 && (bogus.json?.tasks || []).length === 0, `未知过滤词应 200 空列表，实际 ${bogus.status} ${j(bogus.json?.tasks)}`);
      E(`GET /api/tasks?status=running → ${running.json.tasks.length} 行；?status=bogusword → ${bogus.json.tasks.length} 行（未知词安全空集）`);
      const p1 = await api('GET', '/api/tasks?limit=1&offset=0');
      const p2 = await api('GET', '/api/tasks?limit=1&offset=1');
      check((p1.json?.tasks || []).length === 1 && (p2.json?.tasks || []).length === 1, `分页各应 1 行，实际 ${p1.json?.tasks?.length}/${p2.json?.tasks?.length}`);
      check(p1.json.tasks[0].id !== p2.json.tasks[0].id, `offset=1 应翻页到不同任务，实际 ${p1.json.tasks[0].id} vs ${p2.json.tasks[0].id}`);
      E(`?limit=1&offset=0 → id=${p1.json.tasks[0].id}；?limit=1&offset=1 → id=${p2.json.tasks[0].id}（不同行，分页生效）`);
      record(id, name, 'interaction', 'pass', 'GET /api/tasks?status=done / ?status=running / ?status=bogusword / ?limit=1&offset=0 / ?limit=1&offset=1（登录态）',
        'done 过滤全为 done；未知词 200 空集；limit/offset 正确翻页（旧词表 done/running/error 与 DB 原值均可作过滤入参，OLD_TO_RAW 映射）');
    } catch (e) { record(id, name, 'interaction', 'fail', 'status 过滤 + 分页', '过滤与翻页正确', e.message, 'low'); }
  })();

  // ── T6-20 blocked：LLM 依赖路径 ──
  // 契约用例【LLM 未配置降级】而非跳过：本沙箱恒无 LLM key，验证的是 keyword 真实自主发现链路的
// 确定性退化（llmAgent 无 key 直接 docsUrl=null），其降级行为由 T6-10 覆盖。
record('T6-20', '【LLM 未配置降级】keyword 真实自主发现全链路（LLM 联网搜索 → docsUrl → 决策 → 爬取）与 autoTune', 'normal', 'blocked',
    '未执行：需 POST /api/crawl {keyword} 走真实 LLM 自主发现（discoverOfficialDocs）',
    'LLM 配置后：发现官方文档入口 → 决策通道 → 完成抓取',
    'blocked：沙箱由 harness 强制 LLM_API_KEY/LLM_BASE_URL/LLM_MODEL 为空（tests/e2e-harness.mjs:112），且本环境无可用 LLM 服务与 key；llmAgent.mjs:326-329 无 key 直接返回 docsUrl=null，keyword 真实发现链路无法触发。T6-10 已覆盖其无 key 确定性退化行为；autoTune 同理属 LLM 依赖路径，一并 blocked');
}

// ───────────────────────── 收尾 ─────────────────────────
main().then(async () => {
  console.log('\n──────── 收尾：杀进程树（目录保留作证据）────────');
  let adminState = 'not-running';
  try { adminState = await sb.stopAdmin(); } catch (e) { adminState = `stopAdmin 异常：${e.message}`; }
  let fixtureState = 'not-running';
  try { fixtureState = await sb.stopFixture(); } catch (e) { fixtureState = `stopFixture 异常：${e.message}`; }
  let portClosed = false;
  try { const r = await fetch(sb.baseUrl + '/', { signal: AbortSignal.timeout(2000) }); portClosed = r.status !== 200; } catch { portClosed = true; }
  console.log(`stopAdmin=${adminState}，stopFixture=${fixtureState}，admin 端口已释放=${portClosed}，沙箱目录保留=${sb.root}`);

  const passed = results.filter(r => r.status === 'pass').length;
  const failed = results.filter(r => r.status === 'fail').length;
  const blocked = results.filter(r => r.status === 'blocked').length;
  for (const r of results) {
    console.log(`CASE-RESULT ${JSON.stringify({ id: r.id, status: r.status })}`);
    if (r.status === 'fail') console.log(`✗ ${r.id} ${r.name}\n    ${String(r.actual).split('\n').join('\n    ')}`);
    if (r.status === 'blocked') console.log(`⊘ ${r.id} ${r.name}\n    ${String(r.actual).split('\n').join('\n    ')}`);
  }
  console.log(`\n══ 结果：${results.length} 用例 ｜ pass=${passed} fail=${failed} blocked=${blocked} ══`);

  const { fileURLToPath } = await import('node:url');
  const { dirname: dn, resolve } = await import('node:path');
  // 结果落 data/tmp-e2e-results/legacy-compat/（data/ 已入 .gitignore），不再写入 tests/ 源码树
  const resultDir = join(resolve(dn(fileURLToPath(import.meta.url)), '..', '..', '..'), 'data', 'tmp-e2e-results', 'legacy-compat');
  await mkdir(resultDir, { recursive: true });
  const outPath = join(resultDir, 'results.json');
  await writeFile(outPath, JSON.stringify({ sandboxRoot: sb.root, adminPort: ADMIN_PORT, fixturePort: FIXTURE_PORT, adminState, fixtureState, portClosed, cases: results }, null, 2), 'utf8');
  console.log(`结果已写入 ${outPath}`);
  process.stdout.write('', () => process.exit(failed > 0 ? 1 : 0));
}).catch(e => {
  console.error('测试器异常退出：', e?.stack || e);
  if (sb) { try { sb.stopAdmin().catch(() => {}); } catch {} try { sb.stopFixture().catch(() => {}); } catch {} }
  process.exit(1);
});
