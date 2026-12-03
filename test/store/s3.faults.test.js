// C4, C6, C7 and error classification for the S3 adapter against the real
// SeaweedFS, with faults injected through the adapter's `fetch` option.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { canonicalBytes } from '../../dist/shared/canonical.js';
import { checkStoreCapabilities, createS3Store, putImmutable } from '../../dist/store/index.js';
import {
  closedPort,
  createTestBucket,
  hangAfterApplyFetch,
  headerIgnoringS3Fetch,
  isPut,
  lostResponseFetch,
  rand,
  refusedFetch,
  s3Environment,
  statusFetch,
} from './helpers.js';

const env = await s3Environment();

const liveRef = (generation, siteRelease, operation) =>
  canonicalBytes({ schema: 'live-ref/1', generation, site_release: siteRelease, operation });

describe('SeaweedFS S3 adapter faults', { skip: env.skip }, () => {
  let bucket;
  let clean; // a fault-free client for setup and resolution
  let n = 0;
  const key = (name) => `faults/${Date.now()}-${++n}/${name}`;

  before(async () => {
    bucket = await createTestBucket(env);
    clean = bucket.makeStore();
  });
  after(async () => bucket?.cleanup());

  describe('C4 headers are enforced, not ignored', () => {
    test('a store that ignores conditional headers fails the capability probe', async () => {
      const ignoring = createS3Store({ ...bucket.config, fetch: headerIgnoringS3Fetch() });
      const report = await checkStoreCapabilities(ignoring);
      assert.equal(report.ok, false);
      assert.ok(report.failures.some((f) => f.startsWith('C1/C4')), report.failures.join('\n'));
      assert.ok(report.failures.some((f) => f.startsWith('C2/C4')), report.failures.join('\n'));
      assert.ok(report.failures.some((f) => f.startsWith('C3')), report.failures.join('\n'));
    });

    test('the real SeaweedFS passes the same probe', async () => {
      const report = await checkStoreCapabilities(clean);
      assert.deepEqual(report.failures, []);
    });

    test('a 501 response to a conditional write is reported as unsupported', async () => {
      const s = createS3Store({ ...bucket.config, fetch: statusFetch(501, { code: 'NotImplemented' }) });
      await assert.rejects(s.putCreateOnly(key('x'), rand()), { kind: 'unsupported', status: 501 });
      await assert.rejects(s.putIfMatch(key('x'), rand(), '"t"'), { kind: 'unsupported', status: 501 });
    });
  });

  describe('C6 ambiguous outcome', () => {
    test('lost CAS response → ambiguous; §6.6 GET proves commit; identical resend → 412, no second apply', async () => {
      const live = key('refs/live.json');
      const g1 = await clean.putCreateOnly(live, liveRef(1, 'sr_01', 'op_01'), 'application/json');
      const base = { ref_token: g1.token };
      const target = liveRef(2, 'sr_02', 'op_02');

      const lossy = lostResponseFetch({ match: isPut });
      const faulty = createS3Store({ ...bucket.config, fetch: lossy });
      await assert.rejects(faulty.putIfMatch(live, target, base.ref_token, 'application/json'), (error) => {
        assert.equal(error.name, 'StoreError');
        assert.equal(error.kind, 'ambiguous');
        assert.match(error.message, /outcome unknown/);
        return true;
      });
      assert.deepEqual(lossy.state.applied, [200], 'the store did apply the write');

      // §6.6 step 1–2: GET; operation and site_release match → committed.
      const now = await clean.get(live);
      const parsed = JSON.parse(now.body.toString('utf8'));
      assert.equal(parsed.operation, 'op_02');
      assert.equal(parsed.site_release, 'sr_02');
      assert.notEqual(now.token, base.ref_token);

      // Resending the identical CAS after an applied write must not apply twice.
      const resend = await clean.putIfMatch(live, target, base.ref_token, 'application/json');
      assert.deepEqual(resend, { status: 'precondition_failed' });
      const after2 = await clean.get(live);
      assert.equal(after2.token, now.token, 'object unchanged by the resend');
      assert.ok(after2.body.equals(target));
    });

    test('timeout after the request applied → ambiguous (AbortSignal), then resolved by GET', async () => {
      const live = key('refs/live.json');
      const g1 = await clean.putCreateOnly(live, liveRef(1, 'sr_01', 'op_01'), 'application/json');
      const target = liveRef(2, 'sr_02', 'op_02');
      const hang = hangAfterApplyFetch({ match: isPut });
      const faulty = createS3Store({ ...bucket.config, timeoutMs: 150, fetch: hang });
      await assert.rejects(faulty.putIfMatch(live, target, g1.token, 'application/json'), (error) => {
        assert.equal(error.kind, 'ambiguous');
        assert.match(error.message, /timed out after 150 ms/);
        return true;
      });
      assert.deepEqual(hang.state.applied, [200]);
      const now = await clean.get(live);
      assert.ok(now.body.equals(target), 'committed despite the timeout');
      assert.deepEqual(await clean.putIfMatch(live, target, g1.token, 'application/json'), {
        status: 'precondition_failed',
      });
    });

    test('5xx after the write applied → ambiguous; resolution by GET; resend → 412', async () => {
      const live = key('refs/live.json');
      const g1 = await clean.putCreateOnly(live, liveRef(1, 'sr_01', 'op_01'), 'application/json');
      const target = liveRef(2, 'sr_02', 'op_02');
      const fake = statusFetch(503, { apply: true, match: isPut, code: 'ServiceUnavailable' });
      const faulty = createS3Store({ ...bucket.config, fetch: fake });
      await assert.rejects(faulty.putIfMatch(live, target, g1.token, 'application/json'), {
        kind: 'ambiguous',
        status: 503,
      });
      assert.deepEqual(fake.state.applied, [200]);
      assert.ok((await clean.get(live)).body.equals(target));
      assert.equal((await clean.putIfMatch(live, target, g1.token, 'application/json')).status, 'precondition_failed');
    });

    test('5xx before applying → ambiguous; GET shows the old token; identical resend applies exactly once', async () => {
      const live = key('refs/live.json');
      const v1 = liveRef(1, 'sr_01', 'op_01');
      const g1 = await clean.putCreateOnly(live, v1, 'application/json');
      const target = liveRef(2, 'sr_02', 'op_02');
      const faulty = createS3Store({ ...bucket.config, fetch: statusFetch(500, { match: isPut }) });
      await assert.rejects(faulty.putIfMatch(live, target, g1.token, 'application/json'), { kind: 'ambiguous', status: 500 });
      // §6.6 step 4: not committed and live token still equals base → resend identical CAS.
      const now = await clean.get(live);
      assert.equal(now.token, g1.token);
      const resend = await clean.putIfMatch(live, target, g1.token, 'application/json');
      assert.equal(resend.status, 'ok');
      assert.equal((await clean.putIfMatch(live, target, g1.token, 'application/json')).status, 'precondition_failed');
    });

    test('409 on a write → ambiguous (AWS: conflicting concurrent operation)', async () => {
      const s = createS3Store({ ...bucket.config, fetch: statusFetch(409, { code: 'ConditionalRequestConflict' }) });
      await assert.rejects(s.putCreateOnly(key('c'), rand()), { kind: 'ambiguous', status: 409 });
      await assert.rejects(s.putIfMatch(key('c'), rand(), '"t"'), { kind: 'ambiguous', status: 409 });
    });

    test('5xx on GET → unavailable', async () => {
      const s = createS3Store({ ...bucket.config, fetch: statusFetch(503) });
      await assert.rejects(s.get(key('g')), { kind: 'unavailable', status: 503 });
    });

    test('the adapter never retries a CAS internally', async () => {
      let calls = 0;
      const counting = async (request) => {
        calls += 1;
        return statusFetch(503)(request);
      };
      const s = createS3Store({ ...bucket.config, fetch: counting });
      await assert.rejects(s.putIfMatch(key('r'), rand(), '"t"'), { kind: 'ambiguous' });
      await assert.rejects(s.putCreateOnly(key('r'), rand()), { kind: 'ambiguous' });
      assert.equal(calls, 2);
    });
  });

  describe('failures that certainly did not apply → unavailable', () => {
    test('injected failure before send (connection refused) on CAS → unavailable, live unchanged', async () => {
      const live = key('refs/live.json');
      const v1 = liveRef(1, 'sr_01', 'op_01');
      const g1 = await clean.putCreateOnly(live, v1, 'application/json');
      const refused = refusedFetch({ match: isPut });
      const faulty = createS3Store({ ...bucket.config, fetch: refused });
      await assert.rejects(faulty.putIfMatch(live, liveRef(2, 'sr_02', 'op_02'), g1.token), { kind: 'unavailable' });
      await assert.rejects(faulty.putCreateOnly(key('new'), rand()), { kind: 'unavailable' });
      assert.equal(refused.state.calls, 2);
      const now = await clean.get(live);
      assert.equal(now.token, g1.token);
      assert.ok(now.body.equals(v1));
    });

    test('real connection refused (nothing listening) → unavailable for GET and both writes', async () => {
      const port = await closedPort();
      const s = createS3Store({ ...bucket.config, endpoint: `http://127.0.0.1:${port}` });
      await assert.rejects(s.get('refs/live.json'), { kind: 'unavailable' });
      await assert.rejects(s.putCreateOnly('k', rand()), (e) => e.kind === 'unavailable' && /ECONNREFUSED/.test(e.message));
      await assert.rejects(s.putIfMatch('k', rand(), '"t"'), { kind: 'unavailable' });
    });

    test('GET timeout → unavailable', async () => {
      const hang = async (request) =>
        new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
      const s = createS3Store({ ...bucket.config, timeoutMs: 100, fetch: hang });
      await assert.rejects(s.get('k'), (e) => e.kind === 'unavailable' && /timed out after 100 ms/.test(e.message));
    });

    test('bad credentials → unavailable with status 403 (rejected, not applied)', async () => {
      const s = createS3Store({ ...bucket.config, secretAccessKey: 'wrong-secret' });
      const k = key('auth');
      await assert.rejects(s.putCreateOnly(k, rand()), { kind: 'unavailable', status: 403 });
      assert.deepEqual(await clean.get(k), { status: 'missing' });
    });
  });

  describe('C7 retried create-only', () => {
    test('lost create-only response, retry gets 412, read-back with same bytes → created:false', async () => {
      const k = key('blobs/sha256/abc');
      const bytes = rand('body');
      const lossy = lostResponseFetch({ match: isPut, times: 1 });
      const faulty = createS3Store({ ...bucket.config, fetch: lossy });
      const result = await putImmutable(faulty, k, bytes, 'text/html; charset=utf-8');
      assert.equal(result.created, false);
      assert.equal(result.key, k);
      assert.deepEqual(lossy.state.applied, [200]);
      const got = await clean.get(k);
      assert.ok(got.body.equals(bytes));
    });

    test('the adapter itself reports the lost create-only as ambiguous and the retry as exists', async () => {
      const k = key('immutable');
      const bytes = rand('x');
      const faulty = createS3Store({ ...bucket.config, fetch: lostResponseFetch({ match: isPut }) });
      await assert.rejects(faulty.putCreateOnly(k, bytes), { kind: 'ambiguous' });
      assert.deepEqual(await faulty.putCreateOnly(k, bytes), { status: 'exists' });
    });

    test('existing key with different bytes → integrity error', async () => {
      const k = key('blobs/sha256/def');
      await clean.putCreateOnly(k, rand('original'));
      await assert.rejects(putImmutable(clean, k, rand('different'), 'text/html; charset=utf-8'), {
        name: 'StoreError',
        kind: 'integrity',
      });
    });

    test('putImmutable on a fresh key → created:true', async () => {
      const k = key('blobs/sha256/new');
      const result = await putImmutable(clean, k, rand('n'), 'text/html; charset=utf-8');
      assert.equal(result.created, true);
      assert.match(result.digest, /^sha256:[0-9a-f]{64}$/);
    });
  });
});

