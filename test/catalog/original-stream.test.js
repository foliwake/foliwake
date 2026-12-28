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

/** A store whose stream gives `before` and then fails. */
function failingStore(before, error) {
  const left = [...before];
  const pull = (controller) => (left.length > 0 ? controller.enqueue(left.shift()) : controller.error(error));
  return {
    getStream: async () => ({ status: 'ok', stream: new ReadableStream({ pull }), size: BYTES.length }),
  };
}

const open = (store, signal = new AbortController().signal, moved = () => {}) =>
  openOriginal(store, version, { signal, moved });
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
  'other bytes, then an empty piece': [['one ', 'two ', 'THREE', ''], 'one two '],
  'other bytes in one piece, then empty pieces': [['one two THREE', '', ''], ''],
  'a piece too many': [['one ', 'two ', 'three', '!'], 'one two '],
  'a last piece that is too long': [['one ', 'two ', 'threefold'], 'one '],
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

test('an empty file is held to its SHA-256 too', async () => {
  const reading = { signal: new AbortController().signal, moved() {} };
  const empty = { ...version, bytes: 0, sha256: createHash('sha256').digest('hex') };
  assert.deepEqual(await read(await openOriginal(storeOf([]), empty, reading)), { got: '', failure: null });
  const { failure } = await read(await openOriginal(storeOf([]), { ...version, bytes: 0 }, reading));
  assert.ok(why('other')(failure));
});

test('empty pieces change nothing of a good file', async () => {
  const pieces = ['', 'one ', '', 'two ', 'three', ''].map((text) => Buffer.from(text));
  assert.deepEqual(await read(await open(storeOf(pieces))), { got: BYTES.toString(), failure: null });
});

test('each read that brought something is told, though its piece waits; an empty one is not', async () => {
  const pieces = ['one ', '', 'two ', 'three', ''].map((text) => Buffer.from(text));
  let moves = 0;
  const reader = await open(storeOf(pieces), undefined, () => (moves += 1));
  assert.equal(moves, 1, 'the store opened it');
  await reader.next();
  assert.equal(moves, 3, 'the first piece is passed on once the second is there');
  await read(reader);
  assert.equal(moves, 4);
});

const FAILURES = {
  unread: [new StoreError('unavailable', 'media/secret-key'), new TypeError('terminated')],
  other: [new StoreError('integrity', 'media/secret-key')],
};
for (const [expected, errors] of Object.entries(FAILURES)) {
  test(`a store that fails while it is read, at the first piece or later: ${expected}`, async () => {
    for (const error of errors) {
      for (const before of [[], [PIECES[0], PIECES[1]]]) {
        const { failure } = await read(await open(failingStore(before, error)));
        assert.ok(why(expected)(failure), `${error} after ${before.length}: ${failure}`);
        assert.doesNotMatch(failure.message, /secret/);
      }
    }
  });
}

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
