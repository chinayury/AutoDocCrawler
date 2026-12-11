// node scripts/build-package.mjs [--output-dir 目录]；默认输出到项目同级。
// Windows 使用系统 bsdtar，Linux 使用 tar 和 Python 3 标准库 zipfile。输出目录须支持硬链接。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, rm, unlink } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--output-dir' || !args[1])) {
  throw new Error('用法：node scripts/build-package.mjs [--output-dir 目录]');
}
const out = args.length ? resolve(args[1]) : dirname(root);
const files = ['run.mjs', 'package.json', 'package-lock.json', 'VERSION', 'README.md', 'LICENSE', 'CHANGELOG.md',
  'CONTRIBUTING.md', 'ROADMAP.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md',
  '.github/workflows/ci.yml', '.github/workflows/release.yml',
  '.env.example', '.gitattributes', '.gitignore', '.dockerignore', 'Dockerfile', 'docker-compose.yml'];
const trees = ['src', 'public', 'fixture-site', 'tests', 'docs', 'scripts'];
const excludedDirs = new Set(['node_modules', 'docs-archive', 'data', 'output', 'targets', 'backup',
  'build', 'dist', 'release', 'target', 'test-results', '__pycache__', 'tmp', 'temp', 'secrets']);
// 只分发源码、说明和静态资源。引入新资源格式时同步扩充白名单。
const sourceExt = new Set(['.mjs', '.js', '.md', '.py', '.css', '.html', '.svg', '.png', '.jpg', '.webp', '.gif']);

const tracked = existsSync(join(root, '.git'))
  ? new Set(execFileSync('git', ['ls-files', '-z', '--', ...files, ...trees], {cwd: root, encoding: 'utf8'}).split('\0'))
  : null;

function allowedName(name) {
  name = name.toLowerCase();
  return !name.startsWith('.') && !excludedDirs.has(name) && !/(?:-secrets$|^tmp[-_])/.test(name);
}

function deliverable(rel) {
  if (files.includes(rel)) return true;
  const parts = rel.split('/');
  return trees.includes(parts[0]) && parts.every(allowedName) && sourceExt.has(extname(rel).toLowerCase());
}

async function stageFile(rel, stage, manifest) {
  if (tracked && !tracked.has(rel)) throw new Error('交付文件未纳入 Git：' + rel);
  const source = join(root, rel);
  if (!(await lstat(source)).isFile()) throw new Error('交付项不是普通文件：' + rel);
  const dest = join(stage, rel);
  await mkdir(dirname(dest), {recursive: true});
  await copyFile(source, dest);
  manifest.set(rel, await digest(dest));
}

async function stageTree(rel, stage, manifest) {
  if (!(await lstat(join(root, rel))).isDirectory()) throw new Error('交付目录无效：' + rel);
  for (const entry of await readdir(join(root, rel), {withFileTypes: true})) {
    if (!allowedName(entry.name)) continue;
    const child = rel + '/' + entry.name;
    if (entry.isDirectory()) {
      await stageTree(child, stage, manifest);
    } else if (deliverable(child) && (!tracked || tracked.has(child))) {
      await stageFile(child, stage, manifest);
    }
  }
}

async function digest(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

async function verifyTree(dir, prefix, remaining) {
  for (const item of await readdir(dir, {withFileTypes: true})) {
    const rel = prefix + item.name;
    const path = join(dir, item.name);
    if (item.isDirectory()) {
      await verifyTree(path, rel + '/', remaining);
    } else {
      if (!item.isFile() || remaining.get(rel) !== await digest(path)) throw new Error('解包内容不符：' + rel);
      remaining.delete(rel);
    }
  }
}

await mkdir(out, {recursive: true});
const work = await mkdtemp(join(out, '.adc-build-'));
try {
  const stage = join(work, 'source');
  const manifest = new Map();
  for (const rel of files) await stageFile(rel, stage, manifest);
  for (const rel of trees) {
    const before = manifest.size;
    await stageTree(rel, stage, manifest);
    if (before === manifest.size) throw new Error('交付目录为空：' + rel);
  }
  for (const rel of tracked ?? []) {
    if (deliverable(rel) && !manifest.has(rel)) throw new Error('缺少已跟踪的交付文件：' + rel);
  }
  const version = (await readFile(join(stage, 'VERSION'), 'utf8')).trim().replace(/^v/, '');
  const pkg = JSON.parse(await readFile(join(stage, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(stage, 'package-lock.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ||
      [pkg.version, lock.version, lock.packages?.['']?.version].some(value => value !== version)) {
    throw new Error('VERSION、package.json 与 package-lock.json 的版本声明不一致或无效');
  }

  const names = ['win64.zip', 'linux64.tar.gz'].map(suffix => 'AutoDocCrawler-' + version + '-' + suffix);
  const [zip, tgz] = names.map(name => join(work, name));
  const windows = process.platform === 'win32';
  if (windows) execFileSync('tar', ['--format=zip', '--options', 'zip:hdrcharset=UTF-8', '-cf', zip, '-C', stage, '.']);
  else execFileSync('python3', ['-I', '-X', 'utf8', '-m', 'zipfile', '-c', zip, '.'], {cwd: stage});
  execFileSync('tar', ['-czf', tgz, '-C', stage, '.']);

  for (const archive of [zip, tgz]) {
    const check = await mkdtemp(join(work, 'check-'));
    if (archive === zip && !windows) execFileSync('python3', ['-I', '-X', 'utf8', '-m', 'zipfile', '-e', archive, check]);
    else execFileSync('tar', ['-xf', archive, '-C', check]);
    const remaining = new Map(manifest);
    await verifyTree(check, '', remaining);
    if (remaining.size) throw new Error('解包缺少交付文件：' + remaining.keys().next().value);
  }
  // 两个进程以同一顺序竞争首个硬链接；创建是排他的，同名旧包不会被覆盖。
  const published = [];
  try {
    for (const name of names) {
      const dest = join(out, name);
      await link(join(work, name), dest);
      published.push(dest);
    }
  } catch (err) {
    for (const dest of published) await unlink(dest);
    throw err;
  }
  for (const name of names) console.log(name + '  (' + manifest.size + ' 个文件已逐项校验)');
} finally {
  await rm(work, {recursive: true, force: true});
}
