// The journal of a site whose storage moves (src/catalog/journal/reopen.ts, docs/contracts/media-catalog.md §2.4), on
// memory stores: the history proved in the new storage, the epoch opened there, what a run that died left, writes of
// dead processes that land in either storage at any moment, a move back, and the entries kept in quarantine. The copy
// itself is the storage move's (test/core/storage-move-catalog.test.js runs the whole of it).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canonicalBytes } from '@foliwake/versioned-repository/canonical';

import { EPOCH_KEY, GENESIS_KEY, JournalReopening, entryKey, requestTime } from '../../dist/catalog/index.js';
import { isLeftoverOf } from '../../dist/catalog/journal/presence.js';
import { quarantineKey } from '../../dist/catalog/journal/keys.js';
import { createMemoryStore } from '../../dist/store/index.js';
import {
  catalogOf,
  createPicture,
  delegate,
  freshScope,
  recordAt,
  request,
  tipOf,
  writeCandidate,
} from './journal-helpers.js';

const BY = 'acct_0123456789abcdef';

/** A memory store with its keys noted, so that a copy can list them. */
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

/** What a move copies: every key but the root, create-only. */
async function copyKeys(from, to) {
  for (const key of from.keys) {
    if (key === EPOCH_KEY) continue;
    await to.putCreateOnly(key, (await from.get(key)).body, 'application/json');
  }
}

/** A journal with `count` pictures in a store of its own. */
async function journal(count = 3) {
  const scope = freshScope();
  const store = listedStore();
  const catalog = catalogOf(store, scope);
  for (let n = 1; n <= count; n += 1) await catalog.commit(request([createPicture(scope, `p/${n}`, n)]));
  return { scope, store };
}

const reopening = (from, to, scope, more = {}) => new JournalReopening({ from, to, scope, by: BY, ...more });

/** The catalog's part of a move, whole. */
async function moved(from, to, scope) {
  const step = reopening(from, to, scope);
  await step.requireSameFounding();
  await step.pin();
  await copyKeys(from, to);
  await step.check();
  await step.requireUnmoved();
  await step.activate();
  return step;
}

const pathsOf = async (store, scope) => {
  const { state } = await catalogOf(store, scope).read();
  return Object.values(state.items)
    .map(({ path }) => path)
    .sort();
};
const problemOf = (work) =>
  work.then(
    () => 'none',
    ({ problem }) => problem ?? 'other error',
  );
const listerOf = (store) => async (prefix) => [...store.keys].filter((key) => key.startsWith(prefix)).sort();

test('a move opens a new epoch after the whole history, and commits go on there', async () => {
  const { scope, store } = await journal();
  const before = (await tipOf(store)).root;
  const to = listedStore();
  await moved(store, to, scope);
  const { root, entry } = await tipOf(to);
  assert.deepEqual(entry.changes, [
    { op: 'epoch.open', previous: before.epoch, last_seq: before.tip.seq, last_entry: before.tip.entry },
  ]);
  assert.deepEqual(
    [root.previous, root.opening.seq, root.tip, root.generation, entry.request.by],
    [before.epoch, before.tip.seq + 1, root.opening, before.generation + 1, BY],
  );
  assert.notEqual(root.epoch, before.epoch);
  assert.deepEqual((await tipOf(store)).root, before, 'the old storage is only read');
  const { result, seq } = await catalogOf(to, scope).commit(request([createPicture(scope, 'p/4', 4)]));
  assert.deepEqual([result, seq], ['applied', before.tip.seq + 2]);
  assert.deepEqual(await pathsOf(to, scope), ['p/1', 'p/2', 'p/3', 'p/4']);
});

test('a request applied before the move is answered by its first record after it', async () => {
  const { scope, store } = await journal(1);
  const asked = request([createPicture(scope, 'asked')]);
  const first = await catalogOf(store, scope).commit(asked);
  const to = listedStore();
  await moved(store, to, scope);
  assert.deepEqual(await catalogOf(to, scope).commit(asked), first);
});

test('a run that goes on after a dead one: an opening without its root is left, an activation is found', async () => {
  const { scope, store } = await journal();
  const to = listedStore();
  const dead = reopening(store, to, scope);
  await dead.pin();
  await copyKeys(store, to);
  await dead.check();
  const died = dead.activate(() => {
    throw new Error('died after the opening');
  });
  await assert.rejects(died, /died after the opening/);
  assert.equal(await recordAt(to, EPOCH_KEY), null, 'an opening alone activates nothing');
  await moved(store, to, scope);
  const { root } = await tipOf(to);
  await moved(store, to, scope);
  assert.deepEqual((await tipOf(to)).root, root, 'activated once');
  assert.deepEqual(await pathsOf(to, scope), ['p/1', 'p/2', 'p/3']);
});

