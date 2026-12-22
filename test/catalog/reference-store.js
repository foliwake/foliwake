// Reading a catalog from a store, by the reference rules (docs/contracts/media-catalog.md §2, §5): which entries
// are the journal (epochs and their boundaries, the head hint), and when a snapshot may stand in for a replay.
// A store here is a Map from key to record; the engine's readers replace this, the vectors hold both to one result.
import { digestRecord } from '@foliwake/versioned-repository/canonical';

import { IntegrityError, KINDS, isOpening } from './reference-entry.js';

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

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isSeq = (value) => Number.isSafeInteger(value) && value >= 1;

/** An entry read at the key of `epoch` and `seq` must say that epoch and that sequence (contract §2.2). */
function requireStoredAt(entry, epoch, seq) {
  const key = entryKey(epoch, seq);
  if (!isObject(entry) || !Array.isArray(entry.changes)) fail(`${key} is not an entry`);
  if (entry.epoch !== epoch || entry.seq !== seq)
    fail(`${key} holds entry ${entry.seq} of ${entry.epoch}: stored under another key`);
}

/** The entry at the key of `epoch` and `seq`, whose digest must be `digest`; anything else is an integrity failure. */
function entryAt(store, epoch, seq, digest) {
  const entry = store.get(entryKey(epoch, seq));
  if (entry === undefined) fail(`${entryKey(epoch, seq)} is missing`);
  if (digestRecord(entry) !== digest) fail(`${entryKey(epoch, seq)} is not the entry the chain names`);
  requireStoredAt(entry, epoch, seq);
  return entry;
}

const isEpochOrNull = (value) => value === null || (typeof value === 'string' && value.length > 0);

/** `catalog/v1/epoch.json`: the one epoch that is the truth, and where its opening entry is (contract §2.2). */
function readEpochRecord(store, scope) {
  const record = store.get(EPOCH_KEY);
  if (record === undefined) fail(`${EPOCH_KEY} is missing`);
  if (!isObject(record) || record.schema !== 'catalog-epoch/1') fail(`${EPOCH_KEY}: unknown schema`);
  if (!sameRecord(record.scope, scope)) fail(`${EPOCH_KEY}: another scope`);
  const { epoch, previous, generation, opening } = record;
  if (typeof epoch !== 'string' || !isEpochOrNull(previous) || !isSeq(generation)) fail(`${EPOCH_KEY}: bad fields`);
  if (!isObject(opening) || !isSeq(opening.seq) || typeof opening.entry !== 'string') {
    fail(`${EPOCH_KEY}: opening is not {seq, entry}`);
  }
  return record;
}

/**
 * The entries before an opening, newest first, back to entry 1: each is read under the epoch the chain is in at
 * that point, checked against the `prev` of the entry after it and against its key, and an opening moves the walk
 * to its `previous`. So a key under a closed epoch above its boundary, and an epoch outside the chain, are never
 * read.
 */
function ancestryBefore(store, opening, epochsSeen) {
  const older = [];
  let epoch = opening.changes[0].previous;
  let expected = opening.prev;
  for (let seq = opening.seq - 1; seq >= 1; seq -= 1) {
    const entry = entryAt(store, epoch, seq, expected);
    older.push(entry);
    expected = entry.prev;
    if (!isOpening(entry)) continue;
    if (epochsSeen.has(entry.epoch)) fail(`epoch ${entry.epoch} opens twice in one chain`);
    epochsSeen.add(entry.epoch);
    epoch = entry.changes[0].previous;
  }
  return older.reverse();
}

/**
 * The entries of the current epoch after its opening, until the first sequence that is not there. Only
 * `epoch.json` activates an epoch, so an opening here (of the same or of any other epoch) is an integrity failure.
 */
