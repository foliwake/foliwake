// Speed work package W0: bounded aggregate store metrics (src/store/metrics.ts) — physical vs
// logical requests, 429 throttling retries and backoff, durations and bytes by operation and key
// class; fed to the timing recorder and to an explicit collector; no key, URL or credential.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withTimings } from '../../dist/observability/timings.js';
import { createStoreMetrics, keyClass } from '../../dist/store/metrics.js';
import { checkStoreCapabilities, createS3Store, ensureBucket } from '../../dist/store/index.js';
import { fakeS3 } from './fake-s3.js';

test('key classes come from a fixed vocabulary', () => {
  assert.equal(keyClass(null), 'bucket');
  assert.equal(keyClass('site.json'), 'binding');
  assert.equal(keyClass('refs/live.json'), 'refs');
  assert.equal(keyClass('preview/site-releases/sr_x.json'), 'preview/records');
  assert.equal(keyClass('provenance/transition.json'), 'provenance');
  assert.equal(keyClass('preview/provenance/sr_x.json'), 'preview/provenance');
  assert.equal(keyClass('media/abc.jpg'), 'media');
  assert.equal(keyClass('_probe/abc/pointer.json'), 'probe');
  assert.equal(keyClass('preview/_probe/x'), 'preview/other');
  assert.equal(keyClass('anything/else'), 'other');
});

test('a 429 answered twice then 200: one logical get, three physical attempts, two retries, backoff time', async () => {
  const fake = fakeS3();
  const metrics = createStoreMetrics();
  const store = createS3Store({ ...fake.options, throttleDelayMs: 1, metrics });
  await store.putCreateOnly('refs/live.json', Buffer.from('{}'));
  metrics.reset();
  fake.state.throttle = 2;
  let report;
  await withTimings('t', () => store.get('refs/live.json'), (r) => {
    report = r;
  });
  const t = report.totals;
  assert.equal(t['store.logical'], 1);
  assert.equal(t['store.logical.get'], 1);
  assert.equal(t['store.requests'], 3, 'physical attempts (existing counter)');
  assert.equal(t['store.throttled'], 2);
  assert.equal(t['store.retries'], 2);
  assert.ok(t['store.backoff-ms'] > 0);
  assert.equal(t['store.status.429'], 2);
  assert.equal(t['store.status.200'], 1);
  assert.equal(t['store.class.refs'], 3);
  const snap = metrics.snapshot();
  assert.equal(snap.logical.count, 1);
  assert.equal(snap.physical.count, 3);
  assert.equal(snap.throttled, 2);
  assert.equal(snap.retries, 2);
  assert.ok(snap.backoffMs > 0);
  assert.equal(snap.physical.byClass.refs.count, 3);
  assert.ok(snap.bytes.down >= 2, 'response bytes, 429 error bodies included');
  const text = JSON.stringify({ report, snap });
  for (const secret of ['refs/live.json', 'fake-secret-value', 'fake-key-id', 'fake-s3.test', 'fake-bucket']) assert.ok(!text.includes(secret), `no ${secret}`);
});

test('the capability probe on a store answering 429 to concurrent writes on one key: retries are visible', async () => {
  const fake = fakeS3({ latencyMs: 2, throttle: 'concurrent-writes' });
  const metrics = createStoreMetrics();
  const store = createS3Store({ ...fake.options, throttleDelayMs: 1, metrics });
  await ensureBucket(store, { create: false });
  metrics.reset();
  const result = await checkStoreCapabilities(store);
  assert.equal(result.ok, true, result.failures.join('; '));
  const snap = metrics.snapshot();
  assert.equal(snap.logical.count, 19, 'the probe makes 19 logical requests');
  assert.ok(snap.physical.count > 19, `physical ${snap.physical.count} > logical (throttled concurrent writes retried)`);
  assert.equal(snap.physical.count - snap.logical.count, snap.retries);
  assert.ok(snap.throttled >= 4);
});

test('bucket-level and transport failures are counted without a key', async () => {
  const fake = fakeS3();
  const metrics = createStoreMetrics();
  const store = createS3Store({ ...fake.options, metrics, fetch: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); } });
  await assert.rejects(store.get('refs/live.json'));
  const snap = metrics.snapshot();
  assert.equal(snap.physical.errors, 1);
  assert.equal(snap.physical.byStatus.none, 1);
  assert.equal(snap.logical.count, 1);
});
