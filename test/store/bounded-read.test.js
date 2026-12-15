// The one bounded read (packages/versioned-repository/src/store/bounded-read.ts) on the stores without a read of
// their own: the memory store, stores that declare a size their stream does not keep, and S3 against the local
// SeaweedFS of docker-compose.yml (test keys only), its bytes counted as they arrive. The filesystem store has its
// own test (filesystem-bounded-read.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';

import { createMemoryStore, readBounded } from '@foliwake/versioned-repository/store';
import { createS3Store } from '@foliwake/versioned-repository/store/s3';

import { createTestBucket, s3Environment } from './helpers.js';

const CEILING = 64 * 1024;

/** The common cases, on any store that `fill(key, bytes)` writes to. */
async function assertsBounds(store, fill) {
  const body = randomBytes(CEILING);
  await fill('at-ceiling', body);
  await fill('over', randomBytes(CEILING + 1));
  await fill('empty', Buffer.alloc(0));
  const at = await readBounded(store, 'at-ceiling', CEILING);
  assert.deepEqual([at.status, at.body.equals(body), typeof at.token], ['ok', true, 'string']);
  assert.deepEqual(await readBounded(store, 'over', CEILING), { status: 'too_large', size: CEILING + 1 });
  assert.deepEqual(await readBounded(store, 'none', CEILING), { status: 'missing' });
  assert.equal((await readBounded(store, 'empty', CEILING)).body.byteLength, 0);
  assert.equal((await readBounded(store, 'empty', 0)).body.byteLength, 0);
  assert.deepEqual(await readBounded(store, 'at-ceiling', 0), { status: 'too_large', size: CEILING });
  const small = await readBounded(store, 'at-ceiling', CEILING * 4);
  assert.ok(small.body.equals(body), 'a ceiling far above the object reads it whole');
}

describe('the memory store', () => {
  test('bytes, missing, too large, empty, a ceiling of 0', async () => {
    const store = createMemoryStore();
    await assertsBounds(store, (key, bytes) => store.putCreateOnly(key, bytes));
  });

  test('the store is asked for a range of at most the ceiling', async () => {
    const store = createMemoryStore();
    await store.putCreateOnly('over', randomBytes(CEILING + 1));
    const asked = [];
    const getStream = store.getStream.bind(store);
    store.getStream = (key, options) => (asked.push(options.range), getStream(key, options));
    await readBounded(store, 'over', CEILING);
    assert.deepEqual(asked, [`bytes=0-${CEILING - 1}`]);
  });
});

/** A store whose one object is declared `declared` bytes long and streams `sent` bytes (then ends, or stays open). */
function lyingStore({ declared, sent, contentRange = null, fail = false, open = false }) {
  const cancelled = { count: 0 };
  const stream = new ReadableStream({
    start(controller) {
      if (sent > 0) controller.enqueue(new Uint8Array(sent));
      if (fail) controller.error(new TypeError('terminated'));
      else if (!open) controller.close();
    },
    cancel: () => void (cancelled.count += 1),
  });
  const opened = { status: 'ok', stream, size: declared, token: '"t"', contentRange, contentType: null };
  return { store: { getStream: async () => opened }, cancelled };
}

describe('what any streaming store must keep', () => {
  test('more bytes than declared: an integrity failure, never a longer body', async () => {
    const { store } = lyingStore({ declared: 5, sent: 8 });
    await assert.rejects(readBounded(store, 'k', CEILING), { name: 'StoreError', kind: 'integrity' });
  });

  test('fewer bytes than declared: an integrity failure, never a shorter body', async () => {
    const { store } = lyingStore({ declared: 8, sent: 5 });
    await assert.rejects(readBounded(store, 'k', CEILING), { name: 'StoreError', kind: 'integrity' });
  });

  test('a body that breaks while it arrives is a passing failure', async () => {
    const { store } = lyingStore({ declared: 8, sent: 4, fail: true });
    await assert.rejects(readBounded(store, 'k', CEILING), { name: 'StoreError', kind: 'unavailable' });
  });

  test('an oversize declared size: refused, the stream cancelled unread', async () => {
    const { store, cancelled } = lyingStore({ declared: CEILING + 1, sent: 0, open: true });
    assert.deepEqual(await readBounded(store, 'k', CEILING), { status: 'too_large', size: CEILING + 1 });
    assert.equal(cancelled.count, 1);
  });

  test('a part that is not the whole object, though the object fits: an integrity failure', async () => {
    const { store, cancelled } = lyingStore({ declared: 4, sent: 4, contentRange: 'bytes 0-3/10', open: true });
    await assert.rejects(readBounded(store, 'k', CEILING), { name: 'StoreError', kind: 'integrity' });
    assert.equal(cancelled.count, 1);
  });

  test('a store with neither a bounded read nor a stream cannot bound a read', async () => {
    const store = { get: async () => assert.fail('never read whole') };
    await assert.rejects(readBounded(store, 'k', CEILING), { name: 'StoreError', kind: 'unsupported' });
  });

  test('the ceiling is a finite number of bytes', async () => {
    const store = createMemoryStore();
    for (const ceiling of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(readBounded(store, 'k', ceiling), TypeError);
    }
  });
});

const env = await s3Environment();

/** A fetch that counts the body bytes the reader consumed, and the Range header of each GET. */
function meteredFetch() {
  const seen = { consumed: 0, ranges: [] };
  async function fetchCounted(input, init) {
    const request = new Request(input, init);
    if (request.method === 'GET') seen.ranges.push(request.headers.get('range'));
    const response = await fetch(request);
    if (!response.body) return response;
    const count = new TransformStream({
      transform(chunk, controller) {
        seen.consumed += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    return new Response(response.body.pipeThrough(count), { status: response.status, headers: response.headers });
  }
  return { fetchCounted, seen };
}

describe('S3 (local SeaweedFS)', { skip: env.skip }, () => {
  const cleanups = [];
  after(async () => Promise.all(cleanups.map((cleanup) => cleanup())));

  async function bucket() {
    const created = await createTestBucket(env);
    cleanups.push(created.cleanup);
    return { store: created.makeStore(), config: created.config };
  }

  test('bytes, missing, too large, empty, a ceiling of 0', async () => {
    const { store } = await bucket();
    await assertsBounds(store, (key, bytes) => store.putCreateOnly(key, bytes));
  });

  test('an oversize object: one ranged GET, none of its bytes consumed', async () => {
    const { store: writer, config } = await bucket();
    await writer.putCreateOnly('eligibility/pieces/live/big', randomBytes(CEILING * 4));
    const { fetchCounted, seen } = meteredFetch();
    const store = createS3Store({ ...config, fetch: fetchCounted });
    const got = await readBounded(store, 'eligibility/pieces/live/big', CEILING);
    assert.deepEqual(got, { status: 'too_large', size: CEILING * 4 });
    assert.deepEqual(seen.ranges, [`bytes=0-${CEILING - 1}`]);
    assert.ok(seen.consumed <= CEILING, `${seen.consumed} bytes consumed`);
  });
});
