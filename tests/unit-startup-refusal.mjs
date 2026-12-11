import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'adc-startup-refusal-'));
try {
  for (const rel of ['run.mjs', 'package.json', 'VERSION']) {
    copyFileSync(join(root, rel), join(sandbox, rel));
  }
  cpSync(join(root, 'src'), join(sandbox, 'src'), { recursive: true });
  cpSync(join(root, 'public'), join(sandbox, 'public'), { recursive: true });
  symlinkSync(join(root, 'node_modules'), join(sandbox, 'node_modules'), 'junction');

  const result = spawnSync(process.execPath, ['run.mjs', 'admin', '--port', '38999'], {
    cwd: sandbox,
    env: { ...process.env, HOST: '0.0.0.0', ADMIN_PASSWORD: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /安全拒绝启动/);
  console.log('PASS non-loopback default password startup refusal');
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
