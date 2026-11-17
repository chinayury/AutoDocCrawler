// 离线 fixture 静态服务器：零外部依赖（node:http），启动后即可被本爬虫抓取
// 模拟一个真实文档站：扁平编号目录（MySQL 式，触发 numDepth 三线索策略）+ 正文 + 图片 + 待剥离的导航杂质
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const CT = {
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
};

export async function startFixture({ port = 8765 } = {}) {
  const server = createServer(async (req, res) => {
    let p = decodeURIComponent((req.url || '/').split('?')[0]);
    if (p === '/') p = '/index.html';
    const full = normalize(join(__dirname, p));
    if (!full.startsWith(__dirname)) { res.statusCode = 403; res.end('forbidden'); return; }
    try {
      const buf = await readFile(full);
      res.setHeader('Content-Type', CT[extname(full).toLowerCase()] || 'application/octet-stream');
      res.end(buf);
    } catch {
      res.statusCode = 404;
      res.end('Not Found: ' + p);
    }
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${port}/`;
      resolve({ url, close: () => new Promise(r => server.close(() => r())) });
    });
  });
}

// 允许直接 `node fixture-site/server.mjs` 启动查看
if (import.meta.url === `file://${process.argv[1]}`.replace(/\\/g, '/')) {
  startFixture().then(({ url }) => console.log(`fixture 站已启动: ${url}`));
}
