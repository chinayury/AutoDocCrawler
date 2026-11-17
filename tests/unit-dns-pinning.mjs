// 受控 DNS + 本地 TCP fixture：应用 DNS 回公网，连接解析器回私网。
// 仅在测试中把已选择的地址路由到本机，记录连接实际消费的 IP；零外网。
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:http';

const originalLookup = dns.lookup;
const originalPromiseLookup = dnsPromises.lookup;
const originalConnect = net.connect;
const savedEnv = { loopback: process.env.FETCH_ALLOW_LOOPBACK, private: process.env.FETCH_ALLOW_PRIVATE };
const answers = new Map();
const selected = [];
const requests = [];
let port;
let timedFetch;
let assertPublicUrl;
let server;
const publicIp = '93.184.216.34';

before(async () => {
  process.env.FETCH_ALLOW_LOOPBACK = '0';
  delete process.env.FETCH_ALLOW_PRIVATE;
  dnsPromises.lookup = async (host, options) => {
    if (!host.endsWith('.pin.test')) return originalPromiseLookup(host, options);
    const answer = answers.get(host);
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer() : answer;
  };
  dns.lookup = (host, options, callback) => {
    if (!host.endsWith('.pin.test')) return originalLookup(host, options, callback);
    // 第二次（未经检查的）解析恶意切换到环回地址；应由钉扎 lookup 完全绕过。
    callback(null, options?.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4);
  };
  net.connect = function (options, ...rest) {
    if (!options?.host?.endsWith('.pin.test')) return originalConnect.call(this, options, ...rest);
    const lookup = options.lookup || dns.lookup;
    return originalConnect.call(this, {
      ...options,
      lookup(host, opts, cb) {
        lookup(host, opts, (err, value, family) => {
          if (err) return cb(err);
          const records = Array.isArray(value) ? value : [{ address: value, family }];
          selected.push({ host, records });
          // 受控网络路由：所有选中 IP 映射到同一无敏感数据的本地 fixture。
          cb(null, opts.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4);
        });
      },
    }, ...rest);
  };
  syncBuiltinESMExports();
  ({ timedFetch, assertPublicUrl } = await import('../src/crawler/httpInfra.mjs'));
  server = createServer((req, res) => {
    requests.push({ host: req.headers.host, path: req.url, cookie: req.headers.cookie, authorization: req.headers.authorization });
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `http://target.pin.test:${port}/done` });
    } else if (req.url === '/same-host') {
      answers.set('same.pin.test', [{ address: '169.254.169.254', family: 4 }]);
      res.writeHead(302, { Location: '/done' });
    } else if (req.url === '/slow') {
      setTimeout(() => res.end('late'), 150).unref();
      return;
    } else if (req.url === '/stream') {
      res.writeHead(200);
      res.write('first');
      setTimeout(() => res.end(' second'), 60).unref();
      return;
    }
    res.end('fixture body');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
after(async () => {
  dns.lookup = originalLookup;
  dnsPromises.lookup = originalPromiseLookup;
  net.connect = originalConnect;
  syncBuiltinESMExports();
  for (const [key, value] of [['FETCH_ALLOW_LOOPBACK', savedEnv.loopback], ['FETCH_ALLOW_PRIVATE', savedEnv.private]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});
const url = (host, path = '/') => `http://${host}.pin.test:${port}${path}`;
const allow = host => answers.set(`${host}.pin.test`, [{ address: publicIp, family: 4 }]);

test('连接消费已检查的公网 IP，DNS 再绑定不能选择环回；Host 与流式响应保留', async () => {
  allow('first');
  const res = await timedFetch(url('first'), { method: 'GET' });
  assert.equal(await res.text(), 'fixture body');
  assert.equal(selected.at(-1).records[0].address, publicIp);
  assert.equal(requests.at(-1).host, `first.pin.test:${port}`);
  assert.equal(res.url, url('first'));
});
test('关闭 dispatcher 不会截断已返回响应体', async () => {
  allow('stream');
  const res = await timedFetch(url('stream', '/stream'), { method: 'GET' });
  assert.equal(await res.text(), 'first second');
});
test('公网结论不缓存，同域后续变成私网在建连前拒绝', async () => {
  allow('cached');
  await assertPublicUrl(url('cached'));
  answers.set('cached.pin.test', [{ address: '10.0.0.1', family: 4 }]);
  const count = requests.length;
  await assert.rejects(timedFetch(url('cached')), { name: 'UrlPolicyError', nonRetryable: true });
  assert.equal(requests.length, count);
});
test('跨域重定向逐跳钉扎并剥离鉴权头', async () => {
  allow('source'); allow('target');
  const res = await timedFetch(url('source', '/redirect'), { method: 'GET', headers: { Cookie: 'a=b', Authorization: 'Bearer fixture' } });
  assert.equal(await res.text(), 'fixture body');
  assert.equal(selected.at(-1).host, 'target.pin.test');
  assert.equal(selected.at(-1).records[0].address, publicIp);
  assert.equal(requests.at(-1).cookie, undefined);
  assert.equal(requests.at(-1).authorization, undefined);
});
test('同域重定向 DNS 切换到元数据地址也必须复检', async () => {
  allow('same');
  const count = requests.length;
  await assert.rejects(timedFetch(url('same', '/same-host'), { method: 'GET' }), { name: 'UrlPolicyError' });
  assert.equal(requests.length, count + 1);
});
test('DNS 混合公网与私网答案拒绝，不能只检查首条', async () => {
  answers.set('mixed.pin.test', [{ address: publicIp, family: 4 }, { address: '169.254.169.254', family: 4 }]);
  await assert.rejects(timedFetch(url('mixed')), { name: 'UrlPolicyError' });
});
test('空 DNS 答案和 DNS 失败均 fail closed', async () => {
  answers.set('empty.pin.test', []);
  answers.set('failed.pin.test', new Error('fixture DNS failure'));
  for (const host of ['empty', 'failed']) await assert.rejects(timedFetch(url(host)), { name: 'UrlPolicyError' });
});
test('默认放行环回与显式私网授权仍生效；开关现读', async () => {
  delete process.env.FETCH_ALLOW_LOOPBACK;
  const res = await timedFetch(`http://127.0.0.1:${port}`, { method: 'GET' });
  assert.equal(await res.text(), 'fixture body');
  process.env.FETCH_ALLOW_LOOPBACK = '0';
  await assert.rejects(timedFetch(`http://127.0.0.1:${port}`), { name: 'UrlPolicyError' });
  process.env.FETCH_ALLOW_PRIVATE = '1';
  answers.set('private.pin.test', [{ address: '10.0.0.1', family: 4 }]);
  try {
    const allowed = await timedFetch(url('private'), { method: 'GET' });
    assert.equal(await allowed.text(), 'fixture body');
    assert.equal(selected.at(-1).records[0].address, '10.0.0.1');
  } finally { delete process.env.FETCH_ALLOW_PRIVATE; }
});
test('manual 重定向保持原行为，不请求 Location', async () => {
  allow('manual');
  const count = requests.length;
  const res = await timedFetch(url('manual', '/redirect'), { redirect: 'manual', method: 'GET' });
  assert.equal(res.status, 302);
  await res.body.cancel();
  assert.equal(requests.length, count + 1);
});
test('取消与超时传播，连接资源可关闭', async () => {
  allow('abort'); allow('timeout');
  await assert.rejects(timedFetch(url('abort'), { signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(timedFetch(url('timeout', '/slow'), { timeout: 30, method: 'GET' }));
});