test('a move back goes on with everything saved meanwhile, in a third epoch', async () => {
  const { scope, store } = await journal(2);
  const to = listedStore();
  await moved(store, to, scope);
  await catalogOf(to, scope).commit(request([createPicture(scope, 'there', 5)]));
  await moved(to, store, scope);
  const { root } = await tipOf(store);
  assert.equal(root.previous, (await tipOf(to)).root.epoch);
  await catalogOf(store, scope).commit(request([createPicture(scope, 'back', 6)]));
  assert.deepEqual(await pathsOf(store, scope), ['back', 'p/1', 'p/2', 'there']);
});

/** Writes a process sent before it died: made in one storage's life, landing there later. */
const HELD = {
  'an entry at the next sequence': async (store, scope) => {
    const { root } = await tipOf(store);
    const spare = listedStore();
    await copyKeys(store, spare);
    await spare.putCreateOnly(EPOCH_KEY, (await store.get(EPOCH_KEY)).body);
    await writeCandidate(spare, scope, [createPicture(scope, 'late', 9)]);
    const key = entryKey(root.epoch, root.tip.seq + 1);
    const { body } = await spare.get(key);
    return () => store.putCreateOnly(key, body);
  },
  'a root over the one it read': async (store) => {
    const { body, token } = await store.get(EPOCH_KEY);
    const next = { ...JSON.parse(body.toString()), generation: 99 };
    return () => store.putIfMatch(EPOCH_KEY, canonicalBytes(next), token);
  },
  'a founding root': async (store, scope) => {
    const genesis = await recordAt(store, GENESIS_KEY);
    const ref = { seq: 1, entry: genesis.opening };
    const fixed = { schema: 'catalog-epoch/2', scope, epoch: genesis.epoch, previous: null };
    const root = { ...fixed, opening: ref, generation: 1, state: 'active', tip: ref, admin: null };
    return () => store.putCreateOnly(EPOCH_KEY, canonicalBytes(root));
  },
  genesis: async (store, scope) => {
    const other = {
      schema: 'catalog-genesis/1',
      scope,
      epoch: `ep_${'0'.repeat(20)}`,
      opening: `sha256:${'0'.repeat(64)}`,
    };
    return () => store.putCreateOnly(GENESIS_KEY, canonicalBytes(other));
  },
};

for (const [what, hold] of Object.entries(HELD)) {
  test(`${what} held back since an earlier life of the storage changes nothing after a move back`, async () => {
    const { scope, store } = await journal();
    const land = await hold(store, scope);
    const to = listedStore();
    await moved(store, to, scope);
    await catalogOf(to, scope).commit(request([createPicture(scope, 'there', 5)]));
    await moved(to, store, scope);
    const { root } = await tipOf(store);
    await land();
    assert.deepEqual((await tipOf(store)).root, root);
    const { result } = await catalogOf(store, scope).commit(request([createPicture(scope, 'after', 6)]));
    assert.equal(result, 'applied');
    assert.deepEqual(await pathsOf(store, scope), ['after', 'p/1', 'p/2', 'p/3', 'there']);
  });
}

test('an entry held back that lands before the move back is off the chain, and does not stop the move', async () => {
  const { scope, store } = await journal();
  const land = await HELD['an entry at the next sequence'](store, scope);
  const to = listedStore();
  await moved(store, to, scope);
  await catalogOf(to, scope).commit(request([createPicture(scope, 'there', 5)]));
  assert.equal((await land()).status, 'created');
  await moved(to, store, scope);
  assert.deepEqual(await pathsOf(store, scope), ['p/1', 'p/2', 'p/3', 'there']);
});

test('a root that lands between the check and the activation is written over', async () => {
  const { scope, store } = await journal();
  const to = listedStore();
  await moved(store, to, scope);
  const land = await HELD['a root over the one it read'](store, scope);
  await catalogOf(to, scope).commit(request([createPicture(scope, 'there', 5)]));
  const step = reopening(to, store, scope);
  await step.pin();
  await copyKeys(to, store);
  await step.check();
  assert.equal((await land()).status, 'ok');
  await step.activate();
  assert.deepEqual(await pathsOf(store, scope), ['p/1', 'p/2', 'p/3', 'there']);
});

