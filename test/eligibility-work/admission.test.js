// The cap on work at once, the bounded wait, and INCOMPLETE as the only outcome of an exhausted cap.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  INDEX_BYTES_AT_ONCE,
  INDEX_READS_AT_ONCE,
  INDEX_WAIT_MS,
  createWorkGate,
} from '../../packages/origin/dist/eligibility-work.js';

import { ROOT, SHARD, keyOf, settle, setup, track } from './helpers.js';

test('the proposed figures of the design', () => {
  assert.equal(INDEX_READS_AT_ONCE, 4);
  assert.equal(INDEX_BYTES_AT_ONCE, 4 * 1024 * 1024);
  assert.equal(INDEX_WAIT_MS, 2_000);
});

test('at most four pieces are read at once; a finished one admits the next', async () => {
  const { gate, work, reader } = setup();
  const outcomes = Array.from({ length: 6 }, (_, n) => work.get(keyOf(n), 'shard'));
  await settle();
  assert.equal(reader.reads.length, 4);
  assert.deepEqual(gate.usage(), { pieces: 4, bytes: 4 * SHARD, queued: 2 });
  reader.reads[0].resolve('done');
  await settle();
  assert.equal(reader.reads.length, 5);
  for (const read of reader.running()) read.resolve('done');
  await settle();
  for (const read of reader.running()) read.resolve('done');
  assert.equal((await Promise.all(outcomes)).length, 6);
  assert.deepEqual(gate.usage(), { pieces: 0, bytes: 0, queued: 0 });
});

test('declared bytes are capped: two roots at their ceiling fill 4 MiB, a declared size frees room', async () => {
  const { gate, work, reader } = setup();
  for (const n of [1, 2, 3]) work.get(keyOf(n), 'root');
  await settle();
  assert.equal(reader.reads.length, 2);
  assert.equal(gate.usage().bytes, 2 * ROOT);
  assert.equal(reader.reads[0].declare(40_000), true);
  await settle();
  assert.equal(reader.reads.length, 2, 'one small root leaves too little room for a third at its ceiling');
  assert.equal(reader.reads[1].declare(60_000), true);
  await settle();
  assert.equal(reader.reads.length, 3, 'the third root is admitted once both declared their sizes');
  assert.equal(gate.usage().bytes, 100_000 + ROOT);
});

test('a single piece is always admitted when nothing else is in flight', async () => {
  const { gate, work, reader } = setup({ processLimits: { piecesAtOnce: 4, bytesAtOnce: 1_000 } });
  work.get(keyOf(1), 'shard');
  work.get(keyOf(2), 'shard');
  await settle();
  assert.equal(reader.reads.length, 1, 'over the byte cap, alone');
  assert.equal(gate.usage().queued, 1);
});

test('past the wait the outcome is incomplete, the read never starts, and nothing stays queued', async () => {
  const { clock, gate, work, reader } = setup({ waitMs: 2_000 });
  for (let n = 0; n < 4; n += 1) work.get(keyOf(n), 'shard');
  const late = track(work.get(keyOf(9), 'shard'));
  await settle();
  clock.advance(1_999);
  await settle();
  assert.equal(late.isSettled, false);
  clock.advance(1);
  await settle();
  assert.deepEqual(late.value, { status: 'incomplete', reason: 'busy' });
  assert.equal(
    reader.reads.some((read) => read.key === keyOf(9)),
    false,
  );
  assert.equal(gate.usage().queued, 0);
  assert.equal(work.inFlight(), 4);
});

test('a request that joins a queued read keeps its own deadline', async () => {
  const { clock, work, reader } = setup({ waitMs: 2_000 });
  for (let n = 0; n < 4; n += 1) work.get(keyOf(n), 'shard');
  const first = track(work.get(keyOf(9), 'shard'));
  clock.advance(1_500);
  const second = track(work.get(keyOf(9), 'shard'));
  clock.advance(500);
  await settle();
  assert.deepEqual(first.value, { status: 'incomplete', reason: 'busy' });
  assert.equal(second.isSettled, false, 'the queued read stays for the request still waiting');
  reader.reads[0].resolve('done');
  await settle();
  const ninth = reader.reads.find((read) => read.key === keyOf(9));
  ninth.resolve('ninth');
  await settle();
  assert.deepEqual(second.value, { status: 'read', value: 'ninth' });
});

test('a declared size over the ceiling is refused; a piece declares its size once', async () => {
  const { gate, work, reader } = setup();
  work.get(keyOf(1), 'shard');
  work.get(keyOf(2), 'shard');
  await settle();
  const [over, twice] = reader.reads;
  assert.equal(over.declare(SHARD + 1), false);
  assert.equal(gate.usage().bytes, 2 * SHARD, 'a refused size changes no reservation');
  assert.equal(twice.declare(10), true);
  assert.throws(() => twice.declare(5), /once/);
});

test('a large piece is not starved by smaller ones arriving behind it', async () => {
  const limits = { piecesAtOnce: 10, bytesAtOnce: 4 * SHARD };
  const { work, reader } = setup({ processLimits: limits, waitMs: 60_000 });
  for (let n = 0; n < 4; n += 1) work.get(keyOf(n), 'shard');
  work.get(keyOf(100), 'root');
  work.get(keyOf(5), 'shard');
  await settle();
  reader.reads[0].resolve('done');
  await settle();
  assert.equal(
    reader.reads.some((read) => read.key === keyOf(5)),
    false,
    'the shard waits behind the root',
  );
  for (const read of reader.running()) read.resolve('done');
  await settle();
  assert.deepEqual(
    reader.running().map((read) => read.kind),
    ['root'],
    'the root runs alone, over the byte cap',
  );
});

test('invalid limits, kinds and shares are refused', () => {
  assert.throws(() => createWorkGate({ piecesAtOnce: 0, bytesAtOnce: 1 }), RangeError);
  assert.throws(() => createWorkGate({ piecesAtOnce: 1, bytesAtOnce: 1.5 }), RangeError);
  const gate = createWorkGate();
  assert.throws(() => gate.share({ piecesAtOnce: 5, bytesAtOnce: 1 }), /cannot pass/);
  const { work } = setup();
  assert.throws(() => work.get(keyOf(1), 'code'), TypeError);
});
