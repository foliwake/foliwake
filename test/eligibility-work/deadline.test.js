// The wait for room is bounded even when timers are delivered late: every deadline is checked again when
// room comes, so a request past it is incomplete, never read after its wait.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPieceWork, createWorkGate } from '../../packages/origin/dist/eligibility-work.js';

import { keyOf, laggingClock, settle, setup, track } from './helpers.js';

const ONE_PIECE = { piecesAtOnce: 1, bytesAtOnce: 4 * 1024 * 1024 };

test('admission after a late timer: overdue requests are busy, the others keep the read', async () => {
  const clock = laggingClock();
  const { work, reader } = setup({ clock, processLimits: ONE_PIECE, waitMs: 2_000 });
  work.get(keyOf(1), 'shard');
  const overdue = track(work.get(keyOf(2), 'shard'));
  clock.lag(1_500);
  const inTime = track(work.get(keyOf(2), 'shard'));
  clock.lag(1_000);
  await settle();
  assert.equal(overdue.isSettled, false, 'its timer was not delivered yet');
  reader.reads[0].resolve('first');
  await settle();
  assert.deepEqual(overdue.value, { status: 'incomplete', reason: 'busy' });
  assert.equal(inTime.isSettled, false);
  const second = reader.reads.find((read) => read.key === keyOf(2));
  second.resolve('second');
  await settle();
  assert.deepEqual(inTime.value, { status: 'read', value: 'second' });
  assert.equal(clock.pendingTimers(), 0);
});

test('admission after a late timer with every request overdue: no read, the room goes back at once', async () => {
  const clock = laggingClock();
  const { gate, work, reader } = setup({ clock, processLimits: ONE_PIECE, waitMs: 2_000 });
  work.get(keyOf(1), 'shard');
  const overdue = track(work.get(keyOf(2), 'shard'));
  const next = track(work.get(keyOf(3), 'shard'));
  clock.lag(2_000);
  await settle();
  reader.reads[0].resolve('first');
  await settle();
  assert.deepEqual(overdue.value, { status: 'incomplete', reason: 'busy' });
  assert.deepEqual(next.value, { status: 'incomplete', reason: 'busy' });
  assert.deepEqual(
    reader.reads.map((read) => read.key),
    [keyOf(1)],
  );
  assert.deepEqual(gate.usage(), { pieces: 0, bytes: 0, queued: 0 });
  assert.equal(work.inFlight(), 0);
  assert.equal(clock.pendingTimers(), 0);
});

test('system clock: a synchronous reader outlasting the wait does not let the next request read', async () => {
  const gate = createWorkGate(ONE_PIECE);
  const busyFor = (ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until);
  };
  const read = async ({ key }) => {
    if (key === keyOf(1)) busyFor(50);
    return key;
  };
  const work = createPieceWork({ share: gate.share(), read, waitMs: 5 });
  const first = work.get(keyOf(1), 'shard');
  const second = work.get(keyOf(2), 'shard');
  assert.deepEqual(await first, { status: 'read', value: keyOf(1) });
  assert.deepEqual(await second, { status: 'incomplete', reason: 'busy' });
});
