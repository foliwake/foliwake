// The publisher's capability probe deletes exactly its own objects afterwards (src/store/open.ts
// cleanupProbeObjects): best effort, also after a failed probe, never part of the probe's `ok`,
// never other probes' objects, and no deletion through a prefixed store (the `_probe/` guard stays).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { createPrefixedStore } from '@foliwake/versioned-repository/store';
import { clearCapabilityCache } from '../../dist/store/capability-cache.js';
import { cleanupProbeObjects, createS3Store, ensureStoreCapabilities } from '../../dist/store/index.js';
import { fakeS3 } from './fake-s3.js';

beforeEach(() => clearCapabilityCache());

const s3 = (fake) => createS3Store({ ...fake.options, throttleDelayMs: 1 });
const probeObjects = (fake) => [...fake.objects.keys()].filter((key) => key.startsWith('_probe/'));

test('a successful probe leaves no probe object behind', async () => {
  const fake = fakeS3();
  const report = await ensureStoreCapabilities(s3(fake));
  assert.equal(report.ok, true, report.failures.join('; '));
  assert.deepEqual(probeObjects(fake), []);
  assert.equal(fake.state.log.filter((e) => e.method === 'DELETE').length, 3, 'exactly probeKeys(prefix).all');
});

test('a failed probe is cleaned up too, and still fails', async () => {
  const fake = fakeS3({ ignoreConditions: true });
  const report = await ensureStoreCapabilities(s3(fake));
  assert.equal(report.ok, false);
  assert.deepEqual(probeObjects(fake), []);
});

test('credentials without DELETE: the probe still passes, the objects stay, nothing throws', async () => {
  const fake = fakeS3();
  fake.state.override = (method) => (method === 'DELETE' ? { status: 403, code: 'AccessDenied' } : null);
  const report = await ensureStoreCapabilities(s3(fake));
  assert.equal(report.ok, true, report.failures.join('; '));
  assert.ok(probeObjects(fake).length > 0, 'the objects were left');
  const cleanup = await cleanupProbeObjects(s3(fake), `${probeObjects(fake)[0].split('/').slice(0, 2).join('/')}/`);
  assert.deepEqual(cleanup.deleted, []);
  assert.equal(cleanup.leftovers.length, 3);
});

test("only this probe's keys are deleted: another probe's objects and other keys stay", async () => {
  const fake = fakeS3();
  const store = s3(fake);
  await store.putCreateOnly('_probe/other/pointer.json', Buffer.from('another process'));
  await store.putCreateOnly('refs/live.json', Buffer.from('{}'));
  await ensureStoreCapabilities(store);
  assert.deepEqual(probeObjects(fake), ['_probe/other/pointer.json']);
  assert.ok(fake.objects.has('refs/live.json'));
});

test('a prefixed store gets no deletion: the keys are reported as left, the guard is not relaxed', async () => {
  const fake = fakeS3();
  const prefixed = createPrefixedStore(s3(fake), 'runs/abc/');
  const cleanup = await cleanupProbeObjects(prefixed, '_probe/0123/');
  assert.deepEqual(cleanup.deleted, []);
  assert.equal(cleanup.leftovers.length, 3);
  assert.equal(fake.state.log.filter((e) => e.method === 'DELETE').length, 0, 'no DELETE was sent');
});
