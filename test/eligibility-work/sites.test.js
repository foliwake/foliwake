// One process, many handlers (sites): the process cap is shared, each handler's share caps it alone,
// accounting and coalescing never cross from one handler to another.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createManualClock, createWorkGate } from '../../packages/origin/dist/eligibility-work.js';

import { SHARD, handlerOn, keyOf, settle, track } from './helpers.js';

function process(limits) {
  const clock = createManualClock();
  const gate = createWorkGate(limits);
  return { clock, gate, site: (options) => handlerOn(gate, clock, options) };
}

test('the process cap is shared by every handler', async () => {
  const { gate, site } = process();
  const a = site();
  const b = site();
  for (let n = 0; n < 4; n += 1) a.work.get(keyOf(n), 'shard');
  const waiting = track(b.work.get(keyOf(50), 'shard'));
  await settle();
  assert.equal(b.reader.reads.length, 0);
  assert.deepEqual(gate.usage(), { pieces: 4, bytes: 4 * SHARD, queued: 1 });
  a.reader.reads[0].resolve('done');
  await settle();
  assert.equal(b.reader.reads.length, 1);
  b.reader.reads[0].resolve('b');
  await settle();
  assert.deepEqual(waiting.value, { status: 'read', value: 'b' });
});

test('a handler over its share is passed over; another site behind it still runs', async () => {
  const { gate, site } = process();
  const busy = site({ limits: { piecesAtOnce: 2, bytesAtOnce: 2 * SHARD } });
  const quiet = site();
  for (let n = 0; n < 3; n += 1) busy.work.get(keyOf(n), 'shard');
  quiet.work.get(keyOf(70), 'shard');
  await settle();
  assert.equal(busy.reader.reads.length, 2);
  assert.equal(quiet.reader.reads.length, 1, 'not held up by the busy site queued ahead of it');
  assert.deepEqual(busy.share.usage(), { pieces: 2, bytes: 2 * SHARD, queued: 1 });
  assert.deepEqual(quiet.share.usage(), { pieces: 1, bytes: SHARD, queued: 0 });
  assert.deepEqual(gate.usage(), { pieces: 3, bytes: 3 * SHARD, queued: 1 });
});

test('a busy site never turns another site into incomplete while the process has room', async () => {
  const { clock, site } = process();
  const busy = site({ limits: { piecesAtOnce: 1, bytesAtOnce: SHARD } });
  const quiet = site();
  for (let n = 0; n < 5; n += 1) busy.work.get(keyOf(n), 'shard');
  const answer = track(quiet.work.get(keyOf(90), 'shard'));
  await settle();
  quiet.reader.reads[0].resolve('quiet');
  clock.advance(5_000);
  await settle();
  assert.deepEqual(answer.value, { status: 'read', value: 'quiet' });
});

test('the same key on two handlers is two reads, each from its own reader', async () => {
  const { site } = process();
  const a = site();
  const b = site();
  const fromA = a.work.get(keyOf(1), 'root');
  const fromB = b.work.get(keyOf(1), 'root');
  await settle();
  assert.equal(a.reader.reads.length, 1);
  assert.equal(b.reader.reads.length, 1);
  a.reader.reads[0].resolve('store a');
  b.reader.reads[0].resolve('store b');
  assert.deepEqual(await fromA, { status: 'read', value: 'store a' });
  assert.deepEqual(await fromB, { status: 'read', value: 'store b' });
});

test('accounting is per handler and sums to the process', async () => {
  const { gate, site } = process();
  const sites = [site(), site(), site()];
  sites.forEach((handler, index) => {
    for (let n = 0; n <= index; n += 1) handler.work.get(keyOf(index * 10 + n), 'shard');
  });
  await settle();
  const perSite = sites.map((handler) => handler.share.usage());
  assert.deepEqual(
    perSite.map((usage) => usage.pieces + usage.queued),
    [1, 2, 3],
  );
  const sum = (field) => perSite.reduce((total, usage) => total + usage[field], 0);
  assert.deepEqual(gate.usage(), { pieces: sum('pieces'), bytes: sum('bytes'), queued: sum('queued') });
  sites[2].reader.reads[0].declare(100);
  assert.equal(sites[2].share.usage().bytes, sites[2].share.usage().pieces * SHARD - SHARD + 100);
  assert.equal(sites[0].share.usage().bytes, SHARD, "another site's declaration changes nothing here");
});
