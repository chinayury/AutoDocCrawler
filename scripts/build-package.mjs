// 源码包构建脚本：只含部署运行所需文件，排除密钥/数据库/产物/依赖/日志/沙箱。
// 用法：node scripts/build-package.mjs
// 说明：Windows 上用 PowerShell Compress-Archive 打包（零外部依赖）；
//       非 Windows 回退到系统 tar（gzip 单文件包，解压后结构一致）。
import { createWriteStream } from 'node:fs';
import { stat, mkdtemp, cp, rm, writeFile } from 'node:fs/promises';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const name = `app_${stamp}.zip`;
const out = join(ROOT, '..', name); // 仓库同级

// 打包白名单（部署必需）
const INCLUDE = [
  'run.mjs', 'package.json', 'package-lock.json',
  'README.md', 'CHANGELOG.md', 'VERSION',
  '.env.example', '.gitignore', '.dockerignore',
  'Dockerfile', 'docker-compose.yml',
  'src', 'public', 'fixture-site', 'tests', 'docs', 'docs-archive', 'scripts',
];
// 大体积/生成物/敏感（即使在上面的目录里也不进包）
const EXCLUDE_DIRS = new Set(['node_modules', 'data', 'output', 'targets', 'backup', '.zcode']);
const EXCLUDE_GLOBS = [/\.log$/, /\.bak$/, /\.zip$/, /^\.env$/,
  /results.*\.json$/, /t3-result\.json$/];

// 暂存干净副本 → 打包 → 删除暂存（保证排除规则精确，不受压缩工具开关差异影响）
const stage = await mkdtemp(join(tmpdir(), 'adc-pkg-'));
console.log('staging ->', stage);
async function copyTree(rel) {
  const from = join(ROOT, rel);
  const st = await stat(from).catch(() => null);
  if (!st) { console.error('MISSING', rel); return; }
  if (st.isDirectory()) {
    await cp(from, join(stage, rel), {
      recursive: true,
      filter: (src) => {
        const r = relative(ROOT, src).replace(/\\/g, '/');
        const base = r.split('/').pop() || '';
        if (EXCLUDE_DIRS.has(base)) return false;
        if (EXCLUDE_GLOBS.some((re) => re.test(base))) return false;
        return true;
      },
    });
  } else {
    await cp(from, join(stage, rel));
  }
  console.log('  +', rel);
}
for (const item of INCLUDE) await copyTree(item);

console.log('packing ->', out);
if (process.platform === 'win32') {
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    `Compress-Archive -Path '${stage}\\*' -DestinationPath '${out}' -Force`,
  ], { stdio: 'inherit' });
} else {
  execFileSync('tar', ['-czf', out.replace(/\.zip$/, '.tar.gz'), '-C', stage, '.'], { stdio: 'inherit' });
}
await rm(stage, { recursive: true, force: true });

const finalPath = process.platform === 'win32' ? out : out.replace(/\.zip$/, '.tar.gz');
const st = await stat(finalPath);
const finalName = finalPath.split(/[\\/]/).pop();
console.log(`DONE ${finalName} ${(st.size / 1024).toFixed(1)} KB`);

// 内容清单（供人工核对无敏感文件）
const listCmd = process.platform === 'win32'
  ? ['powershell', '-NoProfile', '-Command',
     `Add-Type -A System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::OpenRead('${finalPath}').Entries | ForEach-Object { $_.FullName } | Sort-Object`]
  : ['tar', '-tzf', finalPath];
const list = execFileSync(listCmd[0], listCmd.slice(1), { encoding: 'utf8' });
const entries = list.split(/\r?\n/).filter(Boolean);
const sensitive = entries.filter((e) => /(^|\/)(\.env|.*\.log|.*\.bak)$/.test(e) || /(^|\/)(data|output|node_modules)\//.test(e));
console.log(`--- entries: ${entries.length} ---`);
console.log(sensitive.length === 0 ? '敏感文件检查：通过（无 .env/日志/数据库/产物/依赖）' : '敏感文件检查：发现异常条目！\n' + sensitive.join('\n'));
const top = [...new Set(entries.map((e) => e.replace(/\\/g, '/').split('/')[0]))].sort();
console.log('顶层条目：', top.join(' '));

