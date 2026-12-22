// Reading a catalog from a store (docs/contracts/media-catalog.md §2.2, §5): epochs, the head hint, and snapshots.
// A snapshot is a shortcut that a reader uses only after every check; each case below breaks one check and the
// snapshot is refused. A journal is read only along its authoritative epochs.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import {
  AUDIO,
  ENTRIES,
  IMAGE,
  JOURNAL,
  NEXT_EPOCH,
  SCOPE,
  STATE,
  T,
  openingAfter,
  rechained,
  vector,
} from './helpers.js';
import { IntegrityError, replay } from './reference-replay.js';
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
const PREFIX = { entries: ENTRIES };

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
  const snapshot = snapshotOf(STATE.record, PREFIX, threeShards);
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
  refused(snapshotInput(golden(), { key: snapshotKey(LAST.seq - 1) }), /not the key of its sequence/);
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
  refused(snapshotInput(snapshotOf(STATE.record, PREFIX, twice)), /is in two shards/);
  const timeTwice = (state) => [
    { items: state.items, meta: { journal_time: state.journal_time } },
    { meta: { requests: state.requests, jobs: state.jobs, journal_time: state.journal_time } },
  ];
  refused(snapshotInput(snapshotOf(STATE.record, PREFIX, timeTwice)), /journal time is in 2 shards/);
  const noTime = (state) => [{ items: state.items, meta: { requests: state.requests, jobs: state.jobs } }];
  refused(snapshotInput(snapshotOf(STATE.record, PREFIX, noTime)), /journal time is in 0 shards/);
});

