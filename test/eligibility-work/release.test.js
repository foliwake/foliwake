// Room is given back on every exit: success, failure, abort while queued, abort while reading. It is held
// while the read may still hold memory, never longer.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPieceWork } from '../../packages/origin/dist/eligibility-work.js';

import { keyOf, settle, setup, track } from './helpers.js';

const IDLE = { pieces: 0, bytes: 0, queued: 0 };

test('success and failure both release the reservation', async () => {
  const { gate, work, reader } = setup();
  const ok = work.get(keyOf(1), 'shard');
  const bad = work.get(keyOf(2), 'shard');
  await settle();
  reader.reads[0].resolve('ok');
  reader.reads[1].reject(new Error('damaged'));
  await ok;
  await assert.rejects(bad, /damaged/);
  assert.deepEqual(gate.usage(), IDLE);
});

test('an already aborted request is incomplete at once and queues nothing', async () => {
  const { gate, work, reader } = setup();
  const outcome = await work.get(keyOf(1), 'root', { signal: AbortSignal.abort() });
  assert.deepEqual(outcome, { status: 'incomplete', reason: 'aborted' });
  await settle();
  assert.equal(reader.reads.length, 0);
  assert.deepEqual(gate.usage(), IDLE);
});

test('an abort while queued withdraws the request; the read never starts', async () => {
  const { gate, work, reader } = setup();
  for (let n = 0; n < 4; n += 1) work.get(keyOf(n), 'shard');
  const controller = new AbortController();
  const queued = track(work.get(keyOf(9), 'shard', { signal: controller.signal }));
  await settle();
  controller.abort();
  await settle();
  assert.deepEqual(queued.value, { status: 'incomplete', reason: 'aborted' });
  assert.equal(gate.usage().queued, 0);
  for (const read of reader.running()) read.resolve('done');
  await settle();
  assert.equal(
    reader.reads.some((read) => read.key === keyOf(9)),
    false,
  );
  assert.deepEqual(gate.usage(), IDLE);
});

test('the last request leaving aborts the read; room is released only when the read settles', async () => {
  const { gate, work, reader } = setup();
  const controller = new AbortController();
  const outcome = track(work.get(keyOf(1), 'shard', { signal: controller.signal }));
  await settle();
  const read = reader.reads[0];
  controller.abort();
  await settle();
  assert.deepEqual(outcome.value, { status: 'incomplete', reason: 'aborted' });
  assert.equal(read.signal.aborted, true);
  assert.deepEqual(gate.usage(), IDLE, 'the controlled read rejects on abort, so the room is back');
});

test('a read that ignores its abort keeps its room until it settles', async () => {
  const { gate, work, reader } = setup({ ignoresAbort: true });
  const controller = new AbortController();
  work.get(keyOf(1), 'shard', { signal: controller.signal });
  await settle();
  controller.abort();
  await settle();
  assert.equal(gate.usage().pieces, 1, 'memory may still be held: the room is not given back yet');
  assert.equal(work.inFlight(), 0, 'a new request opens a fresh read');
  reader.reads[0].resolve('late');
  await settle();
  assert.deepEqual(gate.usage(), IDLE);
});

test('one request leaving does not stop the read for the others', async () => {
  const { work, reader } = setup();
  const controller = new AbortController();
  const leaving = work.get(keyOf(1), 'shard', { signal: controller.signal });
  const staying = work.get(keyOf(1), 'shard');
  await settle();
  controller.abort();
  assert.deepEqual(await leaving, { status: 'incomplete', reason: 'aborted' });
  assert.equal(reader.reads[0].signal.aborted, false);
  reader.reads[0].resolve('value');
  assert.deepEqual(await staying, { status: 'read', value: 'value' });
});

test('a request leaving between admission and the start of its read releases the room', async () => {
  const { gate, work, reader } = setup();
  const controller = new AbortController();
  const outcome = work.get(keyOf(1), 'shard', { signal: controller.signal });
  assert.equal(gate.usage().pieces, 1, 'admitted at once, its read starts in a later job');
  controller.abort();
  assert.deepEqual(await outcome, { status: 'incomplete', reason: 'aborted' });
  await settle();
  assert.equal(reader.reads.length, 0);
  assert.deepEqual(gate.usage(), IDLE);
});

test('a reader that throws before its first await still releases', async () => {
  const { gate, work } = setup();
  work.get(keyOf(1), 'shard');
  await settle();
  assert.equal(gate.usage().pieces, 1);
  const throwing = createPieceWork({
    share: gate.share(),
    read: () => {
      throw new Error('sync failure');
    },
  });
  await assert.rejects(throwing.get(keyOf(2), 'shard'), /sync failure/);
  assert.equal(gate.usage().pieces, 1, 'only the other read is still held');
});
