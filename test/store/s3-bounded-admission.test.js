// A caller's admission and signal through the S3 store's bounded read, against the local SeaweedFS of
// docker-compose.yml (test keys only): an uneven batch admitted against one shared budget, a refused admission
// whose body is cancelled before any of it is pulled, and a read cancelled while its body streams. Made-up
// answers (no SeaweedFS needed) hold the retry rule: a part answered without a token is cancelled unread, and
// only the second, whole answer is admitted, once, with its own size, larger or smaller than the first.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';

import { readBounded } from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

import { assertsBudgetStops, assertsNotAsked, assertsUnevenBatch, sharedBudget } from './bounded-admission-cases.js';
import { createTestBucket, s3Environment } from './helpers.js';
import { answeringWith, demandBody, madeUpStore, nextTurn, onDemand, stallingOnDemand } from './s3-answers.js';

const KiB = 1024;
const CEILING = 4 * 1024 * KiB;
const env = await s3Environment();

/** One large object among small ones. */
function unevenObjects() {
  const large = ['large', randomBytes(1024 * KiB)];
  return [large, ...[1, 2, 3].map((n) => [`small-${n}`, randomBytes(n * KiB)])];
}

describe('S3 bounded reads with an admission (local SeaweedFS)', { skip: env.skip }, () => {
  const cleanups = [];
  after(async () => Promise.all(cleanups.map((cleanup) => cleanup())));

  async function bucketWith(objects) {
    const created = await createTestBucket(env);
    cleanups.push(created.cleanup);
    const store = created.makeStore();
    for (const [key, bytes] of objects) await store.putCreateOnly(key, bytes);
    return { store, config: created.config };
  }

  test('an uneven batch against one budget: each read admitted once, by its real size', async () => {
    const objects = unevenObjects();
    const { store } = await bucketWith(objects);
    await assertsUnevenBatch(store, objects, CEILING);
    await assertsNotAsked(store, 'large', 64 * KiB);
  });

  test('a batch past the budget stops at the read that does not fit, its body never pulled', async () => {
    const [large, small] = unevenObjects();
    const { config } = await bucketWith([large, small]);
    const meters = [];
    const { fetchReplaced } = answeringWith((response) => onDemand(response, meters));
    await assertsBudgetStops(createS3Store({ ...config, fetch: fetchReplaced }), [small, large], CEILING);
    const pulled = meters.map(({ given, cancels }) => ({ given, cancels }));
    assert.deepEqual(pulled, [
      { given: small[1].byteLength, cancels: 0 },
      { given: 0, cancels: 1 },
    ]);
  });

  test('a read cancelled while its body streams: the request is aborted and its own body cancelled', async () => {
    const [large] = unevenObjects();
    const { config } = await bucketWith([large]);
    const meter = { given: 0, cancels: 0 };
    let stalled;
    const isStalled = new Promise((resolve) => {
      stalled = resolve;
    });
    const requests = [];
    const stalling = answeringWith(async (response) => stallingOnDemand(response, meter, () => stalled()));
    const fetchSeen = (input, init) => {
      requests.push(new Request(input, init));
      return stalling.fetchReplaced(input, init);
    };
    const store = createS3Store({ ...config, fetch: fetchSeen });
    const reading = new AbortController();
    const read = readBounded(store, 'large', CEILING, { signal: reading.signal, admit: () => true });
    await isStalled;
    reading.abort();
    await assert.rejects(read, { name: 'StoreError', kind: 'unavailable' });
    await nextTurn();
    assert.equal(requests.at(-1).signal.aborted, true, 'the request itself was aborted');
    assert.equal(meter.cancels, 1, 'the network body was cancelled');
    assert.ok(meter.given < large[1].byteLength, 'the body was not read to its end');
  });
});

/** A whole answer without Content-Length (chunked), whose size only a HEAD gives, with the ETags given. */
function chunkedWithHead(getEtag, headEtag, size) {
  const meters = { body: null };
  const answer = (request) => {
    if (request.method === 'HEAD') {
      return new Response(null, { headers: { 'content-length': `${size}`, etag: headEtag } });
    }
    const body = demandBody(Buffer.alloc(size, 3));
    meters.body = body.meter;
    return new Response(body.stream, { headers: getEtag === null ? {} : { etag: getEtag } });
  };
  return { ...madeUpStore(answer), meters };
}

