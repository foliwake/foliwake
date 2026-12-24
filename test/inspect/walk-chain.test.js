// The inspector's bounded walk of the live chain and its cache (src/inspect/walk-chain.ts, chain-cache.ts), with a
// small cache (segment 50, frontier 10) over a chain of 200 releases. Depth 0 is the head. Each request has its own
// budget, and so its own history share (32 record reads).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { putRecordAt } from '@foliwake/versioned-repository/foliwake-records';

import { openInspection } from '../../dist/inspect/boundary.js';
import { RequestBudget } from '../../dist/inspect/budget.js';
import { ChainCache, ChainCaches } from '../../dist/inspect/chain-cache.js';
import { Lanes } from '../../dist/inspect/lanes.js';
import { DEFAULT_LIMITS } from '../../dist/inspect/limits.js';
import { walkChain } from '../../dist/inspect/walk-chain.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createFakeClock } from '../helpers/fake-clock.js';

const SITE = 's';
const CAPACITY = { segment: 50, frontier: 10 };
const id = (n) => `sr_${n.toString(16).padStart(32, '0')}`;

/** A chain of `length` releases, numbered from 1 (the first) up; returns the ID at each depth. */
async function chain(store, length, { from = 1, skip = [] } = {}) {
  for (let n = from; n < from + length; n += 1) {
    if (skip.includes(n)) continue;
    const record = { site: SITE, content_release: `cr_${n}`, code_release: 'cd_x', parent: n > 1 ? id(n - 1) : null };
    await putRecordAt(store, `site-releases/${id(n)}.json`, record);
  }
}

function counting(store) {
  const counts = { reads: 0 };
  return {
    counts,
    store: {
      get: (key, options) => store.get(key, options),
      readBounded: (key, ...rest) => {
        counts.reads += 1;
        return store.readBounded(key, ...rest);
      },
    },
  };
}

/** One request: its own budget and lanes, the shared cache. */
async function ask(spy, cache, head, target, limits = {}) {
  const { clock } = createFakeClock();
  const budget = new RequestBudget({ ...DEFAULT_LIMITS, ...limits }, clock);
  const lanes = new Lanes({ concurrency: 8, clock, deadline: budget.deadline });
  const site = { store: { endpoint: 'https://s3.example.com', bucket: 'b' }, stateDir: '/x', dbPath: '/x/db' };
  const reads = openInspection({ site, budget, store: spy.store }).forPhase(lanes.queue('history'));
  const before = spy.counts.reads;
  const answer = await walkChain(reads, { site: SITE, head, target, budget, cache });
  lanes.close();
  return { ...answer, reads: spy.counts.reads - before };
}

async function longChain() {
  const memory = createMemoryStore();
  await chain(memory, 200);
  const head = id(200);
  const depth = (d) => id(200 - d);
  return { spy: counting(memory), head, depth, memory };
}

test('a cold proof works down to the segment through Continue, one share per request', async () => {
  const { spy, head, depth } = await longChain();
  const cache = new ChainCache(CAPACITY);
  const first = await ask(spy, cache, head, depth(49));
  assert.deepEqual([first.status, first.reachedTo, first.reads], ['unverified', depth(31), 32]);
  const second = await ask(spy, cache, head, depth(49));
  assert.deepEqual([second.status, second.child, second.reads], ['proven', depth(48), 18]);
  const deeper = await ask(spy, cache, head, depth(60));
  assert.deepEqual([deeper.status, deeper.reads], ['beyond-capacity', 0]);
  const current = await ask(spy, cache, head, head);
  assert.deepEqual([current.status, current.parent, current.reads], ['current', depth(1), 0]);
});

/** Steps back from depth `from` to depth `to`, one request per step; returns the reads of each step. */
async function stepBack(spy, cache, head, depth, from, to) {
  const reads = [];
  for (let d = from + 1; d <= to; d += 1) {
    const step = await ask(spy, cache, head, depth(d));
    assert.equal(step.status, 'proven', `depth ${d}`);
    assert.equal(step.child, depth(d - 1));
    reads.push(step.reads);
  }
  return reads;
}

