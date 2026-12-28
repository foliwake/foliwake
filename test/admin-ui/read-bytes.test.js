// The bytes of an answer as a viewer of the dashboard gets them (admin-ui/src/api/read-bytes.ts): no more than were
// wanted, whatever is sent, and never a part of a file as if it were all of it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { readAtMost } = await importSource('api/read-bytes.ts');

/** An answer of pieces, which counts how many were taken; `end` is what comes after them. */
function answerOf(pieces, end = (controller) => controller.close()) {
  const taken = { pieces: 0, isCancelled: false };
  const pull = (controller) => {
    if (taken.pieces === pieces.length) return end(controller);
    controller.enqueue(Uint8Array.from(pieces[taken.pieces]));
    taken.pieces += 1;
  };
  const cancel = () => void (taken.isCancelled = true);
  return { taken, body: new ReadableStream({ pull, cancel }, { highWaterMark: 0 }) };
}

test('a file in pieces', async () => {
  assert.deepEqual([...(await readAtMost(answerOf([[1, 2], [], [3]]), 3))], [1, 2, 3]);
});

test('of a longer answer only what was wanted is taken', async () => {
  const answer = answerOf([[1, 2], [3, 4], [5], [6]]);
  assert.deepEqual([...(await readAtMost(answer, 3))], [1, 2, 3]);
  assert.deepEqual(answer.taken, { pieces: 2, isCancelled: true });
});

test('one that ends too early or breaks off fails in words', async () => {
  const broken = (controller) => controller.error(new TypeError('network error'));
  for (const answer of [answerOf([[1, 2]]), answerOf([[1, 2]], broken), { body: null }]) {
    await assert.rejects(readAtMost(answer, 3), { name: 'ApiError', message: /did not arrive whole/ });
  }
});

test('one that was stopped says so', async () => {
  const stopped = (controller) => controller.error(new DOMException('stopped', 'AbortError'));
  await assert.rejects(readAtMost(answerOf([[1]], stopped), 3), { name: 'AbortError' });
});
