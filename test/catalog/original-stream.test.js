// The file of a version as it leaves the store (src/catalog/original-stream.ts): in pieces, whole only when its bytes
// are those of the version.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { OriginalUnavailable, openOriginal } from '../../dist/catalog/index.js';
import { StoreError } from '../../dist/store/errors.js';

const PIECES = ['one ', 'two ', 'three'].map((text) => Buffer.from(text));
const BYTES = Buffer.concat(PIECES);
const sha256 = createHash('sha256').update(BYTES).digest('hex');
const version = { sha256, ext: 'fwdl', bytes: BYTES.length, class: 'media' };

/** A store with these pieces under every key; `asked` collects the keys, `cancelled` tells that it was let go. */
function storeOf(pieces, size = Buffer.concat(pieces).length) {
  const store = { asked: [], cancelled: false };
  store.getStream = async (key) => {
    store.asked.push(key);
    const left = [...pieces];
    const stream = new ReadableStream({
      pull: (controller) => (left.length > 0 ? controller.enqueue(left.shift()) : controller.close()),
      cancel: () => void (store.cancelled = true),
    });
    return { status: 'ok', stream, size, token: null, contentRange: null, contentType: null };
  };
  return store;
}

const open = (store, signal = new AbortController().signal) => openOriginal(store, version, signal);
const why = (expected) => (error) => error instanceof OriginalUnavailable && error.why === expected;

/** What a reader got before the end or the failure. */
async function read(pieces) {
  const got = [];
  try {
    for await (const piece of pieces) got.push(Buffer.from(piece));
    return { got: Buffer.concat(got).toString(), failure: null };
  } catch (failure) {
    return { got: Buffer.concat(got).toString(), failure };
  }
}

test('the very bytes, from the key of the class of the version', async () => {
  const store = storeOf(PIECES);
  assert.deepEqual(await read(await open(store)), { got: BYTES.toString(), failure: null });
  assert.deepEqual(store.asked, [`media/${sha256}.fwdl`]);
});

const DAMAGED = {
  'other bytes in its last piece': [['one ', 'two ', 'THREE'], 'one two '],
  'other bytes in one piece': [['one two THREE'], ''],
  'a stream that ends early': [['one ', 'two '], 'one '],
};
for (const [name, [pieces, passedOn]] of Object.entries(DAMAGED)) {
  test(`${name}: the last piece is never passed on`, async () => {
    const store = storeOf(
      pieces.map((text) => Buffer.from(text)),
      BYTES.length,
    );
    const { got, failure } = await read(await open(store));
    assert.equal(got, passedOn);
    assert.ok(why('other')(failure));
  });
}

test('another size is refused before a byte is read, and the store is let go', async () => {
  const store = storeOf(PIECES, BYTES.length + 1);
  await assert.rejects(open(store), why('other'));
  assert.equal(store.cancelled, true);
});

test('a missing file, a store that does not answer, and one that cannot stream', async () => {
  await assert.rejects(open({ getStream: async () => ({ status: 'missing' }) }), why('missing'));
  const silent = async () => Promise.reject(new StoreError('unavailable', 'media/secret-key'));
  await assert.rejects(open({ getStream: silent }), why('unread'));
  const whole = { get: () => assert.fail('it is never read whole') };
  await assert.rejects(open(whole), why('unstreamed'));
});

test('a reader that goes away lets the store go', async () => {
  const store = storeOf(PIECES);
  const gone = new AbortController();
  const pieces = await open(store, gone.signal);
  await pieces.next();
  gone.abort(new Error('gone'));
  await assert.rejects(pieces.next(), /gone/);
  assert.equal(store.cancelled, true);
});
