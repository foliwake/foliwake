// Speed work package W1: process-level reuse of successful capability probes
// (src/store/capability-cache.ts; releases contract §9 probe policy, amended 2026-10-24).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

import { capabilityCacheStats, capabilityTtlMs, clearCapabilityCache, ensureStoreCapabilities, invalidateStoreCapabilities, MAX_ENTRIES } from '../../dist/store/capability-cache.js';
import { createMemoryStore, createS3Store, putImmutable } from '../../dist/store/index.js';
import { fakeS3 } from './fake-s3.js';

beforeEach(() => clearCapabilityCache());

const s3 = (fake, extra = {}) => createS3Store({ ...fake.options, throttleDelayMs: 1, ...extra });

test('a success is reused by later operations of the same configuration (even through a new store object)', async () => {
  const fake = fakeS3();
  const first = await ensureStoreCapabilities(s3(fake));
  assert.equal(first.ok, true, first.failures.join('; '));
  assert.equal(first.cached, false);
  const probeRequests = fake.state.requests;
  assert.equal(probeRequests, 19, 'one real probe: 19 requests');
  const second = await ensureStoreCapabilities(s3(fake));
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.equal(fake.state.requests, probeRequests, 'the reuse sends no request');
});

test('concurrent first use probes once; every caller gets the result', async () => {
  const fake = fakeS3({ latencyMs: 3 });
  const store = s3(fake);
  const results = await Promise.all(Array.from({ length: 6 }, () => ensureStoreCapabilities(store)));
  assert.ok(results.every((r) => r.ok));
  assert.equal(fake.state.requests, 19);
  assert.equal(capabilityCacheStats().probes, 1);
  assert.equal(capabilityCacheStats().joined, 5);
});

test('another credential, bucket, endpoint, region or fetch never inherits a result', async () => {
  const fake = fakeS3();
  await ensureStoreCapabilities(s3(fake));
  for (const extra of [{ secretAccessKey: 'rotated-secret' }, { accessKeyId: 'other-key' }, { region: 'eu-west-1' }, { endpoint: 'http://other-endpoint.test' }, { fetch: (...a) => fake.fetch(...a) }, { timeoutMs: 1234 }]) {
    const before = fake.state.requests;
    const report = await ensureStoreCapabilities(s3(fake, extra));
    assert.equal(report.cached, false, JSON.stringify(Object.keys(extra)));
    assert.equal(fake.state.requests - before, 19, 'probed again');
  }
});

test('expiry revalidates; TTL 0 disables reuse; the TTL is bounded', async () => {
  const fake = fakeS3();
  let clock = 1_000_000;
  const now = () => clock;
  await ensureStoreCapabilities(s3(fake), { now, ttlMs: 60_000 });
  assert.equal((await ensureStoreCapabilities(s3(fake), { now, ttlMs: 60_000 })).cached, true);
  clock += 60_001;
  assert.equal((await ensureStoreCapabilities(s3(fake), { now, ttlMs: 60_000 })).cached, false, 'expired → probed again');
  assert.equal((await ensureStoreCapabilities(s3(fake), { now, ttlMs: 0 })).cached, false);
  assert.equal(capabilityTtlMs({}), 600_000);
  assert.equal(capabilityTtlMs({ FOLIWAKE_CAPABILITY_CACHE_TTL_MS: '0' }), 0);
  assert.equal(capabilityTtlMs({ FOLIWAKE_CAPABILITY_CACHE_TTL_MS: '999999999' }), 3_600_000);
  assert.equal(capabilityTtlMs({ FOLIWAKE_CAPABILITY_CACHE_TTL_MS: 'nonsense' }), 600_000);
});

test('broken conditional semantics fail closed and are never cached', async () => {
  const fake = fakeS3({ ignoreConditions: true });
  const first = await ensureStoreCapabilities(s3(fake));
  assert.equal(first.ok, false);
  assert.ok(first.failures.some((f) => /If-None-Match ignored|If-Match ignored/.test(f)), first.failures.join('; '));
  const before = fake.state.requests;
  const second = await ensureStoreCapabilities(s3(fake));
  assert.equal(second.ok, false);
  assert.equal(second.cached, false);
  assert.ok(fake.state.requests > before, 'a failure is probed again, not remembered');
  // The store is repaired: the next probe succeeds and only then is reused.
  fake.state.ignoreConditions = false;
  assert.equal((await ensureStoreCapabilities(s3(fake))).ok, true);
  assert.equal((await ensureStoreCapabilities(s3(fake))).cached, true);
});

