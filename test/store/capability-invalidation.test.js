// Speed work package W1: every invalidation trigger and every non-trigger of the process-level
// capability cache (releases contract §9 "Probe policy"), one answer at a time, plus every
// situation that must force a fresh probe. Fake S3 endpoint (test/store/fake-s3.js), no network.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { capabilityCacheStats, clearCapabilityCache, ensureStoreCapabilities, MAX_ENTRIES } from '../../dist/store/capability-cache.js';
import { createS3Store, ensureBucket, putImmutable } from '../../dist/store/index.js';
import { fakeS3 } from './fake-s3.js';

beforeEach(() => clearCapabilityCache());

const s3 = (fake, extra = {}) => createS3Store({ ...fake.options, throttleDelayMs: 1, throttleRetries: 2, timeoutMs: 200, ...extra });

// A cached success, then one store answer `act` produces; returns whether the next ensure probed again.
async function reprobedAfter(act, { setup = async () => {} } = {}) {
  const fake = fakeS3();
  const store = s3(fake);
  await store.putCreateOnly('obj', Buffer.from('a'));
  await setup(fake, store);
  assert.equal((await ensureStoreCapabilities(store)).ok, true);
  assert.equal((await ensureStoreCapabilities(store)).cached, true, 'cached before the answer');
  await act(fake, store).catch((error) => {
    if (error instanceof assert.AssertionError) throw error; // the act's own expectation
  });
  fake.state.override = null;
  fake.state.noEtag = false;
  fake.state.failAll = null;
  fake.state.bucketExists = true;
  fake.state.throttle = null;
  return !(await ensureStoreCapabilities(store)).cached;
}
const once = (fake, answer) => {
  let used = false;
  fake.state.override = () => (used ? null : ((used = true), answer));
};

describe('answers that invalidate a cached success', () => {
  for (const [name, answer] of [
    ['400 on a read', { status: 400, code: 'InvalidRequest' }],
    ['401 on a read', { status: 401, code: 'Unauthorized' }],
    ['403 on a read (credentials revoked, policy changed)', { status: 403, code: 'AccessDenied' }],
    ['405 on a read', { status: 405, code: 'MethodNotAllowed' }],
    ['501 on a read (not implemented)', { status: 501, code: 'NotImplemented' }],
    ['404 NoSuchBucket on a read', { status: 404, code: 'NoSuchBucket' }],
  ]) {
    test(name, async () => {
      assert.equal(await reprobedAfter(async (fake, store) => {
        once(fake, answer);
        await store.get('obj');
      }), true);
    });
  }
  test('403 on a conditional write', async () => {
    assert.equal(await reprobedAfter(async (fake, store) => {
      once(fake, { status: 403, code: 'AccessDenied' });
      await store.putCreateOnly('new', Buffer.from('x'));
    }), true);
  });
  test('501 on a CAS', async () => {
    assert.equal(await reprobedAfter(async (fake, store) => {
      const got = await store.get('obj');
      once(fake, { status: 501, code: 'NotImplemented' });
      await store.putIfMatch('obj', Buffer.from('b'), got.token);
    }), true);
  });
  test('a successful answer without an ETag', async () => {
    assert.equal(await reprobedAfter(async (fake, store) => {
      fake.state.noEtag = true;
      await store.get('obj');
    }), true);
  });
  test('bucket HEAD other than 200 (missing bucket)', async () => {
    assert.equal(await reprobedAfter(async (fake, store) => {
      fake.state.bucketExists = false;
      await ensureBucket(store, { create: false });
    }), true);
  });
  test('create-only "exists" for an object that cannot be read', async () => {
    assert.equal(await reprobedAfter(async (fake, store) => {
      fake.state.override = (method, key) => (key === 'ghost' ? (method === 'PUT' ? { status: 412, code: 'PreconditionFailed' } : { status: 404, code: 'NoSuchKey' }) : null);
      await putImmutable(store, 'ghost', Buffer.from('g'));
    }), true);
  });
});