/** New storages that do not hold this history: what each is made of after the copy, or instead of it. */
const DIVERGED = {
  'another genesis': async ({ to }) => {
    const other = await journal(1);
    await to.putCreateOnly(GENESIS_KEY, (await other.store.get(GENESIS_KEY)).body);
  },
  'a missing entry': async ({ store, to, copy }) => {
    const { root } = await tipOf(store);
    store.keys.delete(entryKey(root.epoch, 2));
    await copy();
  },
  'other bytes at an entry': async ({ store, to, scope, copy }) => {
    const { root } = await tipOf(store);
    const key = entryKey(root.epoch, 3);
    const entry = await recordAt(store, key);
    await to.putCreateOnly(key, canonicalBytes({ ...entry, request: { ...entry.request, by: 'somebody' } }));
    await copy();
  },
  'a root with an entry this journal does not have': async ({ store, to, scope, copy }) => {
    await copy();
    await to.putCreateOnly(EPOCH_KEY, (await store.get(EPOCH_KEY)).body);
    await catalogOf(to, scope).commit(request([createPicture(scope, 'only/there', 7)]));
  },
  'a root that is no root': async ({ to, copy }) => {
    await copy();
    await to.putCreateOnly(EPOCH_KEY, Buffer.from('{}'));
  },
  'a root of a newer engine': async ({ store, to, copy }) => {
    await copy();
    const root = await recordAt(store, EPOCH_KEY);
    await to.putCreateOnly(EPOCH_KEY, canonicalBytes({ ...root, schema: 'catalog-epoch/3' }));
  },
};
for (const [what, make] of Object.entries(DIVERGED)) {
  test(`a new storage with ${what} is refused, and nothing is opened there`, async () => {
    const { scope, store } = await journal();
    const to = listedStore();
    const step = reopening(store, to, scope);
    await step.pin();
    await make({ store, to, scope, copy: () => copyKeys(store, to) });
    const root = await to.get(EPOCH_KEY);
    assert.equal(await problemOf(step.check()), 'diverged');
    assert.deepEqual(await to.get(EPOCH_KEY), root);
  });
}

test('a new storage with a journal is refused for a site without one', async () => {
  const { scope, store } = await journal();
  const step = reopening(listedStore(), store, scope);
  await step.pin();
  assert.equal(await problemOf(step.check()), 'diverged');
});

test('the epoch of a move that was cancelled after its activation does not stop the next move', async () => {
  const { scope, store } = await journal();
  const to = listedStore();
  await moved(store, to, scope);
  const unused = (await tipOf(to)).root.epoch;
  await catalogOf(store, scope).commit(request([createPicture(scope, 'stayed', 5)]));
  await moved(store, to, scope);
  const { root } = await tipOf(to);
  assert.notEqual(root.epoch, unused);
  assert.deepEqual(await pathsOf(to, scope), ['p/1', 'p/2', 'p/3', 'stayed']);
});

test('a change saved after the root was read stops the switch', async () => {
  const { scope, store } = await journal();
  const to = listedStore();
  const step = reopening(store, to, scope);
  await step.pin();
  await copyKeys(store, to);
  await catalogOf(store, scope).commit(request([createPicture(scope, 'meanwhile', 5)]));
  await step.check();
  assert.equal(await problemOf(step.requireUnmoved()), 'changed');
});

test('a check made again reads only what is new', async () => {
  const { scope, store } = await journal(20);
  const to = listedStore();
  let reads = 0;
  const get = (key, ...rest) => {
    if (key.includes('/journal/')) reads += 1;
    return to.get(key, ...rest);
  };
  const step = reopening(store, { ...to, get }, scope);
  await step.pin();
  await copyKeys(store, to);
  await step.check();
  assert.equal(reads, 21);
  await catalogOf(store, scope).commit(request([createPicture(scope, 'new', 5)]));
  await step.pin();
  await copyKeys(store, to);
  reads = 0;
  await step.check();
  assert.equal(reads, 1);
});

