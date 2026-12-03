// R3 P1 (plan D4): the storage package counts through @foliwake/versioned-repository/instrumentation;
// src/observability/timings.ts registers its own count/countAccess when it loads. Counters from package code
// behave exactly like direct calls: nothing without a recorder, attributed to the caller's phase,
// separate per concurrent recorder, repeat detection per recorder. The explicit StoreMetrics collector
// does not depend on a recorder.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as instrumentation from '@foliwake/versioned-repository/instrumentation';
import { putImmutable } from '@foliwake/versioned-repository/store';

import { phase, withTimings } from '../../dist/observability/timings.js';
import { createStoreMetrics, recordPhysical } from '../../dist/store/metrics.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const report = async (command, fn) => {
  let out = null;
  await withTimings(command, fn, (r) => {
    out = r;
  });
  return out;
};
const counters = (r, path) => r.phases.find((p) => p.path === path)?.counters ?? {};

test('without a recorder, package counters do nothing and do not throw', async () => {
  instrumentation.count('upload.created');
  instrumentation.countAccess('get', 'k');
  const store = createMemoryStore();
  await putImmutable(store, 'a', Buffer.from('a'));
  const r = await report('cmd', async () => {});
  assert.deepEqual(r.totals, {}, 'nothing leaked into a later recorder');
});

test('package counters are attributed to the caller\'s current phase', async () => {
  const store = createMemoryStore();
  const r = await report('cmd', () => phase('upload', () => putImmutable(store, 'x', Buffer.from('bytes'))));
  assert.equal(counters(r, 'cmd/upload')['upload.created'], 1);
  assert.equal(counters(r, 'cmd/upload')['upload.created.bytes'], 5);
  assert.equal(r.totals['upload.created'], 1);
});

test('nested phases and concurrent recorders keep their own package counters', async () => {
  const store = createMemoryStore();
  const work = (n, prefix) => async () => {
    for (let i = 0; i < n; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      await phase('inner', () => putImmutable(store, `${prefix}/${i}`, Buffer.from(`${prefix}${i}`)));
    }
  };
  const [a, b] = await Promise.all([report('a', () => phase('outer', work(3, 'a'))), report('b', () => phase('outer', work(5, 'b')))]);
  assert.equal(counters(a, 'a/outer/inner')['upload.created'], 3);
  assert.equal(counters(a, 'a/outer')['upload.created'], 3, 'inclusive in the parent phase');
  assert.equal(counters(b, 'b/outer/inner')['upload.created'], 5);
});

test('repeat detection through the package countAccess is per recorder', async () => {
  const r = await report('cmd', async () => {
    instrumentation.countAccess('get', 'refs/live.json');
    instrumentation.countAccess('get', 'refs/live.json');
    instrumentation.countAccess('get', 'other');
  });
  assert.equal(r.totals['store.repeat'], 1);
  assert.equal(r.totals['store.repeat.get'], 1);
  const fresh = await report('cmd', async () => instrumentation.countAccess('get', 'refs/live.json'));
  assert.equal(fresh.totals['store.repeat'] ?? 0, 0, 'a new recorder starts fresh');
});

test('the explicit StoreMetrics collector works without a recorder', () => {
  const metrics = createStoreMetrics();
  recordPhysical({ op: 'GET', key: 'refs/live.json', status: 200, ms: 3, up: 0, down: 10 }, metrics);
  const snapshot = metrics.snapshot();
  assert.equal(snapshot.physical.count, 1);
  assert.equal(snapshot.physical.byClass.refs?.count, 1);
  assert.equal(snapshot.bytes.down, 10);
});

test('registration: one sink, the last registration wins; resetInstrumentation is for tests only', async () => {
  const seen = [];
  instrumentation.setInstrumentation({ count: (name) => seen.push(name), countAccess() {} });
  instrumentation.count('x.y');
  assert.deepEqual(seen, ['x.y']);
  instrumentation.resetInstrumentation();
  instrumentation.count('x.z');
  assert.deepEqual(seen, ['x.y']);
  // Restore the engine's registration (as when src/observability/timings.ts loads).
  const timings = await import('../../dist/observability/timings.js');
  instrumentation.setInstrumentation({ count: timings.count, countAccess: timings.countAccess });
  const store = createMemoryStore();
  const r = await report('cmd', () => putImmutable(store, 'again', Buffer.from('z')));
  assert.equal(r.totals['upload.created'], 1);
});