test('back, then forward across the frontier eviction boundary', async () => {
  const { spy, head, depth } = await longChain();
  const cache = new ChainCache(CAPACITY);
  await ask(spy, cache, head, depth(49));
  await ask(spy, cache, head, depth(49));
  const back = await stepBack(spy, cache, head, depth, 49, 120);
  assert.ok(
    back.every((reads) => reads === 1),
    'one read per step back',
  );
  assert.equal(cache.size, 50 + 10, 'the segment and the frontier, nothing else');
  for (let d = 119; d >= 111; d -= 1) {
    const forward = await ask(spy, cache, head, depth(d));
    assert.deepEqual([forward.status, forward.child, forward.reads], ['proven', depth(d - 1), 0], `depth ${d}`);
  }
  const restored = await ask(spy, cache, head, depth(110));
  assert.deepEqual([restored.status, restored.child, restored.reads], ['proven', 'unknown', 1], 'evicted: one read');
  assert.equal(restored.parent, depth(111));
  const lost = await ask(spy, cache, head, depth(109));
  assert.deepEqual([lost.status, lost.reads], ['beyond-capacity', 0], 'never absent');
  const evicted = await ask(spy, cache, head, depth(100));
  assert.equal(evicted.status, 'beyond-capacity');
  const again = await ask(spy, cache, head, depth(111));
  assert.deepEqual([again.status, again.child, again.reads], ['proven', depth(110), 0], 'links outlive eviction');
});

test('a new head prepends to the segment; the oldest move to the frontier; navigation still works', async () => {
  const { spy, head, depth, memory } = await longChain();
  const cache = new ChainCache(CAPACITY);
  await ask(spy, cache, head, depth(49));
  await ask(spy, cache, head, depth(49));
  await chain(memory, 5, { from: 201 });
  const newHead = id(205);
  const moved = await ask(spy, cache, newHead, depth(49));
  assert.deepEqual([moved.status, moved.reads], ['proven', 5], 'only the five new releases are read');
  assert.equal(cache.segment[0], newHead);
  assert.equal(cache.segment.length, 50);
  const oldHead = await ask(spy, cache, newHead, head);
  assert.deepEqual([oldHead.status, oldHead.child, oldHead.reads], ['proven', id(201), 0], 'the old head has a child');
  const back = await ask(spy, cache, newHead, depth(50));
  assert.deepEqual([back.status, back.reads], ['proven', 1]);
});

test('a new head that does not connect within the share: the old segment is detached, then joined free', async () => {
  const { spy, head, depth, memory } = await longChain();
  const cache = new ChainCache(CAPACITY);
  await ask(spy, cache, head, depth(3));
  await chain(memory, 40, { from: 201 });
  const newHead = id(240);
  const first = await ask(spy, cache, newHead, id(194));
  assert.deepEqual([first.status, first.reads], ['unverified', 32]);
  assert.deepEqual([cache.detached[0], cache.detached.length], [head, 4]);
  const second = await ask(spy, cache, newHead, id(194));
  assert.deepEqual([second.status, second.reads], ['proven', 11], 'eight new releases, the old run joined, three more');
  assert.equal(cache.detached.length, 0);
  assert.equal(cache.segment.length, 47);
  const inDetached = await ask(spy, cache, newHead, depth(1));
  assert.deepEqual([inDetached.status, inDetached.reads], ['proven', 0]);
});

test('absent only when the walk reached the first release; exhaustion is never absent', async () => {
  const memory = createMemoryStore();
  await chain(memory, 5);
  const spy = counting(memory);
  const stranger = id(999);
  const absent = await ask(spy, new ChainCache(CAPACITY), id(5), stranger);
  assert.equal(absent.status, 'absent');
  const tight = await ask(spy, new ChainCache(CAPACITY), id(5), stranger, { historyRecords: 2 });
  assert.deepEqual([tight.status, tight.stoppedBy], ['unverified', 'records']);
  const noRecords = await ask(spy, new ChainCache(CAPACITY), id(5), stranger, { records: 1 });
  assert.equal(noRecords.status, 'unverified');
  assert.equal((await ask(spy, new ChainCache(CAPACITY), id(5), 'not-an-id')).status, 'absent');
});

test('a missing record below the head is broken, and stays broken without new reads', async () => {
  const memory = createMemoryStore();
  await chain(memory, 10, { skip: [6] });
  const spy = counting(memory);
  const cache = new ChainCache(CAPACITY);
  const broken = await ask(spy, cache, id(10), id(2));
  assert.equal(broken.status, 'broken');
  assert.match(broken.problem, /missing/);
  const proven = await ask(spy, cache, id(10), id(8));
  assert.equal(proven.status, 'proven', 'what was proven above the break stays usable');
  const again = await ask(spy, cache, id(10), id(2));
  assert.deepEqual([again.status, again.reads], ['broken', 0]);
});

test('a new storage identity drops the cache; a restart is a cold cache', async () => {
  const caches = new ChainCaches(CAPACITY);
  const one = caches.cacheFor('s', 'target-a@2026-01-01');
  assert.equal(caches.cacheFor('s', 'target-a@2026-01-01'), one);
  assert.notEqual(caches.cacheFor('s', 'target-b@2026-02-01'), one);
  const { spy, head, depth } = await longChain();
  const cold = await ask(spy, new ChainCache(CAPACITY), head, depth(100));
  assert.equal(cold.status, 'unverified');
});
