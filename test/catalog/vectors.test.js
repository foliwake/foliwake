// Golden vectors of the media catalog contract (docs/contracts/media-catalog.md §10): every record serializes to
// the bytes its digest was taken from, the journal replays to the checked-in state, the snapshot stands for that
// state, and a page binding has the digest the contract defines. The replay here is the small reference one
// (reference-replay.js); the engine's replay is held to the same files.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { canonicalJson, digestBytes, digestRecord } from '@foliwake/versioned-repository/canonical';

import { DAY_MS, IntegrityError, bindingsDigest, replay, snapshotOf, stateOfSnapshot } from './reference-replay.js';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/media-catalog');
const vector = (name) => JSON.parse(readFileSync(path.join(DIR, name), 'utf8'));

const JOURNAL = vector('journal.json');
const STATE = vector('state.json');
const SNAPSHOT = vector('snapshot.json');
const BINDING = vector('binding.json');
const T = { timeout: 30_000 };

const ENTRIES = JOURNAL.entries.map((entry) => entry.record);
const SCOPE = ENTRIES[0].scope;
const ITEM = Object.keys(STATE.record.items)[0];
const ENTRY_KEY = /^catalog\/v1\/journal\/ep_[0-9a-hjkmnp-tv-z]{20}\/\d{12}\.json$/;

/** A journal whose entry `index` is replaced, with the later entries chained to it again. */
function rechained(index, change) {
  const entries = structuredClone(ENTRIES);
  entries[index] = change(entries[index]);
  for (let next = index + 1; next < entries.length; next += 1) entries[next].prev = digestRecord(entries[next - 1]);
  return entries;
}

/** One more entry after the vectors' journal, as a writer would append it. */
function appended({ id, at, changes }) {
  const last = ENTRIES.at(-1);
  const request = { id, at, by: last.request.by, payload: digestRecord(changes) };
  return [...ENTRIES, { ...last, seq: last.seq + 1, prev: digestRecord(last), request, changes }];
}

const addVersion = (rev) => ({
  op: 'version.add',
  item: ITEM,
  expect: { rev },
  version: { sha256: 'd'.repeat(64), ext: 'png', bytes: 1024, class: 'private' },
});

function assertVector({ key, digest, bytes, record }) {
  const serialized = canonicalJson(record);
  assert.equal(digestBytes(serialized), digest, `${key}: digest of the canonical bytes`);
  assert.equal(digestRecord(record), digest, `${key}: digest of the record`);
  assert.equal(Buffer.byteLength(serialized), bytes, `${key}: size of the canonical bytes`);
}

test('every journal entry has its key, its canonical bytes and its digest', T, () => {
  for (const entry of JOURNAL.entries) {
    assertVector(entry);
    assert.match(entry.key, ENTRY_KEY);
    assert.ok(entry.key.endsWith(`/${String(entry.record.seq).padStart(12, '0')}.json`), entry.key);
    assert.ok(entry.key.includes(`/${entry.record.epoch}/`), entry.key);
  }
});

test('the entries are one chain: sequence numbers, prev digests and payload digests', T, () => {
  for (const [index, { record }] of JOURNAL.entries.entries()) {
    assert.equal(record.seq, index + 1);
    assert.equal(record.prev, index === 0 ? null : JOURNAL.entries[index - 1].digest);
    assert.equal(record.request.payload, digestRecord(record.changes));
  }
});

test('the journal replays to the checked-in state', T, () => {
  const state = replay(SCOPE, ENTRIES);
  assert.deepEqual(state, STATE.record);
  assert.equal(digestRecord(state), STATE.digest);
  assert.equal(state.seq, STATE.after_seq);
});

test('the state holds what the changes say: versions, edit, move with an alias', T, () => {
  const item = STATE.record.items[ITEM];
  assert.equal(item.path, 'maneuvers/driver-left-arm');
  assert.deepEqual(item.aliases, ['signals/arm-left']);
  assert.deepEqual(item.tags, ['maneuvers', 'signals']);
  assert.equal(item.current, 2);
  assert.deepEqual(
    item.versions.map((version) => version.n),
    [1, 2],
  );
  assert.equal(item.rev, 4);
});