test('an item filed under another id is refused', T, () => {
  const misfiled = (state) => {
    const [[id, item]] = Object.entries(state.items);
    return [
      { items: { ...state.items, [id]: { ...item, id: 'as_0f6d4n9b5c1x7q2m8k3v' } } },
      ...threeShards(state).slice(1),
    ];
  };
  refused(snapshotInput(snapshotOf(STATE.record, PREFIX, misfiled)), /filed under another id/);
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

/** A store of `entries` (each at the key its record says, unless `keyOf` says otherwise) and an activation. */
function storeWith(entries, activation, keyOf = (entry) => entryKey(entry.epoch, entry.seq)) {
  const store = new Map(entries.map((entry) => [keyOf(entry), entry]));
  store.set(EPOCH_KEY, activation);
  return store;
}

test('an opening that epoch.json does not activate, under the current epoch, is an integrity failure', T, () => {
  const store = twoEpochs();
  const chain = readJournal(store, SCOPE);
  const foreign = openingAfter(chain, { epoch: 'ep_7h1k4m8q2t6v9x3z5b0d', at: '2026-01-07T10:00:00Z' });
  store.set(entryKey(NEXT_EPOCH, foreign.opening.seq), foreign.opening);
  unreadable(store, /stored under another key/);
  const again = openingAfter(chain, { epoch: NEXT_EPOCH, at: '2026-01-07T10:00:00Z' });
  store.set(entryKey(NEXT_EPOCH, again.opening.seq), again.opening);
  unreadable(store, /an opening that epoch\.json does not activate/);
});

test('an entry of the chain stored under a key of another epoch or sequence is an integrity failure', T, () => {
  const misplaced = rechained(4, (entry) => ({ ...entry, epoch: 'ep_7h1k4m8q2t6v9x3z5b0d' }));
  const { opening, activation } = openingAfter(misplaced);
  const underFirstEpoch = (entry) => entryKey(entry === opening ? NEXT_EPOCH : ENTRIES[0].epoch, entry.seq);
  unreadable(storeWith([...misplaced, opening], activation, underFirstEpoch), /stored under another key/);
});

test('an opening stored under another sequence than its own is an integrity failure', T, () => {
  const { opening, activation } = openingAfter(ENTRIES);
  const wrongSeq = { ...activation, opening: { ...activation.opening, seq: opening.seq + 2 } };
  const keyOf = (entry) => entryKey(entry.epoch, entry === opening ? opening.seq + 2 : entry.seq);
  unreadable(storeWith([...ENTRIES, opening], wrongSeq, keyOf), /stored under another key/);
});

test('a head before its epoch opening, of another epoch or of another schema is an integrity failure', T, () => {
  const store = twoEpochs();
  const head = store.get(headKey(NEXT_EPOCH));
  store.set(headKey(NEXT_EPOCH), { ...head, seq: ENTRIES.length });
  unreadable(store, /before the opening of its epoch/);
  store.set(headKey(NEXT_EPOCH), { ...head, epoch: ENTRIES[0].epoch });
  unreadable(store, /names the epoch/);
  store.set(headKey(NEXT_EPOCH), { ...head, schema: 'catalog-head/2' });
  unreadable(store, /unknown schema/);
});

/** The golden state with `change` applied to a copy. */
function stateWith(change) {
  const state = structuredClone(STATE.record);
  change(state);
  return state;
}

const snapshotOfState = (state) => snapshotInput(snapshotOf(state, PREFIX));

test('a snapshot cannot make a journal readable that this reader would stop at', T, () => {
  const withJob = stateWith((state) => {
    state.jobs.jb_import = { generation: 1 };
  });
  refused(snapshotOfState(withJob), /knows no jobs/);
  const withCredit = stateWith((state) => {
    state.items[IMAGE].fields.credit = 'Someone';
  });
  refused(snapshotOfState(withCredit), /a field this reader does not know/);
  const trashed = stateWith((state) => {
    state.items[IMAGE].state = 'trashed';
  });
  refused(snapshotOfState(trashed), /is reserved/);
  const newField = stateWith((state) => {
    state.items[IMAGE].focus = [500, 400];
  });
  refused(snapshotOfState(newField), /fields this reader does not know/);
});

test('a malformed manifest or shard is refused as a snapshot, never with another error', T, () => {
  const nullShard = golden();
  nullShard.manifest.shards = [null];
  refused(snapshotInput(nullShard), /is not \{key, digest\}/);
  refused(snapshotInput(golden(), { manifest: null }), /unknown schema/);
  const badItems = golden();
  badItems.shards[0].items = ['not a map'];
  badItems.manifest.shards = [
    { key: shardKey(digestRecord(badItems.shards[0])), digest: digestRecord(badItems.shards[0]) },
  ];
  refused(snapshotInput(badItems), /items is not a map/);
  const badDigest = golden();
  badDigest.manifest.shards[0] = { key: 'catalog/v1/snapshots/shards/x.json', digest: 'sha256:x' };
  refused(snapshotInput(badDigest), /is not \{key, digest\}/);
  const wrongKey = golden();
  wrongKey.manifest.shards[0] = { ...wrongKey.manifest.shards[0], key: 'catalog/v1/snapshots/shards/x.json' };
  refused(snapshotInput(wrongKey), /not the key of its digest/);
});

test('an unknown change that leaves a supported state still refuses the snapshot: it requires the change', T, () => {
  const trash = { op: 'item.trash', item: 'as_9z9z9z9z9z9z9z9z9z9z', expect: { rev: 1 } };
  const changes = [LAST.changes[0], trash];
  const newer = { ...LAST, changes, request: { ...LAST.request, payload: digestRecord(changes) } };
  const entries = [...ENTRIES.slice(0, -1), newer];
  assert.throws(() => replay(SCOPE, entries), /does not know: item\.trash/);
  const state = stateWith((draft) => {
    draft.requests[LAST.request.id].payload = newer.request.payload;
  });
  const snapshot = snapshotOf(state, { entries });
  assert.ok(snapshot.manifest.requires.includes('item.trash'));
  refused(snapshotInput(snapshot, { entry: newer }), /requires what this reader does not know: item\.trash/);
});

test('a snapshot keeps the requirements of the snapshot it was made from', T, () => {
  const previous = { requires: ['item.create', 'item.trash'] };
  const snapshot = snapshotOf(STATE.record, { entries: [LAST], previous });
  assert.ok(snapshot.manifest.requires.includes('item.trash'));
  refused(snapshotInput(snapshot), /does not know: item\.trash/);
  assert.deepEqual(SNAPSHOT.manifest.record.requires, [
    'epoch.open',
    'item.create',
    'item.edit',
    'item.move',
    'version.add',
  ]);
});

test('a materialized state replay could not have made is refused, also with consistent digests', T, () => {
  const cases = [
    [(state) => (state.items[IMAGE].versions[0].class = 'media'), /must be private/],
    [(state) => (state.items[IMAGE].aliases = null), /bad aliases/],
    [(state) => (state.items[IMAGE].fields.alt = 42), /alt is not a text/],
    [(state) => (state.journal_time = 'invalid'), /journal time is not a time/],
    [(state) => (state.requests[ENTRIES[1].request.id] = {}), /a record this reader does not know/],
    [(state) => (state.requests[ENTRIES[1].request.id].result = 'maybe'), /unknown result/],
    [(state) => (state.requests[ENTRIES[2].request.id].later = [{ seq: 2, payload: LAST.prev }]), /out of order/],
    [(state) => (state.requests.rq_bad = state.requests[ENTRIES[1].request.id]), /not a request id/],
    [(state) => (state.items[IMAGE].versions[1].n = 3), /numbered 3/],
    [(state) => (state.items[IMAGE].current = 3), /current is not a version/],
    [(state) => (state.items[IMAGE].rev = 0), /rev is not a revision/],
    [(state) => (state.items[IMAGE].aliases = ['maneuvers/driver-left-arm']), /also its alias/],
    [(state) => (state.items[AUDIO].path = 'signals/arm-left'), /is held by/],
    [(state) => (state.items[IMAGE].tags = ['signals', 'maneuvers']), /tags are not sorted/],
  ];
  for (const [change, problem] of cases) {
    refused(snapshotOfState(stateWith(change)), problem);
  }
});

test('a manifest without scope, with an unknown field, or a shard of non-canonical values is refused', T, () => {
  const noScope = golden();
  delete noScope.manifest.scope;
  refused(snapshotInput(noScope), /a field missing/);
  const extended = golden();
  extended.manifest.compression = 'none';
  refused(snapshotInput(extended), /fields this reader does not know/);
  const fraction = snapshotInput(golden());
  const [[key, shard]] = fraction.store;
  const changed = structuredClone(shard);
  changed.items[IMAGE].rev = 1.5;
  fraction.store.set(key, changed);
  refused(fraction, /is not canonical JSON/);
});

test('a chain that opens an epoch it already closed (A, B, A) is refused by the store reader', T, () => {
  const toB = openingAfter(ENTRIES);
  const backToA = openingAfter([...ENTRIES, toB.opening], { epoch: ENTRIES[0].epoch, at: '2026-01-07T10:00:00Z' });
  const store = storeWith([...ENTRIES, toB.opening, backToA.opening], backToA.activation);
  unreadable(store, /opens twice in one chain/);
});
