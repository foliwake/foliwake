// F4: a successful capability probe recorded in the state directory answers a new process
// (src/store/persisted-capabilities.ts, releases contract §9.3). A new process is simulated by clearing
// the in-process cache and the per-process "consulted" set. Fake S3 endpoint, no network.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import { clearCapabilityCache } from '../../dist/store/capability-cache.js';
import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { ensurePersistedCapabilities, resetPersistedCapabilities } from '../../dist/store/persisted-capabilities.js';
import { fakeS3 } from './fake-s3.js';

const temps = [];
after(() => Promise.all(temps.map((dir) => rm(dir, { recursive: true, force: true }))));
beforeEach(() => newProcess());

function newProcess() {
  clearCapabilityCache();
  resetPersistedCapabilities();
}

async function stateDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-persisted-probe-'));
  temps.push(dir);
  return dir;
}

async function storeOf(fake, extra = {}) {
  const options = { ...fake.options, throttleDelayMs: 1, throttleRetries: 2, timeoutMs: 200, ...extra };
  const store = createS3Store(options);
  await ensureBucket(store);
  return { store, config: options };
}

const MINUTE = 60_000;

test('a new process within the lifetime reuses the recorded success; no credential is written', async () => {
  const fake = fakeS3();
  const dir = await stateDir();
  const { store, config } = await storeOf(fake);
  const first = await ensurePersistedCapabilities(store, { stateDir: dir, config, ttlMs: 10 * MINUTE });
  assert.deepEqual([first.ok, first.cached], [true, false]);
  const record = await readFile(path.join(dir, 'cache', 'store-capabilities.json'), 'utf8');
  assert.ok(!record.includes(config.secretAccessKey) && !record.includes(config.accessKeyId));
  assert.equal((await stat(path.join(dir, 'cache', '.capability-key'))).mode & 0o777, 0o600);
  newProcess();
  const second = await ensurePersistedCapabilities(store, { stateDir: dir, config, ttlMs: 10 * MINUTE });
  assert.deepEqual([second.ok, second.cached], [true, true]);
});

test('expired, another configuration, a disabled cache or a second use in one process: probed', async () => {
  const fake = fakeS3();
  const dir = await stateDir();
  const { store, config } = await storeOf(fake);
  const start = Date.now();
  await ensurePersistedCapabilities(store, { stateDir: dir, config, ttlMs: 10 * MINUTE, now: () => start });
  newProcess();
  const later = () => start + 10 * MINUTE;
  assert.equal((await ensurePersistedCapabilities(store, { stateDir: dir, config, ttlMs: 10 * MINUTE, now: later })).cached, false);
  newProcess();
  const other = { ...config, accessKeyId: `${config.accessKeyId}-other` };
  assert.equal((await ensurePersistedCapabilities(store, { stateDir: dir, config: other, ttlMs: 10 * MINUTE })).cached, false);
  newProcess();
  assert.equal((await ensurePersistedCapabilities(store, { stateDir: dir, config, ttlMs: 0 })).cached, false);
  newProcess();
  await ensurePersistedCapabilities(store, { stateDir: dir, config, ttlMs: 10 * MINUTE });
  clearCapabilityCache(); // an invalidation in this process: the record is not consulted again
  assert.equal((await ensurePersistedCapabilities(store, { stateDir: dir, config, ttlMs: 10 * MINUTE })).cached, false);
});

test('a failed probe is never recorded and removes the record', async () => {
  const fake = fakeS3();
  const dir = await stateDir();
  const { store, config } = await storeOf(fake);
  await ensurePersistedCapabilities(store, { stateDir: dir, config, ttlMs: 10 * MINUTE });
  newProcess();
  assert.equal((await ensurePersistedCapabilities(store, { stateDir: dir, config, ttlMs: 10 * MINUTE })).cached, true);
  fake.state.override = () => ({ status: 501, code: 'NotImplemented' });
  const broken = createS3Store({ ...config, timeoutMs: 201 }); // another identity: not cached in process
  const failed = await ensurePersistedCapabilities(broken, { stateDir: dir, config, ttlMs: 10 * MINUTE }).catch((error) => error);
  fake.state.override = null;
  assert.ok(failed instanceof Error || failed.ok === false);
  newProcess();
  const after = await ensurePersistedCapabilities(store, { stateDir: dir, config, ttlMs: 10 * MINUTE });
  assert.equal(after.cached, false, 'probed again');
});
