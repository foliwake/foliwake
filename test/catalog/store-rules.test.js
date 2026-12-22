// Reading a catalog from a store (docs/contracts/media-catalog.md §2.2, §5): epochs, the head hint, and snapshots.
// A snapshot is a shortcut that a reader uses only after every check; each case below breaks one check and the
// snapshot is refused. A journal is read only along its authoritative epochs.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import { ENTRIES, JOURNAL, SCOPE, STATE, T, vector } from './helpers.js';
import { IntegrityError } from './reference-replay.js';
import {
  EPOCH_KEY,
  SnapshotRejected,
  entryKey,
  headKey,
  readJournal,
  shardKey,
  snapshotKey,
  snapshotOf,
  verifySnapshot,
} from './reference-store.js';

const SNAPSHOT = vector('snapshot.json');
const EPOCHS = vector('epochs.json');
const LAST = ENTRIES.at(-1);

const storeOf = (vectors) => new Map(vectors.map(({ key, record }) => [key, record]));
const twoEpochs = () => storeOf([...JOURNAL.entries, ...EPOCHS.objects]);
const unreadable = (store, problem) =>
  assert.throws(
    () => readJournal(store, SCOPE),
    (error) => error instanceof IntegrityError && problem.test(error.message),
  );

/** The verifier's input for a snapshot of manifest `manifest` and shards `shards`, anchored to the last entry. */
function snapshotInput({ manifest, shards }, overrides = {}) {
  const store = new Map(shards.map((shard) => [shardKey(digestRecord(shard)), shard]));
  return { key: snapshotKey(manifest.seq), manifest, store, entry: LAST, scope: SCOPE, ...overrides };
}

const golden = () => ({
  manifest: structuredClone(SNAPSHOT.manifest.record),
  shards: SNAPSHOT.shards.map((shard) => structuredClone(shard.record)),
});

const refused = (input, problem) =>
  assert.throws(
    () => verifySnapshot(input),
    (error) => error instanceof SnapshotRejected && problem.test(error.message),
  );

/** Three shards: the items, half of the request records, the other half with jobs and journal time. */
function threeShards(state) {
  const ids = Object.keys(state.requests);
  const half = Math.ceil(ids.length / 2);
  const pick = (keys) => Object.fromEntries(keys.map((id) => [id, state.requests[id]]));
  return [
    { items: state.items },
    { items: {}, meta: { requests: pick(ids.slice(0, half)) } },
    { items: {}, meta: { requests: pick(ids.slice(half)), jobs: state.jobs, journal_time: state.journal_time } },
  ];
}

test('a snapshot cut into other shards stands for the same state, with the same state digest', T, () => {
  const snapshot = snapshotOf(STATE.record, LAST, threeShards);
  assert.equal(snapshot.manifest.state, STATE.digest);
  assert.deepEqual(verifySnapshot(snapshotInput(snapshot)), STATE.record);
});

test('a snapshot anchored to another entry, or to no entry of the journal, is refused', T, () => {
  refused(snapshotInput(golden(), { entry: ENTRIES.at(-2) }), /anchored to another entry/);
  refused(snapshotInput(golden(), { entry: undefined }), /not in the journal/);
  const changed = { ...LAST, request: { ...LAST.request, by: 'acct_fedcba9876543210' } };
  refused(snapshotInput(golden(), { entry: changed }), /anchor is not the digest/);
});

test('a snapshot whose state digest, key or scope is not its own is refused', T, () => {
  const snapshot = golden();
  snapshot.manifest.state = digestRecord({ another: 'state' });
  refused(snapshotInput(snapshot), /not the one the manifest names/);
  refused(snapshotInput(golden(), { key: snapshotKey(LAST.seq - 1) }), /not the key of sequence/);
  refused(snapshotInput(golden(), { scope: { ...SCOPE, site: 'other' } }), /another scope/);
});