test('an entry whose expectation fails is void: it changes nothing and its request says why', T, () => {
  const last = ENTRIES.at(-1);
  const before = replay(SCOPE, ENTRIES.slice(0, -1));
  const after = replay(SCOPE, ENTRIES);
  assert.deepEqual(after.items, before.items);
  assert.deepEqual(after.requests[last.request.id], {
    seq: last.seq,
    payload: last.request.payload,
    result: 'void',
    reason: 'item-changed',
  });
  assert.equal(after.seq, last.seq);
  assert.equal(after.journal_time, last.request.at);
});

test('a request id that is used again is void and the first result stands', T, () => {
  const first = ENTRIES[2].request;
  const state = replay(SCOPE, appended({ id: first.id, at: '2026-01-06T09:00:00Z', changes: [addVersion(4)] }));
  assert.deepEqual(state.requests[first.id], STATE.record.requests[first.id]);
  assert.deepEqual(state.items, STATE.record.items);
});

test('a request older than a day of journal time is void', T, () => {
  const at = new Date(Date.parse(STATE.record.journal_time) - DAY_MS - 1000).toISOString();
  const id = 'rq_20260105T080059Z_6a7b8c9d0e1f';
  const state = replay(SCOPE, appended({ id, at, changes: [addVersion(4)] }));
  assert.equal(state.requests[id].reason, 'request-expired');
  assert.equal(state.journal_time, STATE.record.journal_time);
  assert.deepEqual(state.items, STATE.record.items);
});

test('a path that is an alias of an item cannot be taken by another item', T, () => {
  const create = {
    op: 'item.create',
    item: 'as_0f6d4n9b5c1x7q2m8k3v',
    kind: 'image',
    path: 'signals/arm-left',
    title: 'Another picture',
    version: { sha256: 'e'.repeat(64), ext: 'png', bytes: 2048, class: 'private' },
  };
  const id = 'rq_20260106T090000Z_7b8c9d0e1f2a';
  const state = replay(SCOPE, appended({ id, at: '2026-01-06T09:00:00Z', changes: [create] }));
  assert.equal(state.requests[id].reason, 'name-taken');
  assert.deepEqual(Object.keys(state.items), [ITEM]);
});

test('a broken chain, another scope and a wrong payload digest stop the replay', T, () => {
  const brokenChain = structuredClone(ENTRIES);
  brokenChain[3].prev = brokenChain[1].prev;
  assert.throws(() => replay(SCOPE, brokenChain), IntegrityError);
  const otherScope = rechained(2, (entry) => ({ ...entry, scope: { ...entry.scope, site: 'other' } }));
  assert.throws(() => replay(SCOPE, otherScope), IntegrityError);
  const otherPayload = rechained(2, (entry) => ({ ...entry, changes: [addVersion(1)] }));
  assert.throws(() => replay(SCOPE, otherPayload), IntegrityError);
  assert.throws(() => replay(SCOPE, ENTRIES.slice(1)), IntegrityError);
});

test('the snapshot is anchored to the last entry and stands for the state', T, () => {
  const { manifest, shards } = SNAPSHOT;
  assertVector(manifest);
  for (const shard of shards) assertVector(shard);
  assert.equal(manifest.record.entry, JOURNAL.entries.at(-1).digest);
  assert.equal(manifest.record.state, STATE.digest);
  assert.equal(manifest.record.seq, STATE.after_seq);
  assert.deepEqual(
    manifest.record.shards,
    shards.map(({ key, digest }) => ({ key, digest })),
  );
  for (const { key, digest } of shards) {
    assert.equal(key, `catalog/v1/snapshots/shards/${digest.slice('sha256:'.length)}.json`);
  }
  const records = shards.map((shard) => shard.record);
  assert.deepEqual(stateOfSnapshot(manifest.record, records), STATE.record);
  assert.deepEqual(snapshotOf(STATE.record, ENTRIES.at(-1)), { manifest: manifest.record, shards: records });
});

test('a page binding has the digest of its versions and uses', T, () => {
  const { record, digest } = BINDING;
  assert.equal(bindingsDigest(record), digest);
  const [bound] = Object.keys(record.versions);
  const item = STATE.record.items[ITEM];
  assert.equal(bound, `${ITEM}@${item.current}`);
  assert.equal(record.versions[bound].sha256, item.versions[item.current - 1].sha256);
  assert.deepEqual(
    record.uses.map((use) => use.occ),
    ['body:image:1', 'body:image:2'],
  );
  for (const use of record.uses) assert.equal(use.to, bound);
  const edited = structuredClone(record);
  edited.uses[0].took.alt = 'Another text.';
  assert.notEqual(bindingsDigest(edited), digest);
});
