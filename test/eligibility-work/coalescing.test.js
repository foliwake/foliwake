// Requests for the same piece share one read per key and kind; a kind never joins a read of the other.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ROOT, SHARD, keyOf, settle, setup, track } from './helpers.js';

test('one read for many requests of the same key and kind; each gets the value', async () => {
  const { work, reader } = setup();
  const outcomes = Array.from({ length: 10 }, () => work.get(keyOf(1), 'shard'));
  await settle();
  assert.equal(reader.reads.length, 1);
  assert.equal(work.inFlight(), 1);
  const value = { piece: 1 };
  reader.reads[0].resolve(value);
  for (const outcome of await Promise.all(outcomes)) assert.deepEqual(outcome, { status: 'read', value });
  assert.equal(work.inFlight(), 0);
});

test('a shard lookup never joins a read opened with the root ceiling, and the reverse', async () => {
  const { work, reader } = setup();
  const asRoot = work.get(keyOf(1), 'root');
  const asShard = work.get(keyOf(1), 'shard');
  await settle();
  assert.equal(reader.reads.length, 2);
  const byKind = Object.fromEntries(reader.reads.map((read) => [read.kind, read]));
  assert.equal(byKind.root.ceiling, ROOT);
  assert.equal(byKind.shard.ceiling, SHARD);
  byKind.root.resolve('root value');
  byKind.shard.resolve('shard value');
  assert.deepEqual(await asRoot, { status: 'read', value: 'root value' });
  assert.deepEqual(await asShard, { status: 'read', value: 'shard value' });
});

test('a request for a shard reads with the shard ceiling even when a root read of the key is running', async () => {
  const { work, reader } = setup();
  work.get(keyOf(7), 'root');
  await settle();
  work.get(keyOf(7), 'shard');
  await settle();
  const shardRead = reader.reads.find((read) => read.kind === 'shard');
  assert.equal(shardRead.ceiling, SHARD);
  assert.equal(shardRead.declare(SHARD + 1), false, 'a size over the shard ceiling is refused');
});

test('a failed read reaches every request that waited for it; the next request reads again', async () => {
  const { work, reader } = setup();
  const first = work.get(keyOf(2), 'shard');
  const second = work.get(keyOf(2), 'shard');
  await settle();
  const failure = new Error('store unavailable');
  reader.reads[0].reject(failure);
  await assert.rejects(first, failure);
  await assert.rejects(second, failure);
  const again = work.get(keyOf(2), 'shard');
  await settle();
  assert.equal(reader.reads.length, 2);
  reader.reads[1].resolve('fresh');
  assert.deepEqual(await again, { status: 'read', value: 'fresh' });
});

test('nothing is kept: a request after a read finished opens a new read', async () => {
  const { work, reader } = setup();
  const first = work.get(keyOf(3), 'root');
  await settle();
  reader.reads[0].resolve('one');
  await first;
  work.get(keyOf(3), 'root');
  await settle();
  assert.equal(reader.reads.length, 2);
});

test('a request that joins a running read waits for it, past the wait for room', async () => {
  const { clock, work, reader } = setup({ waitMs: 100 });
  work.get(keyOf(4), 'shard');
  await settle();
  const late = track(work.get(keyOf(4), 'shard'));
  clock.advance(1_000);
  await settle();
  assert.equal(late.isSettled, false, 'the wait bounds only the time spent waiting for room');
  reader.reads[0].resolve('value');
  await settle();
  assert.deepEqual(late.value, { status: 'read', value: 'value' });
});

test('every request gets the same shared value and applies its own context to it', async () => {
  const { work, reader } = setup();
  const placeA = work.get(keyOf(5), 'shard').then((outcome) => ({ place: 'a', outcome }));
  const placeB = work.get(keyOf(5), 'shard').then((outcome) => ({ place: 'b', outcome }));
  await settle();
  const bytes = new Uint8Array([1, 2, 3]);
  reader.reads[0].resolve(bytes);
  const [a, b] = await Promise.all([placeA, placeB]);
  assert.equal(a.outcome.value, bytes);
  assert.equal(b.outcome.value, bytes);
  assert.equal(reader.reads.length, 1, 'one read and one parse for both places');
});

test('a replacement read overlaps the abandoned one; the old one settling never touches the new', async () => {
  const { gate, work, reader } = setup({ ignoresAbort: true });
  const controller = new AbortController();
  const abandoned = work.get(keyOf(6), 'shard', { signal: controller.signal });
  await settle();
  controller.abort();
  assert.deepEqual(await abandoned, { status: 'incomplete', reason: 'aborted' });
  const first = track(work.get(keyOf(6), 'shard'));
  await settle();
  assert.equal(reader.reads.length, 2, 'a fresh read, beside the old one still running');
  assert.equal(gate.usage().pieces, 2);
  const [old, replacement] = reader.reads;
  old.resolve('old');
  await settle();
  assert.equal(first.isSettled, false, 'the old read answers nobody');
  assert.equal(work.inFlight(), 1, 'the replacement is still the flight of its key');
  const joined = track(work.get(keyOf(6), 'shard'));
  await settle();
  assert.equal(reader.reads.length, 2, 'a later request joins the replacement');
  replacement.resolve('new');
  await settle();
  assert.deepEqual(first.value, { status: 'read', value: 'new' });
  assert.deepEqual(joined.value, { status: 'read', value: 'new' });
  assert.deepEqual(gate.usage(), { pieces: 0, bytes: 0, queued: 0 });
});
