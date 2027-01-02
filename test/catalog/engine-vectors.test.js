// The engine's catalog journal (src/catalog) held to the golden vectors of docs/contracts/media-catalog.md §10: it
// replays the journal to the listed state, reads the store of two epochs to the listed state from the tip of its root,
// and agrees with the reference replay on every prefix. Its writer makes entries, genesis and roots that the reference
// readers accept.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';
import { isMutableKey } from '@foliwake/versioned-repository/foliwake-records';

import { EPOCH_KEY, GENESIS_KEY, entryKey } from '../../dist/catalog/index.js';
import { openCatalog } from '../../dist/catalog/journal/catalog.js';
import { replay } from '../../dist/catalog/journal/replay.js';
import * as engineKinds from '../../dist/catalog/rules/kinds.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { ENTRIES, JOURNAL, SCOPE, STATE, T, vector } from './helpers.js';
import { storeOfMap } from './implementations.js';
import { KINDS, KINDS_2, KINDS_3, KINDS_4 } from './reference-entry.js';
import { replay as referenceReplay } from './reference-replay.js';
import * as reference from './reference-store.js';

const EPOCHS = vector('epochs.json');
const storeOf = (vectors) => new Map(vectors.map(({ key, record }) => [key, record]));

test('the engine replays the golden journal to the checked-in state', T, () => {
  const state = replay(SCOPE, ENTRIES);
  assert.deepEqual(state, STATE.record);
  assert.equal(digestRecord(state), STATE.digest);
});

test('the engine and the reference replay agree on every prefix of the journal', T, () => {
  for (let length = 1; length <= ENTRIES.length; length += 1) {
    const prefix = ENTRIES.slice(0, length);
    assert.equal(digestRecord(replay(SCOPE, prefix)), digestRecord(referenceReplay(SCOPE, prefix)), `${length}`);
  }
});

test(
  'the engine reads the store of two epochs from its root to the listed state, the candidate unread',
  T,
  async () => {
    const store = await storeOfMap(storeOf([...JOURNAL.entries, ...EPOCHS.objects]));
    const read = await openCatalog({ store, scope: SCOPE }).read();
    assert.equal(digestRecord(read.state), EPOCHS.state.digest);
    const root = EPOCHS.objects.find(({ key }) => key === EPOCH_KEY).record;
    assert.deepEqual(read.root, { epoch: root.epoch, tip: root.tip, generation: root.generation });
    const reads = store.log.filter(([op]) => op === 'get').map(([, key]) => key);
    for (const key of EPOCHS.off_chain) assert.ok(!reads.includes(key), `${key} is off the chain and never read`);
  },
);

test('the engine keys are the keys of the vectors; only the root is a mutable key', T, () => {
  for (const { key, record } of JOURNAL.entries) {
    assert.equal(entryKey(record.epoch, record.seq), key);
    assert.equal(isMutableKey(key), false, key);
  }
  const keys = EPOCHS.objects.map(({ key }) => key);
  assert.ok(keys.includes(EPOCH_KEY) && keys.includes(GENESIS_KEY));
  assert.equal(isMutableKey(EPOCH_KEY), true);
  assert.equal(isMutableKey(GENESIS_KEY), false);
});

test('an entry nested thousands of levels deep is an integrity failure of the engine replay', T, () => {
  let deep = 'x';
  for (let level = 0; level < 5000; level += 1) deep = [deep];
  const last = ENTRIES.at(-1);
  const entry = { ...last, seq: last.seq + 1, prev: digestRecord(last), note: deep };
  assert.throws(
    () => replay(SCOPE, [...ENTRIES, entry]),
    (error) => error.name === 'CatalogIntegrityError',
  );
});

test('the engine kinds are the kinds of the contract, for each schema of entries', T, () => {
  const tableOf = (kinds) =>
    Object.fromEntries([...kinds].map(([id, kind]) => [id, { exts: [...kind.exts], class: kind.class }]));
  assert.deepEqual(tableOf(engineKinds.KINDS_1), KINDS);
  assert.deepEqual(tableOf(engineKinds.KINDS_2), KINDS_2);
  assert.deepEqual(tableOf(engineKinds.KINDS_3), KINDS_3);
  assert.deepEqual(tableOf(engineKinds.KINDS_4), KINDS_4);
  assert.equal(engineKinds.CATALOG_KINDS, engineKinds.KINDS_4, 'items have the kinds of the latest');
});

/** The golden requests after the opening, as a caller sends them: id, principal and changes. */
const requests = () => ENTRIES.slice(1).map(({ request, changes }) => ({ id: request.id, by: request.by, changes }));

test(
  'the golden requests committed by the engine: applied ones give the golden items; the readers agree',
  T,
  async () => {
    const store = createMemoryStore();
    const clock = { now: new Date(ENTRIES[1].request.at) };
    const catalog = openCatalog({ store, scope: SCOPE, now: () => clock.now });
    const refused = [];
    for (const [index, request] of requests().entries()) {
      clock.now = new Date(ENTRIES[index + 1].request.at);
      await catalog.commit(request).catch((error) => refused.push([index + 2, error.code]));
    }
    assert.deepEqual(refused, [
      [6, 'CATALOG_ITEM_CHANGED'],
      [8, 'CATALOG_REQUEST_REUSED'],
      [9, 'CATALOG_UNKNOWN_ITEM'],
    ]);
    const read = await catalog.read();
    assert.deepEqual(read.state.items, STATE.record.items);
    const map = new Map();
    for (const key of store.keys().filter((key) => key.startsWith('catalog/'))) {
      map.set(key, JSON.parse((await store.get(key)).body.toString('utf8')));
    }
    const { root, entries } = reference.readStore(map, SCOPE);
    assert.equal(root.generation, entries.length, 'the founding root, then one write per commit');
    assert.deepEqual(referenceReplay(SCOPE, entries), read.state, 'the reference readers accept what the engine wrote');
    for (const entry of entries) {
      assert.ok((await store.get(entryKey(entry.epoch, entry.seq))).body.equals(canonicalBytes(entry)));
    }
  },
);
