// Reading a catalog from a store, by the reference rules (docs/contracts/media-catalog.md §2, §5): which entries
// are the journal (epochs and their boundaries, the head hint), and when a snapshot may stand in for a replay.
// A store here is a Map from key to record; the engine's readers replace this, the vectors hold both to one result.
import { digestRecord } from '@foliwake/versioned-repository/canonical';

import { IntegrityError, isOpening } from './reference-entry.js';

export const EPOCH_KEY = 'catalog/v1/epoch.json';

const sequenceKey = (seq) => String(seq).padStart(12, '0');
const hexOf = (digest) => digest.slice('sha256:'.length);

export const entryKey = (epoch, seq) => `catalog/v1/journal/${epoch}/${sequenceKey(seq)}.json`;
export const headKey = (epoch) => `catalog/v1/journal/${epoch}/head.json`;
export const snapshotKey = (seq) => `catalog/v1/snapshots/${sequenceKey(seq)}.json`;
export const shardKey = (digest) => `catalog/v1/snapshots/shards/${hexOf(digest)}.json`;

const sameRecord = (a, b) => digestRecord(a) === digestRecord(b);

function fail(problem) {
  throw new IntegrityError(problem);
}

/** The record at `key`, whose digest must be `digest`; a missing or different record is an integrity failure. */
function entryAt(store, key, digest) {
  const entry = store.get(key);
  if (entry === undefined) fail(`${key} is missing`);
  if (digestRecord(entry) !== digest) fail(`${key} is not the entry the chain names`);
  return entry;
}

/** `catalog/v1/epoch.json`: the one epoch that is the truth, and where its opening entry is (contract §2.2). */
function readEpochRecord(store, scope) {
  const record = store.get(EPOCH_KEY);
  if (record === undefined) fail(`${EPOCH_KEY} is missing`);
  if (record.schema !== 'catalog-epoch/1') fail(`${EPOCH_KEY}: unknown schema`);
  if (!sameRecord(record.scope, scope)) fail(`${EPOCH_KEY}: another scope`);
  return record;
}

/**
 * The entries before an opening, newest first, back to entry 1: each is read under the epoch the chain is in at
 * that point, checked against the `prev` of the entry after it, and an opening moves the walk to its `previous`.
 * So a key under a closed epoch above its boundary, and an epoch outside the chain, are never read.
 */
function ancestryBefore(store, opening, epochsSeen) {
  const older = [];
  let epoch = opening.changes[0].previous;
  let expected = opening.prev;
  for (let seq = opening.seq - 1; seq >= 1; seq -= 1) {
    const entry = entryAt(store, entryKey(epoch, seq), expected);
    older.push(entry);
    expected = entry.prev;
    if (!isOpening(entry)) continue;
    if (epochsSeen.has(entry.epoch)) fail(`epoch ${entry.epoch} opens twice in one chain`);
    epochsSeen.add(entry.epoch);
    epoch = entry.changes[0].previous;
  }
  return older.reverse();
}

/** The entries of the current epoch after its opening, until the first sequence that is not there. */
function currentAfter(store, opening) {
  const newer = [];
  let expected = digestRecord(opening);
  for (let seq = opening.seq + 1; store.has(entryKey(opening.epoch, seq)); seq += 1) {
    const entry = store.get(entryKey(opening.epoch, seq));
    if (entry.prev !== expected) fail(`${entryKey(opening.epoch, seq)}: prev is not the entry before it`);
    newer.push(entry);
    expected = digestRecord(entry);
  }
  return newer;
}

/** A head that names an entry the journal does not have is an integrity failure (contract §2.2). */
function requireHeadBehind(store, epoch, lastSeq) {
  const head = store.get(headKey(epoch));
  if (head !== undefined && head.seq > lastSeq) fail(`${headKey(epoch)} names entry ${head.seq}, after the last`);
}

/** The authoritative journal of a store, in order, from entry 1 (contract §2.2). */
export function readJournal(store, scope) {
  const record = readEpochRecord(store, scope);
  const opening = entryAt(store, entryKey(record.epoch, record.opening.seq), record.opening.entry);
  if (!isOpening(opening) || opening.epoch !== record.epoch) fail(`${EPOCH_KEY} names no opening of its epoch`);
  if (opening.changes[0].previous !== record.previous) fail(`${EPOCH_KEY}: previous is not the opening's`);
  const older = ancestryBefore(store, opening, new Set([record.epoch]));
  const newer = currentAfter(store, opening);
  const entries = [...older, opening, ...newer];
  requireHeadBehind(store, record.epoch, entries.at(-1).seq);
  return entries;
}

