// C1–C5 and C8 against the real SeaweedFS (releases contract §9).
// Unreachable store → these tests FAIL; FOLIWAKE_SKIP_STORE=1 → they skip.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { canonicalBytes } from '../../dist/shared/canonical.js';
import { createS3Store, ensureBucket } from '../../dist/store/index.js';
import { defineConformance } from './conformance.js';
import { createTestBucket, deleteTestBucket, randomBucketName, rand, s3Environment } from './helpers.js';

const env = await s3Environment();

describe('SeaweedFS S3 store conformance', { skip: env.skip }, () => {
  let bucket;
  let store;
  let secondClient;

  before(async () => {
    bucket = await createTestBucket(env);
    // Round 5: a request timeout above the 10 s default — under concurrent load
    // from several worktrees the shared SeaweedFS answered C2's 25 parallel PUTs
    // late, which the adapter (correctly) reports as ambiguous. The semantics
    // asserted are unchanged.
    store = bucket.makeStore({ timeoutMs: 30_000 });
    secondClient = bucket.makeStore({ timeoutMs: 30_000 }); // independent instance, own signer
  });
  after(async () => bucket?.cleanup());

  describe('C1–C5', () => {
    defineConformance(() => ({ store, secondClient }));
  });

  describe('C8 token opacity', () => {
    test('tokens are the ETag header verbatim and identical across PUT and GET', async (t) => {
      const body = rand('etag');
      const created = await store.putCreateOnly('c8/verbatim', body);
      const got = await secondClient.get('c8/verbatim');
      assert.equal(got.token, created.token);
      t.diagnostic(`observed ETag form: ${created.token}`);
    });

    test('observed: SeaweedFS ETag is the quoted MD5 of the body (same bytes ⇒ same token)', async (t) => {
      const { createHash } = await import('node:crypto');
      const body = rand('md5');
      const a = await store.putCreateOnly('c8/md5-a', body);
      const b = await store.putCreateOnly('c8/md5-b', body);
      t.diagnostic(`a=${a.token} b=${b.token} md5=${createHash('md5').update(body).digest('hex')}`);
      // Recorded observation, not a contract requirement: the adapter never
      // derives or parses tokens. If this changes in a later version, the
      // ABA test below still holds because it does not depend on it.
      assert.equal(a.token, b.token, 'same bytes produced the same token');
      assert.equal(a.token, `"${createHash('md5').update(body).digest('hex')}"`);
    });

    test('ABA: repeated bytes repeat the token, so a stale CAS can succeed; generation-unique live bodies prevent it', async (t) => {
      const ref = (generation, siteRelease) =>
        canonicalBytes({ schema: 'live-ref/1', generation, site_release: siteRelease, operation: `op_${generation}` });

      // 1. The hazard, shown with bodies that repeat (NOT how refs/live.json is written).
      const hazard = 'c8/aba-hazard.json';
      const bytesA = canonicalBytes({ site_release: 'sr_a' });
      const bytesB = canonicalBytes({ site_release: 'sr_b' });
      const { token: tA } = await store.putCreateOnly(hazard, bytesA, 'application/json');
      const toB = await store.putIfMatch(hazard, bytesB, tA, 'application/json');
      assert.equal(toB.status, 'ok');
      const backToA = await store.putIfMatch(hazard, bytesA, toB.token, 'application/json');
      assert.equal(backToA.status, 'ok');
      const tokenRepeated = backToA.token === tA;
      t.diagnostic(`A→B→A with identical bytes: token repeated = ${tokenRepeated}`);
      const staleOnRepeat = await store.putIfMatch(hazard, canonicalBytes({ site_release: 'sr_stale' }), tA, 'application/json');
      t.diagnostic(`stale CAS with the original A token after A→B→A: ${staleOnRepeat.status}`);
      if (tokenRepeated) {
        // Observed on SeaweedFS 4.48: the stale writer wins. This is why the
        // live reference body must never repeat.
        assert.equal(staleOnRepeat.status, 'ok');
      }

      // 2. The real pattern: every live reference carries a new generation and
      //    operation, including a rollback to an earlier site release.
      const live = 'c8/live.json';
      const g1 = await store.putCreateOnly(live, ref(1, 'sr_01'), 'application/json');
      const g2 = await store.putIfMatch(live, ref(2, 'sr_02'), g1.token, 'application/json');
      assert.equal(g2.status, 'ok');
      // Rollback to sr_01 content: gen 3 points at the same site release as gen 1.
      const g3 = await store.putIfMatch(live, ref(3, 'sr_01'), g2.token, 'application/json');
      assert.equal(g3.status, 'ok');
      assert.notEqual(g3.token, g1.token, 'generation-unique bytes never repeat a token');
      const staleGen1 = await store.putIfMatch(live, ref(2, 'sr_stale'), g1.token, 'application/json');
      assert.deepEqual(staleGen1, { status: 'precondition_failed' }, 'a gen-1 token cannot commit after gen 3');
      const staleGen2 = await store.putIfMatch(live, ref(3, 'sr_stale'), g2.token, 'application/json');
      assert.deepEqual(staleGen2, { status: 'precondition_failed' });
      const current = await secondClient.get(live);
      assert.ok(current.body.equals(ref(3, 'sr_01')));
    });

    test('observed: SeaweedFS If-Match matching is lenient (unquoted ETag and "*" match)', async (t) => {
      // Recorded for the report only; the adapter always sends the token verbatim.
      const { token } = await store.putCreateOnly('c8/lenient', rand('l'));
      const unquoted = await store.putIfMatch('c8/lenient', rand('l2'), token.replace(/"/g, ''));
      t.diagnostic(`If-Match with unquoted ETag: ${unquoted.status}`);
      const star = await store.putIfMatch('c8/lenient', rand('l3'), '*');
      t.diagnostic(`If-Match: * on an existing key: ${star.status}`);
      const starMissing = await store.putIfMatch('c8/lenient-absent', rand('l4'), '*');
      t.diagnostic(`If-Match: * on an absent key: ${starMissing.status}`);
      assert.notEqual(starMissing.status, 'ok', 'If-Match: * must not create an absent key');
      assert.deepEqual(await store.get('c8/lenient-absent'), { status: 'missing' });
    });
  });

  describe('bucket handling', () => {
    test('ensureBucket is idempotent', async () => {
      const name = randomBucketName();
      const config = { ...env.config, bucket: name };
      try {
        assert.deepEqual(await ensureBucket(createS3Store(config)), { bucket: name, created: true });
        assert.deepEqual(await ensureBucket(createS3Store(config)), { bucket: name, created: false });
      } finally {
        await deleteTestBucket(config);
      }
    });

    test('GET in a bucket that does not exist is unavailable, never "missing"', async () => {
      const name = randomBucketName();
      const s = createS3Store({ ...env.config, bucket: name });
      await assert.rejects(s.get('refs/live.json'), { name: 'StoreError', kind: 'unavailable', status: 404 });
    });

    test('observed: a write into a missing bucket auto-creates it (identity has Admin)', async (t) => {
      const name = randomBucketName();
      const config = { ...env.config, bucket: name };
      try {
        const result = await createS3Store(config).putCreateOnly('k', rand('auto')).catch((e) => ({ status: `throw:${e.kind}` }));
        t.diagnostic(`putCreateOnly into non-existent bucket: ${result.status}`);
      } finally {
        await deleteTestBucket(config);
      }
    });
  });
});

if (env.unreachable) {
  test('SeaweedFS S3 endpoint is reachable', () => assert.fail(env.unreachable));
}