test('a missing, changed or misplaced shard is refused', T, () => {
  const missing = snapshotInput(golden());
  missing.store.clear();
  refused(missing, /is missing/);
  const changed = snapshotInput(golden());
  const [[key, shard]] = changed.store;
  changed.store.set(key, { ...shard, items: {} });
  refused(changed, /not the shard the manifest lists/);
  const renamed = golden();
  renamed.manifest.shards[0].key = shardKey(digestRecord({ another: 'shard' }));
  refused(snapshotInput(renamed), /not the key of its digest/);
});

test('shards that hold an item twice, or journal time twice or never, are refused', T, () => {
  const twice = (state) => [{ items: state.items }, ...threeShards(state)];
  refused(snapshotInput(snapshotOf(STATE.record, LAST, twice)), /is in two shards/);
  const timeTwice = (state) => [
    { items: state.items, meta: { journal_time: state.journal_time } },
    { meta: { requests: state.requests, jobs: state.jobs, journal_time: state.journal_time } },
  ];
  refused(snapshotInput(snapshotOf(STATE.record, LAST, timeTwice)), /journal time is in 2 shards/);
  const noTime = (state) => [{ items: state.items, meta: { requests: state.requests, jobs: state.jobs } }];
  refused(snapshotInput(snapshotOf(STATE.record, LAST, noTime)), /journal time is in 0 shards/);
});

test('an item filed under another id is refused', T, () => {
  const misfiled = (state) => {
    const [[id, item]] = Object.entries(state.items);
    return [
      { items: { ...state.items, [id]: { ...item, id: 'as_0f6d4n9b5c1x7q2m8k3v' } } },
      ...threeShards(state).slice(1),
    ];
  };
  refused(snapshotInput(snapshotOf(STATE.record, LAST, misfiled)), /filed under another id/);
});

test('without epoch.json there is no journal to read', T, () => {
  const store = twoEpochs();
  store.delete(EPOCH_KEY);
  unreadable(store, /epoch\.json is missing/);
});

test('epoch.json must name the opening of its epoch, by key and digest', T, () => {
  const store = twoEpochs();
  const record = store.get(EPOCH_KEY);
  store.set(EPOCH_KEY, { ...record, opening: { ...record.opening, entry: digestRecord(LAST) } });
  unreadable(store, /not the entry the chain names/);
  store.set(EPOCH_KEY, { ...record, previous: null });
  unreadable(store, /previous is not the opening's/);
});

test('an epoch that epoch.json does not name is never read', T, () => {
  const store = storeOf(JOURNAL.entries);
  const [first] = ENTRIES;
  store.set(EPOCH_KEY, {
    schema: 'catalog-epoch/1',
    scope: SCOPE,
    epoch: first.epoch,
    generation: 1,
    previous: null,
    opening: { seq: 1, entry: digestRecord(first) },
  });
  const unactivated = EPOCHS.objects.filter(({ key }) => key.includes('/ep_5n8d2f6h9k3m7q1t4v0x/'));
  for (const { key, record } of unactivated) store.set(key, record);
  assert.deepEqual(
    readJournal(store, SCOPE).map((entry) => entry.seq),
    ENTRIES.map((entry) => entry.seq),
  );
});

test('a head that names an entry after the last one is an integrity failure; one behind is a hint', T, () => {
  const store = twoEpochs();
  const head = store.get(headKey('ep_5n8d2f6h9k3m7q1t4v0x'));
  store.set(headKey(head.epoch), { ...head, seq: head.seq + 1 });
  unreadable(store, /after the last/);
  store.set(headKey(head.epoch), { ...head, seq: head.seq - 1 });
  assert.equal(readJournal(store, SCOPE).at(-1).seq, head.seq);
});

test('a gap in an earlier epoch stops the reader', T, () => {
  const store = twoEpochs();
  store.delete(entryKey(ENTRIES[0].epoch, 4));
  unreadable(store, /is missing/);
});
