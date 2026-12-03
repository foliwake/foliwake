// checkStoreCapabilities without a network: memory passes, header-ignoring stubs fail (C4).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkStoreCapabilities, createMemoryStore, createS3Store, StoreError } from '../../dist/store/index.js';
import { createHeaderIgnoringStore, headerIgnoringS3Fetch } from './helpers.js';

test('memory store passes C1–C5', async () => {
  const report = await checkStoreCapabilities(createMemoryStore());
  assert.deepEqual(report, { ok: true, failures: [], prefix: report.prefix });
  assert.match(report.prefix, /^_probe\/[0-9a-f]{16}\/$/);
});

test('probe writes only under _probe/<random>/', async () => {
  const store = createMemoryStore();
  await checkStoreCapabilities(store);
  assert.ok(store.keys().length > 0);
  assert.ok(store.keys().every((k) => /^_probe\/[0-9a-f]{16}\//.test(k)), store.keys().join(','));
});

test('C4: a store that ignores conditional headers fails', async () => {
  const report = await checkStoreCapabilities(createHeaderIgnoringStore());
  assert.equal(report.ok, false);
  assert.ok(report.failures.some((f) => f.startsWith('C1/C4')));
  assert.ok(report.failures.some((f) => f.startsWith('C2/C4')));
  assert.ok(report.failures.some((f) => /C1: 5 concurrent create-only PUTs produced 5 creations/.test(f)));
});

test('C4: the S3 adapter over a header-ignoring fake server fails (no network)', async () => {
  const store = createS3Store({
    endpoint: 'http://fake.invalid',
    bucket: 'b',
    accessKeyId: 'a',
    secretAccessKey: 's',
    fetch: headerIgnoringS3Fetch(),
  });
  const report = await checkStoreCapabilities(store);
  assert.equal(report.ok, false);
  assert.ok(report.failures.some((f) => f.startsWith('C3')), report.failures.join('\n'));
});

test('a store that throws is reported as failures, not a crash', async () => {
  const store = createMemoryStore();
  store.injectFault({ op: '*', when: 'before', kind: 'unavailable', times: 1000 });
  const report = await checkStoreCapabilities(store);
  assert.equal(report.ok, false);
  assert.ok(report.failures.some((f) => f.includes('unavailable')));
});

test('index re-exports the store API', async () => {
  const index = await import('../../dist/store/index.js');
  for (const name of ['createS3Store', 'ensureBucket', 'checkStoreCapabilities', 'createMemoryStore', 'putImmutable', 'StoreError']) {
    assert.equal(typeof index[name], 'function', name);
  }
  assert.equal(new StoreError('ambiguous', 'x').kind, 'ambiguous');
});

test('ensureBucket is a no-op for non-S3 stores', async () => {
  const { ensureBucket } = await import('../../dist/store/index.js');
  assert.deepEqual(await ensureBucket(createMemoryStore()), { bucket: null, created: false });
});

test('S3 store kind and verbatim token handling (fake server)', async () => {
  const store = createS3Store({
    endpoint: 'http://fake.invalid/',
    bucket: 'b',
    accessKeyId: 'a',
    secretAccessKey: 's',
    fetch: headerIgnoringS3Fetch(),
  });
  assert.equal(store.kind, 's3');
  const created = await store.putCreateOnly('a/b', Buffer.from('x'));
  assert.equal(created.token, '"fake-1"');
  assert.equal((await store.get('a/b')).token, '"fake-1"');
  await assert.rejects(store.putIfMatch('a/b', Buffer.from('y'), ''), TypeError);
  await assert.rejects(store.get('/abs'), TypeError);
});
