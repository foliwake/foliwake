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
  clock.lag(2_001);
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

test('thousands of overdue flights expire in one pass: no deep recursion, nothing leaked, room usable', async () => {
  const clock = laggingClock();
  const { gate, work, reader } = setup({ clock, processLimits: ONE_PIECE, waitMs: 2_000 });
  work.get(keyOf(0), 'shard');
  const overdue = Array.from({ length: 5_000 }, (_, n) => track(work.get(keyOf(n + 1), 'shard')));
  await settle();
  clock.lag(2_001);
  reader.reads[0].resolve('first');
  await settle();
  assert.ok(
    overdue.every((entry) => entry.value?.reason === 'busy'),
    'every overdue request is busy',
  );
  assert.deepEqual(gate.usage(), { pieces: 0, bytes: 0, queued: 0 });
  assert.equal(work.inFlight(), 0);
  assert.equal(clock.pendingTimers(), 0);
  const fresh = track(work.get(keyOf(9_999), 'shard'));
  await settle();
  reader.reads.at(-1).resolve('fresh');
  await settle();
  assert.deepEqual(fresh.value, { status: 'read', value: 'fresh' });
  assert.equal(reader.reads.length, 2);
});

test('a zero wait admits what has room now and refuses only what would queue', async () => {
  const { gate, work, reader } = setup({ processLimits: ONE_PIECE, waitMs: 0 });
  const admitted = track(work.get(keyOf(1), 'shard'));
  const joined = track(work.get(keyOf(1), 'shard'));
  const refused = track(work.get(keyOf(2), 'shard'));
  await settle();
  assert.deepEqual(refused.value, { status: 'incomplete', reason: 'busy' }, 'it would have queued');
  assert.deepEqual(gate.usage().queued, 0);
  reader.reads[0].resolve('value');
  await settle();
  assert.deepEqual(admitted.value, { status: 'read', value: 'value' });
  assert.deepEqual(joined.value, { status: 'read', value: 'value' }, 'joining a running read is not a wait');
  assert.equal(reader.reads.length, 1);
});

test('a zero wait keeps the lone-piece exception on an idle gate', async () => {
  const { gate, work, reader } = setup({ processLimits: { piecesAtOnce: 4, bytesAtOnce: 1_000 }, waitMs: 0 });
  const alone = track(work.get(keyOf(1), 'root'));
  const second = track(work.get(keyOf(2), 'shard'));
  await settle();
  assert.equal(reader.reads.length, 1, 'over the byte cap, admitted alone');
  assert.deepEqual(second.value, { status: 'incomplete', reason: 'busy' });
  reader.reads[0].resolve('root');
  await settle();
  assert.deepEqual(alone.value, { status: 'read', value: 'root' });
  assert.deepEqual(gate.usage(), { pieces: 0, bytes: 0, queued: 0 });
});

/** A clock that moves one millisecond every time it is read, as a busy system clock can between calls. */
function tickingClock() {
  const base = laggingClock();
  return { ...base, now: () => (base.lag(1), base.now()) };
}

test('a zero wait admits on an idle gate even when the clock moves during the call', async () => {
  const { work, reader } = setup({ clock: tickingClock(), processLimits: ONE_PIECE, waitMs: 0 });
  const first = track(work.get(keyOf(1), 'shard'));
  const refused = track(work.get(keyOf(2), 'shard'));
  await settle();
  assert.equal(reader.reads.length, 1);
  assert.deepEqual(refused.value, { status: 'incomplete', reason: 'busy' });
  reader.reads[0].resolve('value');
  await settle();
  assert.deepEqual(first.value, { status: 'read', value: 'value' });
});

test('a zero wait keeps the lone-piece exception when the clock moves during the call', async () => {
  const limits = { piecesAtOnce: 4, bytesAtOnce: 1_000 };
  const { gate, work, reader } = setup({ clock: tickingClock(), processLimits: limits, waitMs: 0 });
  const alone = track(work.get(keyOf(1), 'root'));
  await settle();
  assert.equal(reader.reads.length, 1, 'over the byte cap, admitted alone');
  reader.reads[0].resolve('root');
  await settle();
  assert.deepEqual(alone.value, { status: 'read', value: 'root' });
  assert.deepEqual(gate.usage(), { pieces: 0, bytes: 0, queued: 0 });
});