describe('S3 bounded reads: a chunked answer is admitted only with the size of its own version', () => {
  test('the HEAD of the same ETag gives the size: admitted once with it', async () => {
    const { store } = chunkedWithHead('"a"', '"a"', 3 * KiB);
    const budget = sharedBudget(64 * KiB);
    const got = await readBounded(store, 'k', 64 * KiB, { admit: budget.admit });
    assert.deepEqual([got.status, got.body.byteLength, budget.asked], ['ok', 3 * KiB, [3 * KiB]]);
  });

  test('an object replaced between the GET and the HEAD: refused before admission, the body unread', async () => {
    for (const [getEtag, headEtag] of [
      ['"a"', '"b"'],
      [null, '"a"'],
    ]) {
      const { store, meters } = chunkedWithHead(getEtag, headEtag, 3 * KiB);
      const budget = sharedBudget(64 * KiB);
      const read = readBounded(store, 'k', 64 * KiB, { admit: budget.admit });
      await assert.rejects(read, { name: 'StoreError', kind: 'unavailable', message: /not of the version/ });
      await nextTurn();
      assert.deepEqual([budget.asked, meters.body.given, meters.body.cancels], [[], 0, 1]);
    }
  });
});

/**
 * A store whose ranged GET answers a part of `firstSize` bytes without a token, and whose whole GET answers
 * `secondSize` bytes with one. Each body is given on demand and metered.
 */
function tokenlessPartThenWhole(firstSize, secondSize) {
  const meters = { part: null, whole: null };
  const answer = (request) => {
    if (request.headers.get('range')) {
      const part = demandBody(Buffer.alloc(firstSize, 1));
      meters.part = part.meter;
      const headers = { 'content-length': `${firstSize}`, 'content-range': `bytes 0-${firstSize - 1}/${firstSize}` };
      return new Response(part.stream, { status: 206, headers });
    }
    const whole = demandBody(Buffer.alloc(secondSize, 2));
    meters.whole = whole.meter;
    return new Response(whole.stream, { headers: { 'content-length': `${secondSize}`, etag: '"t"' } });
  };
  return { ...madeUpStore(answer), meters };
}

describe('S3 bounded reads: a part without a token is read again whole, and only that answer is admitted', () => {
  for (const [what, firstSize, secondSize] of [
    ['a larger second answer', 4 * KiB, 6 * KiB],
    ['a smaller second answer', 6 * KiB, 4 * KiB],
  ]) {
    test(`${what}: the part is cancelled unread, the whole admitted once with its own size`, async () => {
      const { store, requests, meters } = tokenlessPartThenWhole(firstSize, secondSize);
      const budget = sharedBudget(64 * KiB);
      const got = await readBounded(store, 'k', 64 * KiB, { admit: budget.admit });
      assert.deepEqual([got.status, got.body.byteLength, got.token], ['ok', secondSize, '"t"']);
      assert.deepEqual(budget.reserved, [secondSize], 'exactly the final size was reserved');
      assert.deepEqual(budget.asked, [secondSize], 'nothing was asked for the abandoned part');
      assert.deepEqual(
        requests.map((request) => request.headers.get('range')),
        [`bytes=0-${64 * KiB - 1}`, null],
      );
      await nextTurn();
      assert.deepEqual([meters.part.given, meters.part.cancels], [0, 1], 'the part was cancelled unread');
    });
  }

  test('a final size that does not fit the budget: too large, neither body pulled', async () => {
    const { store, meters } = tokenlessPartThenWhole(4 * KiB, 6 * KiB);
    const budget = sharedBudget(5 * KiB);
    const got = await readBounded(store, 'k', 64 * KiB, { admit: budget.admit });
    assert.deepEqual(got, { status: 'too_large', size: 6 * KiB });
    assert.deepEqual([budget.asked, budget.reserved], [[6 * KiB], []]);
    await nextTurn();
    assert.deepEqual([meters.part.given, meters.part.cancels], [0, 1]);
    assert.deepEqual([meters.whole.given, meters.whole.cancels], [0, 1]);
  });
});
