// One part of the file of a version as it leaves the store (src/catalog/original-stream.ts): only that part is asked of
// the store, and what comes in its place is never passed on as it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';

import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { OriginalUnavailable, openOriginal } from '../../dist/catalog/index.js';

const BYTES = Buffer.from('one two three');
const sha256 = createHash('sha256').update(BYTES).digest('hex');
const version = { sha256, ext: 'mp3', bytes: BYTES.length, class: 'media' };
const SPAN = { start: 4, end: 6 };
const why = (expected) => (error) => error instanceof OriginalUnavailable && error.why === expected;

/** A store that answers every read with `answer` over these pieces; it notes the ranges and whether it was let go. */
function storeOf(pieces, answer) {
  const store = { ranges: [], isLetGo: false };
  store.getStream = async (key, { range }) => {
    store.ranges.push(range);
    const left = pieces.map((text) => Buffer.from(text));
    const stream = new ReadableStream({
      pull: (controller) => (left.length > 0 ? controller.enqueue(left.shift()) : controller.close()),
      cancel: () => void (store.isLetGo = true),
    });
    return { status: 'ok', stream, size: 3, contentRange: 'bytes 4-6/13', ...answer };
  };
  return store;
}

const open = (store, span) => openOriginal(store, version, { signal: new AbortController().signal, moved() {} }, span);

async function read(pieces) {
  const got = [];
  for await (const piece of pieces) got.push(Buffer.from(piece));
  return Buffer.concat(got).toString();
}

test('the store is asked for the part alone, and gives it', async () => {
  const store = storeOf(['t', '', 'wo']);
  assert.equal(await read(await open(store, SPAN)), 'two');
  assert.deepEqual(store.ranges, ['bytes=4-6']);
});

test('a real store answers it too', async () => {
  const store = createMemoryStore();
  await store.putCreateOnly(`media/${sha256}.mp3`, BYTES);
  assert.equal(await read(await open(store, SPAN)), 'two');
  assert.equal(await read(await open(store, { start: 12, end: 12 })), 'e');
});

test('a part that is the whole file is read and checked as one', async () => {
  const whole = { size: BYTES.length, contentRange: null };
  const span = { start: 0, end: BYTES.length - 1 };
  const good = storeOf(['one two ', 'three'], whole);
  assert.equal(await read(await open(good, span)), BYTES.toString());
  assert.deepEqual(good.ranges, [undefined]);
  await assert.rejects(read(await open(storeOf(['one two ', 'THREE'], whole), span)), why('other'));
});

describe('what is not the part', () => {
  const REFUSED = {
    'the whole object, from a store that ignores ranges': [{ size: 13, contentRange: null }, 'unstreamed'],
    'a part of an object of another size': [{ contentRange: 'bytes 4-6/99' }, 'other'],
    'another part': [{ contentRange: 'bytes 0-2/13' }, 'other'],
    'a part of another size than its place': [{ size: 4 }, 'other'],
  };
  for (const [name, [answer, expected]] of Object.entries(REFUSED)) {
    test(`${name}: refused before a byte is read, and the store is let go`, async () => {
      const store = storeOf(['two'], answer);
      await assert.rejects(open(store, SPAN), why(expected));
      assert.equal(store.isLetGo, true);
    });
  }

  test('an object that ends before the part, and none at all', async () => {
    const answers = { unsatisfiable: 'other', missing: 'missing' };
    for (const [status, expected] of Object.entries(answers)) {
      await assert.rejects(open({ getStream: async () => ({ status }) }, SPAN), why(expected));
    }
    await assert.rejects(open({}, SPAN), why('unstreamed'));
  });

  const WRONG = {
    'too few bytes': [['t', 'w'], 't', 'cut'],
    'bytes too many in a piece of their own': [['t', 'wo', '!'], 't', 'other'],
    'bytes too many in the last piece': [['t', 'wo!'], '', 'other'],
    'bytes too many after a single piece': [['two', '', '!'], '', 'other'],
  };
  for (const [name, [pieces, passedOn, expected]] of Object.entries(WRONG)) {
    test(`${name}: the last piece is never passed on`, async () => {
      const got = [];
      const reading = async () => {
        for await (const piece of await open(storeOf(pieces), SPAN)) got.push(Buffer.from(piece));
      };
      await assert.rejects(reading, why(expected));
      assert.equal(Buffer.concat(got).toString(), passedOn);
    });
  }
});