test('a rejected probe does not poison the cache; waiters all see the rejection', async () => {
  const fake = fakeS3();
  const store = s3(fake);
  let calls = 0;
  const rejecting = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 5));
    throw new Error('probe cancelled');
  };
  const results = await Promise.allSettled([ensureStoreCapabilities(store, { probe: rejecting }), ensureStoreCapabilities(store, { probe: rejecting })]);
  assert.ok(results.every((r) => r.status === 'rejected'));
  assert.equal(calls, 1);
  assert.equal(capabilityCacheStats().entries, 0);
  const ok = await ensureStoreCapabilities(store);
  assert.equal(ok.ok, true);
  assert.equal(ok.cached, false);
});

test('a success invalidated while its probe runs is not stored', async () => {
  const fake = fakeS3({ latencyMs: 2 });
  const store = s3(fake);
  const running = ensureStoreCapabilities(store);
  await new Promise((r) => setTimeout(r, 1));
  invalidateStoreCapabilities(store);
  assert.equal((await running).ok, true);
  assert.equal((await ensureStoreCapabilities(store)).cached, false, 'probed again');
});

test('invalidating never-cached identities keeps no state; a running probe is still not stored after its own invalidation', async () => {
  // An admin read with rejected credentials builds a fresh fetch identity per call
  // (abortableStore) and the S3 adapter invalidates on every 403: nothing may accumulate.
  const fake = fakeS3({ latencyMs: 2 });
  for (let i = 0; i < 2000; i += 1) {
    invalidateStoreCapabilities(s3(fake, { fetch: (...a) => fake.fetch(...a) }));
    invalidateStoreCapabilities(`never-cached-${i}`);
  }
  assert.equal(capabilityCacheStats().entries, 0, 'the entries map is the only per-identity state');
  assert.equal(capabilityCacheStats().invalidations, 0, 'nothing was there to invalidate');
  const store = s3(fake);
  const running = ensureStoreCapabilities(store);
  await new Promise((r) => setTimeout(r, 1));
  assert.equal(capabilityCacheStats().entries, 1, 'the running probe holds its claim');
  invalidateStoreCapabilities(store);
  assert.equal(capabilityCacheStats().entries, 0);
  assert.equal((await running).ok, true);
  assert.equal(capabilityCacheStats().entries, 0, 'the invalidated probe was not stored');
  assert.equal((await ensureStoreCapabilities(store)).cached, false, 'probed again');
  assert.equal((await ensureStoreCapabilities(store)).cached, true, 'a probe started after the invalidation is stored');
});

test('configuration errors invalidate; ordinary outcomes, object integrity and transient errors do not', async () => {
  const fake = fakeS3();
  const store = s3(fake);
  await ensureStoreCapabilities(store);
  // Ordinary outcomes: missing key, 412, a 503 on a read, throttling.
  await store.get('refs/missing.json');
  await store.putCreateOnly('k', Buffer.from('a'));
  await store.putCreateOnly('k', Buffer.from('b'));
  fake.state.throttle = 1;
  await store.get('k');
  await assert.rejects(putImmutable(store, 'k', Buffer.from('other bytes')), (e) => e.kind === 'integrity');
  assert.equal((await ensureStoreCapabilities(store)).cached, true, 'still reused');
  // 403 (credentials revoked / policy changed): invalidated.
  fake.state.failAll = 403;
  await assert.rejects(store.get('k'));
  fake.state.failAll = null;
  assert.equal((await ensureStoreCapabilities(store)).cached, false, 'probed again after a 403');
  // A missing bucket: invalidated.
  fake.state.bucketExists = false;
  await assert.rejects(store.get('k'));
  fake.state.bucketExists = true;
  assert.equal((await ensureStoreCapabilities(store)).cached, false, 'probed again after NoSuchBucket');
});

test('stores without a configuration identity (memory, prefixed) are probed every time', async () => {
  const store = createMemoryStore();
  assert.equal((await ensureStoreCapabilities(store)).cached, false);
  assert.equal((await ensureStoreCapabilities(store)).cached, false);
  assert.equal(capabilityCacheStats().entries, 0);
});

test(`bounded: at most ${MAX_ENTRIES} configurations are kept`, async () => {
  const fake = fakeS3();
  for (let i = 0; i < MAX_ENTRIES + 20; i++) await ensureStoreCapabilities(s3(fake, { secretAccessKey: `secret-${i}` }), { probe: async () => ({ ok: true, failures: [], prefix: '_probe/x/' }) });
  assert.equal(capabilityCacheStats().entries, MAX_ENTRIES);
  assert.ok(capabilityCacheStats().evictions >= 20);
});