if (env.unreachable) {
  test('SeaweedFS S3 endpoint is reachable', () => assert.fail(env.unreachable));
}

describe('throttling (429)', () => {
  // Cloudflare R2 answers 429 to concurrent writes on one key; the request was not applied.
  const throttling = (times, then) => {
    let calls = 0;
    const fetchImpl = async (request) => {
      calls += 1;
      if (calls <= times) return new Response('<Error><Code>ServiceUnavailable</Code></Error>', { status: 429 });
      return then(request);
    };
    fetchImpl.calls = () => calls;
    return fetchImpl;
  };
  const config = { endpoint: 'http://127.0.0.1:1', bucket: 'foliwake-test-throttle', accessKeyId: 'a', secretAccessKey: 'b', throttleDelayMs: 1 };

  test('a write rejected with 429 is retried and then succeeds', async () => {
    const fetchImpl = throttling(2, () => new Response('', { status: 200, headers: { ETag: '"t1"' } }));
    const store = createS3Store({ ...config, fetch: fetchImpl });
    assert.deepEqual(await store.putCreateOnly('k', Buffer.from('x')), { status: 'created', token: '"t1"' });
    assert.equal(fetchImpl.calls(), 3);
  });

  test('persistent 429 ends as unavailable (not applied), never ambiguous', async () => {
    const fetchImpl = throttling(100, () => new Response('', { status: 200 }));
    const store = createS3Store({ ...config, fetch: fetchImpl, throttleRetries: 3 });
    await assert.rejects(store.putIfMatch('k', Buffer.from('x'), '"t"'), (error) => error.kind === 'unavailable' && error.status === 429);
    assert.equal(fetchImpl.calls(), 4);
  });
});
