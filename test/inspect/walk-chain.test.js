// The inspector's walk of the live chain (src/inspect/walk-chain.ts): one request, one walk from the pinned head,
// within the request's history share; nothing is kept between requests. Depth 0 is the head.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { putRecordAt } from '@foliwake/versioned-repository/foliwake-records';

import { openInspection } from '../../dist/inspect/boundary.js';
import { RequestBudget } from '../../dist/inspect/budget.js';
import { Lanes } from '../../dist/inspect/lanes.js';
import { Latch, InspectSlots, answerWithin } from '../../dist/inspect/lifetimes.js';
import { DEFAULT_LIMITS } from '../../dist/inspect/limits.js';
import { walkChain } from '../../dist/inspect/walk-chain.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createFakeClock, deferred, settle, watchdog } from '../helpers/fake-clock.js';

const SITE = 's';
const id = (n) => `sr_${n.toString(16).padStart(32, '0')}`;
const release = (n, parent) => ({ site: SITE, content_release: `cr_${n}`, code_release: 'cd_x', parent });
const CONFIG = { store: { endpoint: 'https://s3.example.com', bucket: 'b' }, stateDir: '/x', dbPath: '/x/db' };

/** Releases `from` … `from + length - 1`, each the parent of the next; `parentOf` overrides a parent. */
async function chain(store, length, { from = 1, skip = [], parentOf = {} } = {}) {
  for (let n = from; n < from + length; n += 1) {
    if (skip.includes(n)) continue;
    const parent = n in parentOf ? parentOf[n] : n > 1 ? id(n - 1) : null;
    await putRecordAt(store, `site-releases/${id(n)}.json`, release(n, parent));
  }
}

function counting(store) {
  const counts = { reads: 0 };
  const readBounded = (key, ...rest) => {
    counts.reads += 1;
    return store.readBounded(key, ...rest);
  };
  return { counts, store: { get: (key, options) => store.get(key, options), readBounded } };
}

/** One request: its own budget and lanes. */
async function ask(spy, head, target, limits = {}) {
  const { clock } = createFakeClock();
  const budget = new RequestBudget({ ...DEFAULT_LIMITS, ...limits }, clock);
  const lanes = new Lanes({ concurrency: 8, clock, deadline: budget.deadline });
  const reads = openInspection({ site: CONFIG, budget, store: spy.store }).forPhase(lanes.queue('history'));
  const before = spy.counts.reads;
  const answer = await walkChain(reads, { site: SITE, head, target, budget });
  lanes.close();
  return { ...answer, reads: spy.counts.reads - before };
}

async function longChain() {
  const memory = createMemoryStore();
  await chain(memory, 200);
  return { spy: counting(memory), head: id(200), depth: (d) => id(200 - d), memory };
}

test('within the share: proven with its parent and child; deeper: beyond capacity, never absent', async () => {
  const { spy, head, depth } = await longChain();
  const near = await ask(spy, head, depth(31));
  assert.deepEqual([near.status, near.child, near.parent, near.reads], ['proven', depth(30), depth(32), 32]);
  const deep = await ask(spy, head, depth(40));
  assert.deepEqual([deep.status, deep.reachedTo, deep.reads], ['beyond-capacity', depth(31), 32]);
  const operator = await ask(spy, head, depth(150), { historyRecords: 1000, records: 2000 });
  assert.deepEqual([operator.status, operator.child], ['proven', depth(149)]);
  const current = await ask(spy, head, head);
  assert.deepEqual([current.status, current.parent, current.reads], ['current', depth(1), 1]);
});

test('absent only when the walk reached the first release; a stopped request is unverified', async () => {
  const memory = createMemoryStore();
  await chain(memory, 5);
  const spy = counting(memory);
  assert.equal((await ask(spy, id(5), id(999))).status, 'absent');
  assert.equal((await ask(spy, id(5), 'not-an-id')).status, 'absent');
  const tight = await ask(spy, id(5), id(999), { historyRecords: 2 });
  assert.equal(tight.status, 'beyond-capacity');
  const noRecords = await ask(spy, id(5), id(999), { records: 1 });
  assert.deepEqual([noRecords.status, noRecords.stoppedBy, noRecords.reachedTo], ['unverified', 'records', id(5)]);
});

