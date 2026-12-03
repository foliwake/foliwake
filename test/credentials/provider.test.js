// The credential resolver (src/credentials/provider.ts): the environment wins over stored values;
// stored values are private files written whole; a damaged file is refused without its text.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { CredentialStoreError, credentialProviderFor } from '../../dist/credentials/provider.js';
import { credentialsDirOf } from '../../dist/credentials/file-backend.js';

const SECRET = 'stored-secret-value-0123456789';
const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function freshDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-credentials-'));
  dirs.push(dir);
  return path.join(dir, 'credentials');
}

const ref = (name) => ({ site: 'acme', name });

test('the environment wins over a stored value; describe says where a value comes from', async () => {
  const dir = await freshDir();
  const env = {};
  const provider = credentialProviderFor(env, { dir });
  assert.equal(await provider.resolve(ref('DRIVE_KEY')), null);
  assert.deepEqual(await provider.describe('DRIVE_KEY'), { set: false, source: null });
  await provider.set('DRIVE_KEY', SECRET, { by: 'account:owner' });
  assert.equal(await provider.resolve(ref('DRIVE_KEY')), SECRET);
  const stored = await provider.describe('DRIVE_KEY');
  assert.deepEqual([stored.set, stored.source, stored.by], [true, 'file', 'account:owner']);
  assert.match(stored.updatedAt, /^\d{4}-\d\d-\d\dT/);
  env.DRIVE_KEY = 'from-the-environment-value';
  assert.equal(await provider.resolve(ref('DRIVE_KEY')), 'from-the-environment-value');
  assert.deepEqual(await provider.describe('DRIVE_KEY'), { set: true, source: 'env' });
  env.DRIVE_KEY = '';
  assert.equal(await provider.resolve(ref('DRIVE_KEY')), SECRET, 'an empty variable is not a value');
});

test('a stored value: folder 0700, file 0600, written whole (no temporary file left), digest checked', async () => {
  const dir = await freshDir();
  const provider = credentialProviderFor({}, { dir });
  await provider.set('DRIVE_KEY', SECRET, { by: 'operator:cli' });
  await provider.set('DRIVE_KEY', `${SECRET}-replaced`, { by: 'operator:cli' });
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  const file = path.join(dir, 'DRIVE_KEY.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ['DRIVE_KEY.json']);
  const record = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(record.value, `${SECRET}-replaced`);
  assert.match(record.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(await provider.storedNames(), ['DRIVE_KEY']);
});

test('a damaged stored value is refused with a fixed text that never quotes the file', async () => {
  const dir = await freshDir();
  const provider = credentialProviderFor({}, { dir });
  await provider.set('DRIVE_KEY', SECRET, { by: 'operator:cli' });
  const file = path.join(dir, 'DRIVE_KEY.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...record, value: `${SECRET}-tampered` }), { mode: 0o644 });
  const error = await provider.resolve(ref('DRIVE_KEY')).then(
    () => null,
    (e) => e,
  );
  assert.ok(error instanceof CredentialStoreError);
  assert.equal(error.code, 'CREDENTIAL_STORE_FAILED');
  assert.ok(!error.message.includes(SECRET), error.message);
  assert.equal((await stat(file)).mode & 0o777, 0o600, 'a loose file is made private again');
  await writeFile(file, `{"value": "${SECRET}"`);
  const broken = await provider.resolve(ref('DRIVE_KEY')).then(
    () => null,
    (e) => e,
  );
  assert.ok(broken instanceof CredentialStoreError && !broken.message.includes(SECRET));
});

test('remove: true once, then false; the environment is never removed', async () => {
  const dir = await freshDir();
  const provider = credentialProviderFor({ DRIVE_KEY: 'env-value-12345' }, { dir });
  await provider.set('DRIVE_KEY', SECRET, { by: 'operator:cli' });
  assert.equal(await provider.remove('DRIVE_KEY'), true);
  assert.equal(await provider.remove('DRIVE_KEY'), false);
  assert.equal(await provider.resolve(ref('DRIVE_KEY')), 'env-value-12345');
  assert.deepEqual(await provider.storedNames(), []);
});

test('without a credentials folder: read-only, set is refused, nothing is written', async () => {
  const provider = credentialProviderFor({ DRIVE_KEY: 'env-value-12345' }, { dir: null });
  assert.equal(provider.writable(), false);
  assert.equal(await provider.resolve(ref('DRIVE_KEY')), 'env-value-12345');
  const error = await provider.set('DRIVE_KEY', SECRET, { by: 'x' }).then(
    () => null,
    (e) => e,
  );
  assert.ok(error instanceof CredentialStoreError);
  assert.equal(error.code, 'CREDENTIALS_NOT_WRITABLE');
});

test('the credentials folder: FOLIWAKE_CREDENTIALS_DIR, else FOLIWAKE_DATA_DIR/credentials, else none', () => {
  assert.equal(
    credentialsDirOf({ FOLIWAKE_CREDENTIALS_DIR: '/srv/creds', FOLIWAKE_DATA_DIR: '/data' }),
    path.resolve('/srv/creds'),
  );
  assert.equal(credentialsDirOf({ FOLIWAKE_DATA_DIR: '/data' }), path.resolve('/data/credentials'));
  assert.equal(credentialsDirOf({}), null);
});
