// The sign-in secret file (src/auth/secret-file.ts): made once, complete or not at all, the same
// secret for every process that starts at once, and refused when it is too short.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { SecretFileError, authSecret } from '../../dist/auth/secret-file.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-secret-file-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const dir = path.join(tmp, `d${++n}`);
  mkdirSync(dir, { mode: 0o700 });
  return dir;
};

test('made once (0600), then read back; the environment wins', () => {
  const dir = fresh();
  const first = authSecret(dir, {});
  assert.ok(first.length >= 32);
  assert.equal(statSync(path.join(dir, 'secret')).mode & 0o777, 0o600);
  assert.equal(authSecret(dir, {}), first);
  assert.equal(authSecret(dir, { FOLIWAKE_AUTH_SECRET: 'e'.repeat(40) }), 'e'.repeat(40));
  assert.deepEqual(readdirSync(dir), ['secret'], 'no temporary file left');
});

test('a short secret in the environment or the file is refused; a stray temporary file is ignored', () => {
  assert.throws(() => authSecret(fresh(), { FOLIWAKE_AUTH_SECRET: 'short' }), SecretFileError);
  const truncated = fresh();
  writeFileSync(path.join(truncated, 'secret'), 'abc', { mode: 0o600 });
  assert.throws(() => authSecret(truncated, {}), (e) => e instanceof SecretFileError && /shorter than 32/.test(e.message));
  const interrupted = fresh();
  writeFileSync(path.join(interrupted, '.secret.123.abcdef.tmp'), 'half', { mode: 0o600 });
  assert.ok(authSecret(interrupted, {}).length >= 32, 'an interrupted start leaves only a temporary file');
});

test('processes starting at once all get the one secret, none fails with EEXIST', async () => {
  const dir = fresh();
  const script = `const { authSecret } = await import(${JSON.stringify(path.join(REPO, 'dist/auth/secret-file.js'))}); process.stdout.write(authSecret(process.argv[1], {}));`;
  const run = () =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { env: { ...process.env, NODE_NO_WARNINGS: '1' } });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(err))));
    });
  const secrets = await Promise.all(Array.from({ length: 8 }, run));
  assert.equal(new Set(secrets).size, 1);
  assert.equal(readFileSync(path.join(dir, 'secret'), 'utf8').trim(), secrets[0]);
  assert.deepEqual(readdirSync(dir), ['secret']);
});
