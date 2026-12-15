// piecesOf (packages/versioned-repository/src/store/stream-pieces.ts): the pieces of a stream in order; an abort, or a
// reader that stops early, cancels the stream once and waits until it has let go; the stream is unlocked at the end.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { piecesOf } from '@foliwake/versioned-repository/store';

const T = { timeout: 20_000 };

/** A stream of these pieces; it stays open after them when `stalls`. `seen.cancelled`: each finished cancellation. */
function streamOf(pieces, { stalls = false, fails = false } = {}) {
  const seen = { cancelled: [] };
  const stream = new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(Uint8Array.of(piece));
      if (!stalls) controller.close();
    },
    async cancel(reason) {
      await sleep(50);
      seen.cancelled.push(reason);
      if (fails) throw new Error('the cancellation failed');
    },
  });
  return { stream, seen };
}

async function collect(stream, signal, onPiece = () => {}) {
  const read = [];
  for await (const [piece] of piecesOf(stream, signal)) {
    read.push(piece);
    if (onPiece(piece) === 'stop') break;
  }
  return read;
}

test('a stream read to its end is not cancelled, and is unlocked', T, async () => {
  const { stream, seen } = streamOf([1, 2, 3]);
  assert.deepEqual(await collect(stream), [1, 2, 3]);
  assert.deepEqual(seen.cancelled, []);
  assert.equal(stream.locked, false);
});

test('a reader that stops early waits for the cancellation', T, async () => {
  const { stream, seen } = streamOf([1, 2, 3], { stalls: true });
  assert.deepEqual(await collect(stream, undefined, () => 'stop'), [1]);
  assert.equal(seen.cancelled.length, 1);
  assert.equal(stream.locked, false);
});

for (const fails of [false, true]) {
  test(`an abort while a piece is awaited ends after one cancellation (failing: ${fails})`, T, async () => {
    const { stream, seen } = streamOf([1], { stalls: true, fails });
    const controller = new AbortController();
    const gone = new Error('gone');
    const reading = collect(stream, controller.signal);
    setTimeout(() => controller.abort(gone), 20);
    await assert.rejects(reading, gone);
    assert.deepEqual(seen.cancelled, [gone], 'finished before the reading ended');
    assert.equal(stream.locked, false);
  });
}

test('an error of the stream is passed on, and the stream is unlocked', T, async () => {
  const broken = new Error('broken');
  const stream = new ReadableStream({ pull: (controller) => controller.error(broken) });
  await assert.rejects(collect(stream), broken);
  assert.equal(stream.locked, false);
});