/** A snapshot that a reader must not use; it is skipped, never trusted in part (contract §5). */
export class SnapshotRejected extends Error {}

function reject(problem) {
  throw new SnapshotRejected(problem);
}

/** One shard per call of `cut`: the default is one shard that holds everything. */
const oneShard = (state) => [
  { items: state.items, meta: { requests: state.requests, jobs: state.jobs, journal_time: state.journal_time } },
];

/** A snapshot of `state` after `lastEntry`: the manifest and its shards, cut by `cut` (contract §5). */
export function snapshotOf(state, lastEntry, cut = oneShard) {
  const bodies = cut(state);
  const shards = bodies.map((body, index) => ({ schema: 'catalog-shard/1', index, of: bodies.length, ...body }));
  const manifest = {
    schema: 'catalog-snapshot/1',
    scope: state.scope,
    epoch: state.epoch,
    seq: state.seq,
    entry: digestRecord(lastEntry),
    state: digestRecord(state),
    shards: shards.map((shard) => ({ key: shardKey(digestRecord(shard)), digest: digestRecord(shard) })),
  };
  return { manifest, shards };
}

/** The shards a manifest lists, each read back and checked against its digest, key and place. */
function listedShards(manifest, store) {
  if (!Array.isArray(manifest.shards) || manifest.shards.length === 0) reject('the manifest lists no shard');
  return manifest.shards.map(({ key, digest }, index) => {
    if (key !== shardKey(digest)) reject(`${key} is not the key of its digest`);
    const shard = store.get(key);
    if (shard === undefined) reject(`${key} is missing`);
    if (digestRecord(shard) !== digest) reject(`${key} is not the shard the manifest lists`);
    if (shard.schema !== 'catalog-shard/1') reject(`${key}: unknown schema`);
    if (shard.index !== index || shard.of !== manifest.shards.length) reject(`${key}: not shard ${index}`);
    return shard;
  });
}

/** A union of disjoint maps; a key in two shards is refused. */
function unionOf(maps, what) {
  const union = {};
  for (const map of maps) {
    for (const [key, value] of Object.entries(map)) {
      if (Object.hasOwn(union, key)) reject(`${what} ${key} is in two shards`);
      union[key] = value;
    }
  }
  return union;
}

/** The state families of the shards: items and request records may be split; journal time is in one shard. */
function familiesOf(shards) {
  const metas = shards.map((shard) => shard.meta).filter((meta) => meta !== undefined);
  const times = metas.filter((meta) => Object.hasOwn(meta, 'journal_time'));
  if (times.length !== 1) reject(`journal time is in ${times.length} shards, not one`);
  const items = unionOf(
    shards.map((shard) => shard.items ?? {}),
    'item',
  );
  for (const [id, item] of Object.entries(items)) if (item.id !== id) reject(`item ${id} is filed under another id`);
  const requests = unionOf(
    metas.map((meta) => meta.requests ?? {}),
    'request',
  );
  const jobs = unionOf(
    metas.map((meta) => meta.jobs ?? {}),
    'job',
  );
  return { items, requests, jobs, journal_time: times[0].journal_time };
}

function requireAnchor({ key, manifest, entry, scope }) {
  if (manifest.schema !== 'catalog-snapshot/1') reject(`${key}: unknown schema`);
  if (key !== snapshotKey(manifest.seq)) reject(`${key} is not the key of sequence ${manifest.seq}`);
  if (!sameRecord(manifest.scope, scope)) reject(`${key}: another scope`);
  if (entry === undefined) reject(`${key}: entry ${manifest.seq} is not in the journal`);
  if (entry.seq !== manifest.seq || entry.epoch !== manifest.epoch) reject(`${key}: anchored to another entry`);
  if (digestRecord(entry) !== manifest.entry) reject(`${key}: the anchor is not the digest of entry ${entry.seq}`);
}

/**
 * The state a snapshot stands for, after every check of contract §5: the anchor against the journal's entry
 * `seq`, each shard against its digest, the shards as one partition of the state, and the state's digest.
 */
export function verifySnapshot({ key, manifest, store, entry, scope }) {
  requireAnchor({ key, manifest, entry, scope });
  const { items, requests, jobs, journal_time: journalTime } = familiesOf(listedShards(manifest, store));
  const { epoch, seq } = manifest;
  const state = { schema: 'catalog-state/1', scope, epoch, seq, journal_time: journalTime, items, requests, jobs };
  if (digestRecord(state) !== manifest.state) reject(`${key}: the state is not the one the manifest names`);
  return state;
}
