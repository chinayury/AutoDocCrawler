import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sandbox = mkdtempSync(join(tmpdir(), 'adc-admin-password-'));
for (const rel of ['src/config/configStore.mjs', 'src/core/paths.mjs', 'src/core/log.mjs']) {
  const dest = join(sandbox, rel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(root, rel), dest);
}
const entry = pathToFileURL(join(sandbox, 'src/config/configStore.mjs')).href;
const probe = `
import { checkAdminPassword, isDefaultAdminPassword } from ${JSON.stringify(entry)};
console.log(JSON.stringify({
  valid: checkAdminPassword(process.env.EXPECT_PASSWORD),
  invalid: checkAdminPassword('definitely-wrong-password'),
  isDefault: isDefaultAdminPassword(),
}));
`;

function run(env) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: sandbox,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

function parse(result) {
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

try {
  const custom = run({ ADMIN_PASSWORD: 'strong-password-123', EXPECT_PASSWORD: 'strong-password-123' });
  assert.equal(custom.status, 0, custom.stderr);
  assert.deepEqual(parse(custom), { valid: true, invalid: false, isDefault: false });

  const configDir = join(sandbox, 'data');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), '{}');
  const sparse = run({ ADMIN_PASSWORD: 'strong-password-456', EXPECT_PASSWORD: 'strong-password-456' });
  assert.equal(sparse.status, 0, sparse.stderr);
  assert.deepEqual(parse(sparse), { valid: true, invalid: false, isDefault: false });

  const persisted = run({ ADMIN_PASSWORD: '', EXPECT_PASSWORD: 'strong-password-456' });
  assert.equal(persisted.status, 0, persisted.stderr);
  assert.deepEqual(parse(persisted), { valid: true, invalid: false, isDefault: false });

  const existing = run({ ADMIN_PASSWORD: 'different-password-789', EXPECT_PASSWORD: 'strong-password-456' });
  assert.equal(existing.status, 0, existing.stderr);
  assert.deepEqual(parse(existing), { valid: true, invalid: false, isDefault: false });

  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ llmApiKey: 'enc:v1:invalid' }));
  const encrypted = run({ ADMIN_PASSWORD: 'strong-password-789', EXPECT_PASSWORD: 'strong-password-789' });
  assert.notEqual(encrypted.status, 0);
  assert.match(encrypted.stderr, /无法解密的敏感字段/);

  const short = run({ ADMIN_PASSWORD: 'short', EXPECT_PASSWORD: 'short' });
  assert.notEqual(short.status, 0);
  assert.match(short.stderr, /ADMIN_PASSWORD 至少需要 8 位字符/);

  rmSync(join(configDir, 'config.json'));
  const fallback = run({ ADMIN_PASSWORD: '', EXPECT_PASSWORD: 'admin123' });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.deepEqual(parse(fallback), { valid: true, invalid: false, isDefault: true });
  console.log('PASS admin password env injection and fallback');
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
