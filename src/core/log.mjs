// 统一彩色日志 + 进度 + 订阅机制（供管理后台实时推送爬取日志）
const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m', gray: '\x1b[90m',
};
const c = (col, s) => `${C[col]}${s}${C.reset}`;
const ts = () => new Date().toISOString().slice(11, 19);

const subscribers = new Set();

// 订阅日志；返回取消订阅函数。cb({level, msg, ts})
export function subscribe(cb) {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}
function emit(level, msg) {
  const payload = { level, msg, ts: Date.now() };
  for (const cb of subscribers) { try { cb(payload); } catch {} }
}

export const log = {
  info: (msg) => { console.log(`${c('gray', ts())} ${c('cyan', 'i')} ${msg}`); emit('info', msg); },
  ok:   (msg) => { console.log(`${c('gray', ts())} ${c('green', '✓')} ${msg}`); emit('ok', msg); },
  warn: (msg) => { console.log(`${c('gray', ts())} ${c('yellow', '!')} ${msg}`); emit('warn', msg); },
  err:  (msg) => { console.log(`${c('gray', ts())} ${c('red', '✗')} ${msg}`); emit('err', msg); },
  step: (msg) => { console.log(`\n${c('bold', c('magenta', '▶ ' + msg))}`); emit('step', msg); },
  head: (msg) => { console.log(`\n${c('bold', c('blue', '══ ' + msg + ' ══'))}`); emit('head', msg); },
  progress: (i, n, msg) => { console.log(`${c('gray', ts())} ${c('blue', '[')}${i}/${n}${c('blue', ']')} ${msg}`); emit('progress', `[${i}/${n}] ${msg}`); },
  dim:  (msg) => { console.log(`${c('gray', '  ' + msg)}`); emit('dim', msg); },
  raw:  (msg) => { console.log(msg); emit('raw', msg); },
};