function currentAfter(store, opening) {
  const newer = [];
  let expected = digestRecord(opening);
  for (let seq = opening.seq + 1; store.has(entryKey(opening.epoch, seq)); seq += 1) {
    const entry = store.get(entryKey(opening.epoch, seq));
    requireStoredAt(entry, opening.epoch, seq);
    if (entry.prev !== expected) fail(`${entryKey(opening.epoch, seq)}: prev is not the entry before it`);
    if (entry.changes.some((change) => change?.op === 'epoch.open')) {
      fail(`${entryKey(opening.epoch, seq)}: an opening that epoch.json does not activate`);
    }
    newer.push(entry);
    expected = digestRecord(entry);
  }
  return newer;
}

/**
 * The head of the current epoch is a hint, but a hint of this epoch: its schema and epoch are its own, and it names
 * an entry the walk found, between the epoch's opening and its last entry (contract §2.2).
 */
function requireHeadWithin(store, epoch, first, last) {
  const key = headKey(epoch);
  const head = store.get(key);
  if (head === undefined) return;
  if (!isObject(head) || head.schema !== 'catalog-head/1') fail(`${key}: unknown schema`);
  if (head.epoch !== epoch) fail(`${key} names the epoch ${head.epoch}`);
  if (!isSeq(head.seq)) fail(`${key}: seq is not a sequence`);
  if (head.seq > last) fail(`${key} names entry ${head.seq}, after the last`);
  if (head.seq < first) fail(`${key} names entry ${head.seq}, before the opening of its epoch`);
  if (head.snapshot !== null && !isSeq(head.snapshot)) fail(`${key}: snapshot is not a sequence or null`);
}