test('cycles are broken: a self-cycle, a two-release cycle, and one longer than a share', async () => {
  const self = createMemoryStore();
  await chain(self, 3, { parentOf: { 3: id(3) } });
  assert.equal((await ask(counting(self), id(3), id(1))).status, 'broken');
  const two = createMemoryStore();
  await chain(two, 2, { parentOf: { 1: id(2) } });
  const twice = [await ask(counting(two), id(2), id(9)), await ask(counting(two), id(2), id(9))];
  assert.deepEqual(
    twice.map((a) => a.status),
    ['broken', 'broken'],
    'every request finds the cycle',
  );
  assert.match(twice[1].problem, /cycle/);
  const long = createMemoryStore();
  await chain(long, 40, { parentOf: { 1: id(40) } });
  const local = { historyRecords: 1000, records: 2000 };
  assert.equal((await ask(counting(long), id(40), id(999), local)).status, 'broken');
});

test('a malformed parent link is broken there', async () => {
  const memory = createMemoryStore();
  await chain(memory, 4, { parentOf: { 3: 'sr_bad' } });
  const answer = await ask(counting(memory), id(4), id(1));
  assert.deepEqual([answer.status, answer.at], ['broken', 'sr_bad']);
  assert.match(answer.problem, /invalid site release id/);
});

test('a missing record is broken in every request; what is above it is still proven', async () => {
  const memory = createMemoryStore();
  await chain(memory, 10, { skip: [6] });
  const spy = counting(memory);
  const broken = await ask(spy, id(10), id(2));
  assert.deepEqual([broken.status, broken.at], ['broken', id(6)]);
  assert.equal((await ask(spy, id(10), id(8))).status, 'proven');
});

test("a request's own record ceiling is unverified, and the next request with room proves the release", async () => {
  const memory = createMemoryStore();
  await chain(memory, 5);
  const spy = counting(memory);
  const small = await ask(spy, id(5), id(2), { recordMaxBytes: 10 });
  assert.deepEqual([small.status, small.stoppedBy], ['unverified', 'record-bytes']);
  const normal = await ask(spy, id(5), id(2));
  assert.equal(normal.status, 'proven');
});

test('a former head that is no longer current has its newer neighbour as its child', async () => {
  const memory = createMemoryStore();
  await chain(memory, 4);
  const spy = counting(memory);
  assert.equal((await ask(spy, id(4), id(4))).status, 'current');
  await chain(memory, 2, { from: 5 });
  assert.equal((await ask(spy, id(6), id(6))).status, 'current');
  const former = await ask(spy, id(6), id(4));
  assert.deepEqual([former.status, former.child, former.parent], ['proven', id(5), id(3)]);
});

test('a history read that settles after the answer changes nothing and starts no store call', async () => {
  const dog = watchdog(10_000);
  const memory = createMemoryStore();
  await chain(memory, 3);
  const pending = deferred();
  const calls = [];
  const store = {
    get: (key) => memory.get(key),
    readBounded: (key, ...rest) => {
      calls.push(key);
      return calls.length === 1
        ? pending.promise.then(() => memory.readBounded(key, ...rest))
        : memory.readBounded(key, ...rest);
    },
  };
  const { clock, advance } = createFakeClock();
  const budget = new RequestBudget(DEFAULT_LIMITS, clock);
  const lanes = new Lanes({ concurrency: 8, clock, deadline: budget.deadline });
  const reads = openInspection({ site: CONFIG, budget, store }).forPhase(lanes.queue('history'));
  const latch = new Latch();
  const state = { answer: null };
  const build = walkChain(reads, { site: SITE, head: id(3), target: id(1), budget }).then((answer) => {
    latch.write(() => (state.answer = answer));
  });
  const snapshot = () => ({ answer: state.answer });
  const answered = answerWithin({ build, lanes, latch, slot: new InspectSlots().acquire('s'), clock, snapshot });
  try {
    await advance(10_000);
    const sent = await Promise.race([answered, dog.fired]);
    assert.deepEqual(sent, { answer: null });
    pending.resolve();
    await settle();
    await build.catch(() => {}); // the late step sees its read refused: aborted by the build stop
    assert.equal(state.answer, null, 'the late result was not published');
    assert.deepEqual(calls, [`site-releases/${id(3)}.json`], 'no store call started after the answer');
  } finally {
    pending.resolve();
    dog.cancel();
  }
});
