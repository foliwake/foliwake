// The journal of a site whose storage moves (src/catalog/journal/carry.ts, docs/contracts/media-catalog.md §2.4), on
// memory stores: the mark and who it keeps out, the history proved in the new storage by a reader with a reader's
// limits, the epoch opened there, and what dead runs and dead founders sent, landing at any moment. A whole move with
// its fence: test/operations/storage-move-catalog-schedules.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { canonicalBytes } from '@foliwake/versioned-repository/canonical';

import {
  EPOCH_KEY,
  GENESIS_KEY,
  JournalCarry,
  MAX_GENERATION,
  USED_KEY,
  entryKey,
  requestTime,
} from '../../dist/catalog/index.js';
import { createMemoryStore } from '../../dist/store/index.js';
import {
  BY,
  catalogOf,
  createPicture,
  delegate,
  freshScope,
  recordAt,
  request,
  tipOf,
  writeCandidate,
} from './journal-helpers.js';

const MOVE = { id: 'sm_one', startedAt: '2026-01-05T09:00:00.000Z' };

/** A memory store with its keys noted. */
function listedStore() {
  const inner = createMemoryStore();
  const keys = new Set();
  const putCreateOnly = async (key, ...rest) => {
    const put = await inner.putCreateOnly(key, ...rest);
    if (put.status === 'created') keys.add(key);
    return put;
  };
  return { ...delegate(inner), putCreateOnly, keys };
}
const keysBelow = (store) => async (prefix) => [...store.keys].filter((key) => key.startsWith(prefix));

/** A journal with `count` pictures in a store of its own. */
async function journal(count = 3, scope = freshScope()) {
  const store = listedStore();
  const catalog = catalogOf(store, scope);
  for (let n = 1; n <= count; n += 1) await catalog.commit(request([createPicture(scope, `p/${n}`, n)]));
  return { scope, store };
}

const carryOf = (from, to, scope, more = {}) => new JournalCarry({ from, to, scope, move: MOVE, by: BY, ...more });

/** The catalog's part of a run up to its fence. */
async function carried(from, to, scope, more) {
  const carry = carryOf(from, to, scope, more);
  await carry.requireUnused(keysBelow(to));
  assert.equal(await carry.follow(), true);
  await carry.open();
  return carry;
}

const pathsOf = async (store, scope) =>
  Object.values((await catalogOf(store, scope).read()).state.items)
    .map(({ path }) => path)
    .sort();
const problemOf = (work) =>
  work.then(
    () => 'none',
    ({ problem }) => problem ?? 'other error',
  );
const landing = async (store, key, record) => store.putCreateOnly(key, canonicalBytes(record));

test('a move opens a new epoch after the whole history, and commits go on there', async () => {
  const { scope, store } = await journal();
  const asked = request([createPicture(scope, 'asked', 7)]);
  const first = await catalogOf(store, scope).commit(asked);
  const before = (await tipOf(store)).root;
  const to = listedStore();
  await carried(store, to, scope);
  const { root, entry } = await tipOf(to);
  assert.deepEqual(entry.changes, [
    { op: 'epoch.open', previous: before.epoch, last_seq: before.tip.seq, last_entry: before.tip.entry },
  ]);
  assert.deepEqual(
    [root.previous, root.opening.seq, root.tip, root.generation, entry.request.by],
    [before.epoch, before.tip.seq + 1, root.opening, before.generation + 1, BY],
  );
  assert.deepEqual((await tipOf(store)).root, before, 'the old storage is only read');
  assert.deepEqual(await recordAt(to, USED_KEY), {
    schema: 'catalog-used/1',
    scope,
    move: MOVE.id,
    at: MOVE.startedAt,
  });
  assert.deepEqual(await catalogOf(to, scope).commit(asked), first, 'the first record of a request answers it');
  const { result, seq } = await catalogOf(to, scope).commit(request([createPicture(scope, 'p/4', 4)]));
  assert.deepEqual([result, seq], ['applied', before.tip.seq + 2]);
});