/** The authoritative journal of a store, in order, from entry 1 (contract §2.2). */
export function readJournal(store, scope) {
  const record = readEpochRecord(store, scope);
  const opening = entryAt(store, record.epoch, record.opening.seq, record.opening.entry);
  if (!isOpening(opening)) fail(`${EPOCH_KEY} names no opening of its epoch`);
  if (opening.changes[0].previous !== record.previous) fail(`${EPOCH_KEY}: previous is not the opening's`);
  const older = ancestryBefore(store, opening, new Set([record.epoch]));
  const newer = currentAfter(store, opening);
  const entries = [...older, opening, ...newer];
  requireHeadWithin(store, record.epoch, opening.seq, entries.at(-1).seq);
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

const SHARD_KEYS = ['index', 'items', 'meta', 'of', 'schema'];
const META_KEYS = ['jobs', 'journal_time', 'requests'];
const hasOnly = (value, keys) => isObject(value) && Object.keys(value).every((key) => keys.includes(key));

/** A shard's own shape, before anything in it is used: its fields, its items and its state families. */
function requireShardShape(key, shard, index, count) {
  if (!hasOnly(shard, SHARD_KEYS) || shard.schema !== 'catalog-shard/1') reject(`${key}: not a catalog-shard/1`);
  if (shard.index !== index || shard.of !== count) reject(`${key}: not shard ${index}`);
  if (shard.items !== undefined && !isObject(shard.items)) reject(`${key}: items is not a map`);
  if (shard.meta === undefined) return;
  if (!hasOnly(shard.meta, META_KEYS)) reject(`${key}: meta holds a family this reader does not know`);
  for (const family of ['requests', 'jobs']) {
    if (shard.meta[family] !== undefined && !isObject(shard.meta[family])) reject(`${key}: ${family} is not a map`);
  }
}

/** The shards a manifest lists, each read back and checked against its digest, key, place and shape. */
function listedShards(manifest, store) {
  const { shards } = manifest;
  if (!Array.isArray(shards) || shards.length === 0) reject('the manifest lists no shard');
  return shards.map((listed, index) => {
    if (!isObject(listed) || typeof listed.key !== 'string' || typeof listed.digest !== 'string') {
      reject(`shard ${index} of the manifest is not {key, digest}`);
    }
    const { key, digest } = listed;
    if (!/^sha256:[0-9a-f]{64}$/.test(digest) || key !== shardKey(digest))
      reject(`${key} is not the key of its digest`);
    const shard = store.get(key);
    if (shard === undefined) reject(`${key} is missing`);
    if (digestRecord(shard) !== digest) reject(`${key} is not the shard the manifest lists`);
    requireShardShape(key, shard, index, shards.length);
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

const ITEM_KEYS = [
  'aliases',
  'created',
  'current',
  'fields',
  'id',
  'kind',
  'origins',
  'path',
  'rev',
  'state',
  'tags',
  'title',
  'versions',
];
const VERSION_KEYS = ['at', 'by', 'bytes', 'class', 'ext', 'n', 'sha256'];
const REQUEST_KEYS = ['later', 'payload', 'reason', 'result', 'seq'];
const sameKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join() === keys.join();

/** An item a replay by this reader can make: no reserved field, state or origin (contract §4.4, §5). */
function requireSupportedItem(id, item) {
  if (!sameKeys(item, ITEM_KEYS)) reject(`item ${id} has fields this reader does not know`);
  if (item.id !== id) reject(`item ${id} is filed under another id`);
  if (typeof item.kind !== 'string' || !Object.hasOwn(KINDS, item.kind)) reject(`item ${id}: unknown kind`);
  if (item.state !== 'active') reject(`item ${id}: the state ${item.state} is reserved`);
  if (!Array.isArray(item.origins) || item.origins.length > 0) reject(`item ${id}: origins are reserved`);
  if (!hasOnly(item.fields, ['alt'])) reject(`item ${id}: a field this reader does not know`);
  if (!Array.isArray(item.versions) || !item.versions.every((version) => sameKeys(version, VERSION_KEYS))) {
    reject(`item ${id}: versions this reader does not know`);
  }
}

/**
 * The compatibility rule of contract §5: a snapshot stands only for a state that a replay by this reader could
 * have made. A job, a reserved item field or state, or a request record of another shape is refused, so a snapshot
 * never makes readable a journal whose entries this reader would stop at.
 */
function requireSupportedState({ items, requests, jobs }) {
  if (Object.keys(jobs).length > 0) reject('the state holds jobs: this reader knows no jobs');
  for (const [id, item] of Object.entries(items)) requireSupportedItem(id, item);
  for (const [id, record] of Object.entries(requests)) {
    if (!hasOnly(record, REQUEST_KEYS)) reject(`request ${id}: a record this reader does not know`);
  }
}

function requireAnchor({ key, manifest, entry, scope }) {
  if (!isObject(manifest) || manifest.schema !== 'catalog-snapshot/1') reject(`${key}: unknown schema`);
  if (!isSeq(manifest.seq) || key !== snapshotKey(manifest.seq)) reject(`${key} is not the key of its sequence`);
  if (!sameRecord(manifest.scope, scope)) reject(`${key}: another scope`);
  if (entry === undefined) reject(`${key}: entry ${manifest.seq} is not in the journal`);
  if (entry.seq !== manifest.seq || entry.epoch !== manifest.epoch) reject(`${key}: anchored to another entry`);
  if (digestRecord(entry) !== manifest.entry) reject(`${key}: the anchor is not the digest of entry ${entry.seq}`);
}

/**
 * The state a snapshot stands for, after every check of contract §5: the anchor against the journal's entry
 * `seq`, each shard against its digest and shape, the shards as one partition of a state this reader supports,
 * and the state's digest.
 */
export function verifySnapshot({ key, manifest, store, entry, scope }) {
  requireAnchor({ key, manifest, entry, scope });
  const families = familiesOf(listedShards(manifest, store));
  requireSupportedState(families);
  const { items, requests, jobs, journal_time: journalTime } = families;
  const { epoch, seq } = manifest;
  const state = { schema: 'catalog-state/1', scope, epoch, seq, journal_time: journalTime, items, requests, jobs };
  if (digestRecord(state) !== manifest.state) reject(`${key}: the state is not the one the manifest names`);
  return state;
}
