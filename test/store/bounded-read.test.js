// The one bounded read (packages/versioned-repository/src/store/bounded-read.ts): the memory store's own read
// (its length checked before anything is copied), and what any streaming store must keep: exactly the declared
// bytes, an oversize stream cancelled unread, and a deadline over the whole read that cancels a stalled stream.
// S3 has its own test (s3-bounded-read.test.js), the filesystem store too (filesystem-bounded-read.test.js).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';

import { createMemoryStore, readBounded } from '@foliwake/versioned-repository/store';

import { CEILING, assertsBounds } from './bounded-read-cases.js';

/** Runs `read` while every Buffer.from records the length it copies; answers the lengths. */
async function copiesDuring(read) {
  const lengths = [];
  const from = Buffer.from;
  Buffer.from = function recorded(value, ...rest) {
    const copy = from.call(Buffer, value, ...rest);
    lengths.push(copy.byteLength);
    return copy;
  };
  try {
    await read();
  } finally {
    Buffer.from = from;
  }
  return lengths;
}

describe('the memory store', () => {
  test('bytes, missing, too large, empty, a ceiling of 0', async () => {
    const store = createMemoryStore();
    await assertsBounds(store, (key, bytes) => store.putCreateOnly(key, bytes));
  });

  test('an oversize object is refused by its length: nothing of it is copied, nor streamed', async () => {
    const store = createMemoryStore();
    await store.putCreateOnly('over', randomBytes(5 * CEILING));
    store.getStream = () => assert.fail('the memory store bounds its own reads');
    let got;
    const copies = await copiesDuring(async () => {
      got = await readBounded(store, 'over', CEILING);
    });
    assert.deepEqual(got, { status: 'too_large', size: 5 * CEILING });
    assert.ok(
      copies.every((length) => length <= CEILING),
      `copies of ${copies.join(', ')} bytes`,
    );
  });

  test('an object within the ceiling is copied once', async () => {
    const store = createMemoryStore();
    await store.putCreateOnly('fits', randomBytes(CEILING));
    const copies = await copiesDuring(() => readBounded(store, 'fits', CEILING));
    assert.deepEqual(copies, [CEILING]);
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

/** A stream that gives `first` bytes and then stalls, counting its cancellations. */
function stalledStore({ declared, first }) {
  const cancelled = { count: 0 };
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(first));
    },
    cancel: () => void (cancelled.count += 1),
  });
  const opened = { status: 'ok', stream, size: declared, token: '"t"', contentRange: null, contentType: null };
  return { opened, cancelled };
}

describe('a deadline over the whole read', () => {
  test('a body that stalls after its headers: the read fails as unavailable, its stream cancelled', async () => {
    const { opened, cancelled } = stalledStore({ declared: 100, first: 10 });
    const store = { getStream: async () => opened };
    const deadline = new AbortController();
    const reading = readBounded(store, 'k', CEILING, { signal: deadline.signal });
    await new Promise((resolve) => setImmediate(resolve));
    deadline.abort();
    await assert.rejects(reading, { name: 'StoreError', kind: 'unavailable', message: /deadline/ });
    assert.equal(cancelled.count, 1);
  });

  test('headers that come after the deadline: the read fails at once, the late stream is cancelled', async () => {
    const { opened, cancelled } = stalledStore({ declared: 100, first: 0 });
    let open;
    const opening = new Promise((resolve) => {
      open = () => resolve(opened);
    });
    const store = { getStream: () => opening };
    const deadline = new AbortController();
    const reading = readBounded(store, 'k', CEILING, { signal: deadline.signal });
    deadline.abort();
    await assert.rejects(reading, { name: 'StoreError', kind: 'unavailable', message: /deadline/ });
    open();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cancelled.count, 1);
  });

  test('a deadline already passed: no read is made', async () => {
    const store = { getStream: () => assert.fail('no read after the deadline') };
    const signal = AbortSignal.abort();
    await assert.rejects(readBounded(store, 'k', CEILING, { signal }), { name: 'StoreError', kind: 'unavailable' });
  });
});