test('the mark stands before the first record of the journal is sent', async () => {
  const { scope, store } = await journal();
  const sent = [];
  const to = listedStore();
  const putCreateOnly = async (key, ...rest) => {
    sent.push(key);
    if (key !== USED_KEY) assert.equal((await to.get(USED_KEY)).status, 'ok', `${key} is sent after the mark`);
    return to.putCreateOnly(key, ...rest);
  };
  await carryOf(store, { ...to, putCreateOnly }, scope).follow();
  assert.equal(sent[0], USED_KEY);
  assert.equal(await recordAt(to, EPOCH_KEY), null, 'no root before the locks');
});

/** What makes a storage one that was used. */
const USED = {
  'the mark of another move': (to, scope) => landing(to, USED_KEY, { schema: 'catalog-used/1', scope, move: 'sm_two' }),
  'a lone opening': (to) => landing(to, entryKey(`ep_${'0'.repeat(20)}`, 1), {}),
  'a genesis': (to) => landing(to, GENESIS_KEY, {}),
};
for (const [what, make] of Object.entries(USED)) {
  test(`a storage with ${what} takes no site, with or without a catalog`, async () => {
    const { scope, store } = await journal(1);
    for (const from of [store, listedStore()]) {
      const to = listedStore();
      await make(to, scope);
      assert.equal(await problemOf(carryOf(from, to, scope).requireUnused(keysBelow(to))), 'used');
    }
  });
}

test('two movers to one storage: the one whose mark comes second sends nothing', async () => {
  const [one, two] = [await journal(1), await journal(1)];
  const to = listedStore();
  const second = carryOf(two.store, to, two.scope, { move: { ...MOVE, id: 'sm_two' } });
  await second.requireUnused(keysBelow(to));
  await carried(one.store, to, one.scope);
  const keys = [...to.keys];
  assert.equal(await problemOf(second.follow()), 'used');
  assert.deepEqual([...to.keys], keys);
  assert.deepEqual(await pathsOf(to, one.scope), ['p/1']);
});

test('a lone opening of a dead founder lands after another site moved in and founded its catalog', async () => {
  const dead = await journal(1);
  const { epoch } = await recordAt(dead.store, GENESIS_KEY);
  const opening = entryKey(epoch, 1);
  const { body } = await dead.store.get(opening);
  for (const when of ['before the founding', 'after it', 'after a commit']) {
    const scope = freshScope();
    const storage = listedStore();
    await carryOf(listedStore(), storage, scope).requireUnused(keysBelow(storage));
    const land = () => storage.putCreateOnly(opening, body);
    if (when === 'before the founding') await land();
    await catalogOf(storage, scope).commit(request([createPicture(scope, 'one')]));
    if (when === 'after it') await land();
    await catalogOf(storage, scope).commit(request([createPicture(scope, 'two', 2)]));
    if (when === 'after a commit') await land();
    assert.ok(storage.keys.has(opening));
    assert.deepEqual(await pathsOf(storage, scope), ['one', 'two'], when);
    const next = listedStore();
    await carried(storage, next, scope);
    assert.ok(!next.keys.has(opening), 'a move carries only the chain');
    assert.deepEqual(await pathsOf(next, scope), ['one', 'two'], when);
  }
});

/** A store as a run that dies has it: its first write `isHeld` names leaves, and lands at `land`; no other call does. */
function dying(store, isHeld) {
  let write = null;
  const call =
    (name) =>
    async (key, ...rest) => {
      if (write === null && !(name.startsWith('put') && isHeld(key))) return store[name](key, ...rest);
      write ??= () => store[name](key, ...rest);
      throw new Error('the run died');
    };
  const view = { ...store, get: call('get'), putCreateOnly: call('putCreateOnly'), putIfMatch: call('putIfMatch') };
  return { view, land: () => write() };
}