describe('answers that do NOT invalidate a cached success', () => {
  for (const [name, act] of [
    ['412 on create-only (key exists)', (fake, store) => store.putCreateOnly('obj', Buffer.from('other'))],
    ['412 on a CAS with a stale token', (fake, store) => store.putIfMatch('obj', Buffer.from('b'), '"stale"')],
    ['404 NoSuchKey on a read (missing object)', (fake, store) => store.get('missing')],
    ['404 on a CAS of a missing key', (fake, store) => store.putIfMatch('missing', Buffer.from('b'), '"t"')],
    ['429 answered and retried successfully', async (fake, store) => {
      fake.state.throttle = 2;
      await store.get('obj');
    }],
    ['429 until the retries are exhausted', async (fake, store) => {
      fake.state.throttle = 10;
      await assert.rejects(store.get('obj'), (e) => e.status === 429);
    }],
    ['503 on a read', async (fake, store) => {
      once(fake, { status: 503, code: 'ServiceUnavailable' });
      await assert.rejects(store.get('obj'), (e) => e.kind === 'unavailable');
    }],
    ['500 on a write (ambiguous outcome)', async (fake, store) => {
      once(fake, { status: 500, code: 'InternalError' });
      await assert.rejects(store.putCreateOnly('new', Buffer.from('x')), (e) => e.kind === 'ambiguous');
    }],
    ['409 on a write (ambiguous outcome)', async (fake, store) => {
      once(fake, { status: 409, code: 'OperationAborted' });
      await assert.rejects(store.putCreateOnly('new', Buffer.from('x')), (e) => e.kind === 'ambiguous');
    }],
    ['a network error (connection reset)', async (fake, store) => {
      fake.state.override = () => 'reset';
      await assert.rejects(store.get('obj'), (e) => e.kind === 'unavailable');
    }],
    ['a request timeout', async (fake, store) => {
      fake.state.latencyMs = 400; // > timeoutMs 200
      try {
        await assert.rejects(store.get('obj'), (e) => e.kind === 'unavailable' && /timed out/.test(e.message));
      } finally {
        fake.state.latencyMs = 0;
      }
    }],
    ['an integrity error of one object', (fake, store) => assert.rejects(putImmutable(store, 'obj', Buffer.from('different bytes')), (e) => e.kind === 'integrity')],
  ]) {
    test(name, async () => {
      assert.equal(await reprobedAfter(act), false);
    });
  }
});

describe('situations that force a fresh probe', () => {
  test('cold process (empty cache) and every probe after a failure', async () => {
    const fake = fakeS3();
    assert.equal((await ensureStoreCapabilities(s3(fake))).cached, false, 'cold');
    clearCapabilityCache();
    fake.state.ignoreConditions = true;
    assert.equal((await ensureStoreCapabilities(s3(fake))).ok, false);
    assert.equal((await ensureStoreCapabilities(s3(fake))).cached, false, 'a failure is never cached');
  });
  test('a credential generation change (same key ID, new secret; or a new key ID) reprobes', async () => {
    const fake = fakeS3();
    await ensureStoreCapabilities(s3(fake));
    assert.equal((await ensureStoreCapabilities(s3(fake, { secretAccessKey: 'rotated' }))).cached, false);
    assert.equal((await ensureStoreCapabilities(s3(fake, { accessKeyId: 'other-id' }))).cached, false);
    assert.equal((await ensureStoreCapabilities(s3(fake))).cached, true, 'the original configuration keeps its own result');
  });
  test('a change of bucket, endpoint, region, timeout or throttling settings reprobes', async () => {
    const fake = fakeS3();
    await ensureStoreCapabilities(s3(fake));
    for (const extra of [{ bucket: 'other-bucket' }, { endpoint: 'http://other.test' }, { region: 'auto' }, { timeoutMs: 999 }, { throttleRetries: 0 }, { throttleDelayMs: 7 }]) {
      assert.equal((await ensureStoreCapabilities(s3(fake, extra), { probe: async () => ({ ok: true, failures: [], prefix: '_probe/x/' }) })).cached, false, JSON.stringify(extra));
    }
  });
  test('the same configuration with only a trailing slash on the endpoint shares the result', async () => {
    const fake = fakeS3();
    await ensureStoreCapabilities(s3(fake));
    assert.equal((await ensureStoreCapabilities(s3(fake, { endpoint: `${fake.options.endpoint}/` }))).cached, true);
  });
  test('TTL expiry, TTL 0 and an explicit force reprobe', async () => {
    const fake = fakeS3();
    let clock = 0;
    const now = () => clock;
    await ensureStoreCapabilities(s3(fake), { now, ttlMs: 1000 });
    clock = 999;
    assert.equal((await ensureStoreCapabilities(s3(fake), { now, ttlMs: 1000 })).cached, true);
    clock = 1000;
    assert.equal((await ensureStoreCapabilities(s3(fake), { now, ttlMs: 1000 })).cached, false, 'expired at exactly its lifetime');
    assert.equal((await ensureStoreCapabilities(s3(fake), { ttlMs: 0 })).cached, false, 'TTL 0');
    assert.equal((await ensureStoreCapabilities(s3(fake), { force: true })).cached, false, 'force');
  });
  test('concurrent first use: one probe shared, no caller gets a cached answer from nothing', async () => {
    const fake = fakeS3({ latencyMs: 2 });
    const results = await Promise.all([1, 2, 3].map(() => ensureStoreCapabilities(s3(fake))));
    assert.ok(results.every((r) => r.ok && r.cached === false));
    assert.equal(capabilityCacheStats().probes, 1);
  });
  test('an evicted configuration (more than MAX_ENTRIES) reprobes', async () => {
    const fake = fakeS3();
    const ok = async () => ({ ok: true, failures: [], prefix: '_probe/x/' });
    await ensureStoreCapabilities(s3(fake, { secretAccessKey: 'first' }), { probe: ok });
    for (let i = 0; i < MAX_ENTRIES; i++) await ensureStoreCapabilities(s3(fake, { secretAccessKey: `s-${i}` }), { probe: ok });
    assert.equal((await ensureStoreCapabilities(s3(fake, { secretAccessKey: 'first' }), { probe: ok })).cached, false);
  });
});
