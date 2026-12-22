// Reading a catalog from a store, by the reference rules (docs/contracts/media-catalog.md §2, §5): which entries
// are the journal (epochs and their boundaries, the head hint), and when a snapshot may stand in for a replay.
// A store here is a Map from key to record; the engine's readers replace this, the vectors hold both to one result.
import { digestRecord } from '@foliwake/versioned-repository/canonical';

import {
  IntegrityError,
  KNOWN_CAPABILITIES,
  capabilitiesOf,
  isDigest,
  isEpochId,
  isOpening,
  isScope,
} from './reference-entry.js';
import { reject, requireSupportedState } from './reference-state.js';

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

export { SnapshotRejected } from './reference-state.js';

/** One shard per call of `cut`: the default is one shard that holds everything. */
const oneShard = (state) => [
  { items: state.items, meta: { requests: state.requests, jobs: state.jobs, journal_time: state.journal_time } },
];

/** The capabilities a snapshot requires: those of the snapshot it is made from and of every entry after it. */
function requiredBy(previous, entries) {
  const names = new Set(previous?.requires ?? []);
  for (const entry of entries) for (const name of capabilitiesOf(entry)) names.add(name);
  return [...names].sort();
}

/**
 * A snapshot of `state`: the manifest and its shards, cut by `cut` (contract §5). `entries` are the entries it
 * incorporates since `previous`, the manifest of the snapshot it is made from (none: from entry 1), void ones
 * included; the last of them is the anchor.
 */
export function snapshotOf(state, { entries, previous = null }, cut = oneShard) {
  const bodies = cut(state);
  const shards = bodies.map((body, index) => ({ schema: 'catalog-shard/1', index, of: bodies.length, ...body }));
  const manifest = {
    schema: 'catalog-snapshot/1',
    scope: state.scope,
    epoch: state.epoch,
    seq: state.seq,
    entry: digestRecord(entries.at(-1)),
    state: digestRecord(state),
    requires: requiredBy(previous, entries),
    shards: shards.map((shard) => ({ key: shardKey(digestRecord(shard)), digest: digestRecord(shard) })),
  };
  return { manifest, shards };
}

const MANIFEST_KEYS = ['entry', 'epoch', 'requires', 'schema', 'scope', 'seq', 'shards', 'state'];
const SHARD_KEYS = ['index', 'items', 'meta', 'of', 'schema'];
const META_KEYS = ['jobs', 'journal_time', 'requests'];
const sameKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const hasOnly = (value, keys) => isObject(value) && Object.keys(value).every((key) => keys.includes(key));
const isSorted = (list) => list.every((value, index) => index === 0 || list[index - 1] < value);

/**
 * The digest of a record read from a snapshot. Canonical JSON refuses some JSON values (a fraction, a number
 * beyond the safe integers); in snapshot data such a value is a malformed snapshot, so it is refused as one. Only
 * this call is guarded: an error of the store itself is never turned into a rejection.
 */
function digestOfSnapshotData(record, what) {
  try {
    return digestRecord(record);
  } catch (error) {
    if (error instanceof TypeError) reject(`${what} is not canonical JSON: ${error.message}`);
    throw error;
  }
}

/** The manifest's own fields and types, before any of them is used (contract §5). */
function requireManifestShape(key, manifest) {
  if (!isObject(manifest) || manifest.schema !== 'catalog-snapshot/1') reject(`${key}: unknown schema`);
  if (!sameKeys(manifest, MANIFEST_KEYS)) reject(`${key}: fields this reader does not know, or a field missing`);
  if (!isScope(manifest.scope) || !isEpochId(manifest.epoch)) reject(`${key}: bad scope or epoch`);
  if (!isSeq(manifest.seq) || key !== snapshotKey(manifest.seq)) reject(`${key} is not the key of its sequence`);
  if (!isDigest(manifest.entry) || !isDigest(manifest.state)) reject(`${key}: entry or state is not a digest`);
  const { requires } = manifest;
  if (!Array.isArray(requires) || !requires.every((name) => typeof name === 'string') || !isSorted(requires)) {
    reject(`${key}: requires is not a sorted list of capabilities`);
  }
  if (!Array.isArray(manifest.shards) || manifest.shards.length === 0) reject(`${key}: the manifest lists no shard`);
}

/** The compatibility rule of contract §5: a snapshot that requires a capability this reader lacks is refused. */
function requireCapabilities(key, requires) {
  const unknown = requires.filter((name) => !KNOWN_CAPABILITIES.includes(name));
  if (unknown.length > 0) reject(`${key} requires what this reader does not know: ${unknown.join(', ')}`);
}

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
  return shards.map((listed, index) => {
    if (!sameKeys(listed, ['digest', 'key']) || !isDigest(listed.digest) || typeof listed.key !== 'string') {
      reject(`shard ${index} of the manifest is not {key, digest}`);
    }
    const { key, digest } = listed;
    if (key !== shardKey(digest)) reject(`${key} is not the key of its digest`);
    const shard = store.get(key);
    if (shard === undefined) reject(`${key} is missing`);
    if (digestOfSnapshotData(shard, key) !== digest) reject(`${key} is not the shard the manifest lists`);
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

function requireAnchor({ key, manifest, entry, scope }) {
  if (!sameRecord(manifest.scope, scope)) reject(`${key}: another scope`);
  if (entry === undefined) reject(`${key}: entry ${manifest.seq} is not in the journal`);
  if (entry.seq !== manifest.seq || entry.epoch !== manifest.epoch) reject(`${key}: anchored to another entry`);
  if (digestRecord(entry) !== manifest.entry) reject(`${key}: the anchor is not the digest of entry ${entry.seq}`);
}

/**
 * The state a snapshot stands for, after every check of contract §5: the manifest's shape and the capabilities it
 * requires, the anchor against the journal's entry `seq`, each shard against its digest and shape, the shards as
 * one partition of a state this reader could have made, and the state's digest. `entry` is the entry the
 * authenticated chain has at `seq` (readJournal).
 */
export function verifySnapshot({ key, manifest, store, entry, scope }) {
  requireManifestShape(key, manifest);
  requireCapabilities(key, manifest.requires);
  requireAnchor({ key, manifest, entry, scope });
  const { items, requests, jobs, journal_time: journalTime } = familiesOf(listedShards(manifest, store));
  const { epoch, seq } = manifest;
  const state = { schema: 'catalog-state/1', scope, epoch, seq, journal_time: journalTime, items, requests, jobs };
  requireSupportedState(state);
  if (digestRecord(state) !== manifest.state) reject(`${key}: the state is not the one the manifest names`);
  return state;
}