test('a bootstrap that stopped is carried over unfinished, and the next commit finishes it', async () => {
  const { scope, store } = await journal(1);
  const from = listedStore();
  const genesis = await recordAt(store, GENESIS_KEY);
  for (const key of [entryKey(genesis.epoch, 1), GENESIS_KEY])
    await from.putCreateOnly(key, (await store.get(key)).body);
  const to = listedStore();
  await moved(from, to, scope);
  assert.equal(await recordAt(to, EPOCH_KEY), null);
  await catalogOf(to, scope).commit(request([createPicture(scope, 'first')]));
  const root = await recordAt(to, EPOCH_KEY);
  assert.deepEqual([root.epoch, root.tip.seq], [genesis.epoch, 2]);
});

test('an opening is made at journal time when that is ahead of the clock', async () => {
  const { scope, store } = await journal(1);
  const ahead = requestTime(new Date(Date.now() + 4 * 60_000));
  await catalogOf(store, scope).commit(request([createPicture(scope, 'ahead', 2)], { at: ahead }));
  const to = listedStore();
  const now = () => new Date(Date.now() - 48 * 3600_000);
  const step = reopening(store, to, scope, { now });
  await step.pin();
  await copyKeys(store, to);
  await step.check();
  await step.activate();
  assert.equal((await tipOf(to)).entry.request.at, ahead);
  assert.deepEqual(await pathsOf(to, scope), ['ahead', 'p/1']);
});

test('an entry that lands in the old storage after the switch is kept in quarantine, once', async () => {
  const { scope, store } = await journal();
  const land = await HELD['an entry at the next sequence'](store, scope);
  const to = listedStore();
  const step = await moved(store, to, scope);
  assert.deepEqual(await step.quarantineLate(listerOf(store)), []);
  await land();
  // Meanwhile the new storage commits the very sequence the late entry has.
  const kept = await catalogOf(to, scope).commit(request([createPicture(scope, 'winner', 5)]));
  const late = entryKey((await tipOf(store)).root.epoch, 5);
  assert.equal(kept.seq, 6);
  for (const again of [1, 2]) assert.deepEqual(await step.quarantineLate(listerOf(store)), [late], `pass ${again}`);
  const { digestBytes } = await import('../../dist/shared/canonical.js');
  const { body } = await store.get(late);
  const found = await to.get(quarantineKey(late, digestBytes(body)));
  assert.ok(found.status === 'ok' && found.body.equals(body));
  assert.match(quarantineKey(late, digestBytes(body)), /^catalog\/v1\/quarantine\/000000000005-[0-9a-f]{64}\.json$/);
  assert.deepEqual(await pathsOf(to, scope), ['p/1', 'p/2', 'p/3', 'winner']);
});

test('a candidate that waited at the switch is kept too; its request, sent again, is applied once', async () => {
  const { scope, store } = await journal(1);
  const asked = request([createPicture(scope, 'waited', 2)]);
  const { root } = await tipOf(store);
  await writeCandidate(store, scope, asked.changes, { id: asked.id, by: asked.by });
  store.keys.add(entryKey(root.epoch, root.tip.seq + 1));
  const to = listedStore();
  const step = await moved(store, to, scope);
  assert.equal((await step.quarantineLate(listerOf(store))).length, 1);
  const catalog = catalogOf(to, scope);
  assert.equal((await catalog.status(asked.id, null)).status, 'unknown');
  assert.equal((await catalog.commit(asked)).result, 'applied');
  assert.deepEqual(await pathsOf(to, scope), ['p/1', 'waited']);
});

test('what a founding that died left in a storage is no hindrance to its own site, and one to another', async () => {
  const { scope, store } = await journal(1);
  const { epoch } = await recordAt(store, GENESIS_KEY);
  const left = listedStore();
  await left.putCreateOnly(entryKey(epoch, 1), (await store.get(entryKey(epoch, 1))).body);
  const list = async function* () {
    yield [...left.keys].map((key) => ({ key, size: 1 }));
  };
  const place = { store: left, admin: { list } };
  assert.equal(await isLeftoverOf(place, listedStore(), scope), true);
  assert.equal(await isLeftoverOf(place, listedStore(), freshScope()), false);
  await left.putCreateOnly(GENESIS_KEY, (await store.get(GENESIS_KEY)).body);
  assert.equal(await isLeftoverOf(place, store, scope), true);
  assert.equal(await isLeftoverOf(place, listedStore(), scope), false, 'the site has no such journal');
});

test('a storage that does not answer is no other history', async () => {
  const { scope, store } = await journal(1);
  const to = { ...listedStore(), get: async () => Promise.reject(new Error('test: no answer')) };
  const step = reopening(store, to, scope);
  await step.pin();
  assert.equal(await problemOf(step.check()), 'unavailable');
});
