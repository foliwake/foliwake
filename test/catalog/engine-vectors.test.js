// The engine's catalog journal (src/catalog) held to the golden vectors of docs/contracts/media-catalog.md §10:
// it replays the journal to the listed state, finds the listed chain in the store of two epochs, and agrees with
// the reference replay on every prefix. Its writer makes entries the reference readers accept.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';
import { isMutableKey } from '@foliwake/versioned-repository/foliwake-records';

import { EPOCH_KEY, entryKey, headKey, openCatalog } from '../../dist/catalog/index.js';
import { readJournal } from '../../dist/catalog/journal/chain.js';
import { replay } from '../../dist/catalog/journal/replay.js';
import { CATALOG_KINDS } from '../../dist/catalog/rules/kinds.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { ENTRIES, JOURNAL, SCOPE, STATE, T, vector } from './helpers.js';
import { storeOfMap } from './implementations.js';
import { KINDS } from './reference-entry.js';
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

test('the engine finds the chain of the store with two epochs and replays it to the listed state', T, async () => {
  const store = await storeOfMap(storeOf([...JOURNAL.entries, ...EPOCHS.objects]));
  const chain = await readJournal(store, SCOPE);
  assert.deepEqual(
    chain.entries.map(({ entry }) => entryKey(entry.epoch, entry.seq)),
    EPOCHS.chain,
  );
  const digests = new Map([...JOURNAL.entries, ...EPOCHS.objects].map(({ key, digest }) => [key, digest]));
  for (const { entry, digest } of chain.entries) assert.equal(digest, digests.get(entryKey(entry.epoch, entry.seq)));
  const state = replay(
    SCOPE,
    chain.entries.map(({ entry }) => entry),
  );
  assert.equal(digestRecord(state), EPOCHS.state.digest);
  const read = await openCatalog({ store, scope: SCOPE }).read();
  assert.equal(read.failure, null);
  assert.equal(digestRecord(read.state), EPOCHS.state.digest);
});

test('the engine keys are the keys of the vectors; the epoch record and heads are mutable keys', T, () => {
  for (const { key, record } of JOURNAL.entries) {
    assert.equal(entryKey(record.epoch, record.seq), key);
    assert.equal(isMutableKey(key), false, key);
  }
  const keys = EPOCHS.objects.map(({ key }) => key);
  assert.ok(keys.includes(EPOCH_KEY));
  assert.ok(keys.includes(headKey('ep_5n8d2f6h9k3m7q1t4v0x')));
  assert.equal(isMutableKey(EPOCH_KEY), true);
  assert.equal(isMutableKey(headKey('ep_5n8d2f6h9k3m7q1t4v0x')), true);
  assert.equal(isMutableKey('catalog/v1/journal/ep_5n8d2f6h9k3m7q1t4v0x/head.json.bak'), false);
  assert.equal(isMutableKey('catalog/v1/quarantine/000000000010-ab.json'), false);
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

test('the engine kinds are the kinds of the contract', T, () => {
  assert.deepEqual(
    Object.fromEntries([...CATALOG_KINDS].map(([id, kind]) => [id, { exts: [...kind.exts], class: kind.class }])),
    KINDS,
  );
});

/** The golden requests after the opening, as a caller sends them: id, principal and changes. */
const requests = () => ENTRIES.slice(1).map(({ request, changes }) => ({ id: request.id, by: request.by, changes }));

test(
  'the golden requests committed by the engine: applied ones give the golden items, void ones are refused',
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
    for (const key of await keysOf(store)) map.set(key, JSON.parse((await store.get(key)).body.toString('utf8')));
    const chain = reference.readJournal(map, SCOPE);
    assert.deepEqual(referenceReplay(SCOPE, chain), read.state, 'the reference readers accept what the engine wrote');
    for (const entry of chain)
      assert.ok((await store.get(entryKey(entry.epoch, entry.seq))).body.equals(canonicalBytes(entry)));
  },
);

/** Every key of a memory store, found through the catalog's own key scheme. */
async function keysOf(store) {
  const epoch = JSON.parse((await store.get(EPOCH_KEY)).body.toString('utf8'));
  const keys = [EPOCH_KEY, headKey(epoch.epoch)];
  for (let seq = 1; (await store.get(entryKey(epoch.epoch, seq))).status === 'ok'; seq += 1) {
    keys.push(entryKey(epoch.epoch, seq));
  }
  return keys;
}