// Side by side: each run that died waits a few seconds before it gives up.
describe('what a dead run sent', { concurrency: true }, () => {
  for (const what of ['root', 'opening']) {
    for (const hadRoot of [false, true]) {
      for (const when of ['before', 'after', 'long after']) {
        const over = hadRoot ? 'over an earlier root' : 'where there was none';
        test(`the ${what} of a dead run, sent ${over}, lands ${when} this run's own`, async () => {
          const { scope, store } = await journal();
          const last = (await tipOf(store)).root.tip.seq;
          const to = listedStore();
          if (hadRoot) await carried(store, to, scope);
          const isOpening = (key) => key.endsWith(`${String(last + 1).padStart(12, '0')}.json`);
          const { view, land } = dying(to, what === 'root' ? (key) => key === EPOCH_KEY : isOpening);
          const dead = carryOf(store, view, scope);
          await dead.requireUnused(keysBelow(to));
          await dead.follow();
          await assert.rejects(dead.open());
          if (when === 'before') await land();
          await carried(store, to, scope);
          const { root } = await tipOf(to);
          if (when === 'after') await land();
          const { seq } = await catalogOf(to, scope).commit(request([createPicture(scope, 'p/4', 4)]));
          if (when === 'long after') await land();
          const now = (await tipOf(to)).root;
          assert.deepEqual([now.epoch, now.tip.seq], [root.epoch, seq], 'the epoch of the run that went on');
          assert.deepEqual(await pathsOf(to, scope), ['p/1', 'p/2', 'p/3', 'p/4']);
        });
      }
    }
  }
});

test('a root a run finds is never trusted, whatever it says', async () => {
  const { scope, store } = await journal();
  const to = listedStore();
  await carried(store, to, scope);
  const { body, token } = await to.get(EPOCH_KEY);
  const root = JSON.parse(body.toString());
  const damaged = { ...root, tip: { ...root.tip, entry: `sha256:${'0'.repeat(64)}` } };
  await to.putIfMatch(EPOCH_KEY, canonicalBytes(damaged), token);
  await carried(store, to, scope);
  assert.deepEqual(await pathsOf(to, scope), ['p/1', 'p/2', 'p/3']);
});

/** Journals an ordinary reader refuses: the store with some of its reads changed. */
const without = (store, gone) => ({
  ...store,
  get: async (key, ...rest) => (gone(key) ? { status: 'missing' } : store.get(key, ...rest)),
});
const DAMAGED = {
  'its root is gone': ({ store }) => ({ from: without(store, (key) => key === EPOCH_KEY) }),
  'its genesis is gone': ({ store }) => ({ from: without(store, (key) => key === GENESIS_KEY) }),
  'an entry is gone': ({ store, root }) => ({ from: without(store, (key) => key === entryKey(root.epoch, 2)) }),
  'the new storage holds other bytes at an entry': async ({ store, to, root, scope }) => {
    await landing(to, USED_KEY, { schema: 'catalog-used/1', scope, move: MOVE.id, at: MOVE.startedAt });
    await landing(to, entryKey(root.epoch, 3), { other: true });
    return { from: store };
  },
};
for (const [what, make] of Object.entries(DAMAGED)) {
  test(`a journal is not moved when ${what}`, async () => {
    const { scope, store } = await journal();
    const to = listedStore();
    const { from } = await make({ store, to, scope, root: (await tipOf(store)).root });
    const carry = carryOf(from, to, scope);
    await carry.requireUnused(keysBelow(to));
    assert.equal(await problemOf(carry.follow()), 'damaged');
    await carry.open();
    assert.equal(await recordAt(to, EPOCH_KEY), null, 'nothing was opened');
  });
}

test('a journal at its last generation is refused before anything is sent', async () => {
  const { scope, store } = await journal(1);
  const { body, token } = await store.get(EPOCH_KEY);
  await store.putIfMatch(EPOCH_KEY, canonicalBytes({ ...JSON.parse(body), generation: MAX_GENERATION }), token);
  const to = listedStore();
  assert.equal(await problemOf(carryOf(store, to, scope).follow()), 'full');
  assert.equal(to.keys.size, 0);
});

test('a new storage that does not give the journal in the time of a reader is refused, and may be tried again', async () => {
  const { scope, store } = await journal();
  const to = listedStore();
  let time = 0;
  const clock = { now: () => time };
  const slow = async (key, ...rest) => {
    if (key.includes('/journal/')) time += 40;
    return to.get(key, ...rest);
  };
  const carry = carryOf(store, { ...to, get: slow }, scope, { clock, readMs: 100 });
  assert.equal(await problemOf(carry.follow()), 'unavailable');
  await carried(store, to, scope);
  assert.deepEqual(await pathsOf(to, scope), ['p/1', 'p/2', 'p/3']);
});

test('followed again, only what is new is read and sent', async () => {
  const { scope, store } = await journal(20);
  const to = listedStore();
  let calls = 0;
  const counted =
    (name, inner) =>
    (key, ...rest) => {
      if (key.includes('/journal/')) calls += 1;
      return inner[name](key, ...rest);
    };
  const from = { ...store, get: counted('get', store) };
  const there = { ...to, get: counted('get', to), putCreateOnly: counted('putCreateOnly', to) };
  const carry = carryOf(from, there, scope);
  await carry.follow();
  assert.equal(calls, 3 * 21, 'each entry read, sent and read back');
  calls = 0;
  await carry.follow();
  assert.equal(calls, 0);
  await carry.open();
  assert.equal(await carry.isCurrent(), true);
  await catalogOf(store, scope).commit(request([createPicture(scope, 'new', 5)]));
  assert.equal(await carry.isCurrent(), false);
  calls = 0;
  await carry.follow();
  assert.equal(calls, 3);
  await carry.open();
  assert.equal(await carry.isCurrent(), true);
  assert.equal((await pathsOf(to, scope)).length, 21);
});

test('a stop ends it between two records; another run goes on', async () => {
  const { scope, store } = await journal(40);
  const to = listedStore();
  assert.equal(await carryOf(store, to, scope).follow({ shouldStop: () => to.keys.size > 10 }), false);
  await carried(store, to, scope);
  assert.equal((await pathsOf(to, scope)).length, 40);
});

test('a founding that stopped before its root is not carried, and the site founds its catalog anew', async () => {
  const { scope, store } = await journal(1);
  const from = without(store, (key) => key === EPOCH_KEY || key.endsWith('000000000002.json'));
  const to = listedStore();
  const carry = await carried(from, to, scope);
  assert.equal(await carry.isCurrent(), true);
  assert.equal(to.keys.size, 0);
  await catalogOf(to, scope).commit(request([createPicture(scope, 'first')]));
  assert.deepEqual(await pathsOf(to, scope), ['first']);
});

test('an opening is made at journal time when that is ahead of the clock', async () => {
  const { scope, store } = await journal(1);
  const ahead = requestTime(new Date(Date.now() + 4 * 60_000));
  await catalogOf(store, scope).commit(request([createPicture(scope, 'ahead', 2)], { at: ahead }));
  const to = listedStore();
  await carried(store, to, scope, { now: () => new Date(Date.now() - 48 * 3600_000) });
  assert.equal((await tipOf(to)).entry.request.at, ahead);
});

test('a candidate that waits at the switch is not carried; its request, sent again, is applied once', async () => {
  const { scope, store } = await journal(1);
  const asked = request([createPicture(scope, 'waited', 2)]);
  await writeCandidate(store, scope, asked.changes, { id: asked.id, by: asked.by });
  const to = listedStore();
  await carried(store, to, scope);
  const catalog = catalogOf(to, scope);
  assert.equal((await catalog.status(asked.id, null)).status, 'unknown');
  for (const again of [1, 2]) assert.equal((await catalog.commit(asked)).result, 'applied', `sent ${again}`);
  assert.deepEqual(await pathsOf(to, scope), ['p/1', 'waited']);
});
