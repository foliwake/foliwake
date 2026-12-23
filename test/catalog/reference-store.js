// Reading a catalog journal from a store, by the reference rules (docs/contracts/media-catalog.md §2): which entries
// are the journal (epochs and their boundaries, the head hint). The chain is always walked to entry 1; snapshots are
// reserved (contract §5), so nothing stands in for a full replay.
// A store here is a Map from key to record; the engine's readers replace this, the vectors hold both to one result.
import { IntegrityError, digestOf, isEpochId, isOpening, shown } from './reference-entry.js';

export const EPOCH_KEY = 'catalog/v1/epoch.json';

const sequenceKey = (seq) => String(seq).padStart(12, '0');

export const entryKey = (epoch, seq) => `catalog/v1/journal/${epoch}/${sequenceKey(seq)}.json`;
export const headKey = (epoch) => `catalog/v1/journal/${epoch}/head.json`;

const sameRecord = (a, b, what) => digestOf(a, what) === digestOf(b, what);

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
    fail(`${key} holds entry ${shown(entry.seq)} of ${shown(entry.epoch)}: stored under another key`);
}

/** The entry at the key of `epoch` and `seq`, whose digest must be `digest`; anything else is an integrity failure. */
function entryAt(store, epoch, seq, digest) {
  const entry = store.get(entryKey(epoch, seq));
  if (entry === undefined) fail(`${entryKey(epoch, seq)} is missing`);
  if (digestOf(entry, entryKey(epoch, seq)) !== digest)
    fail(`${entryKey(epoch, seq)} is not the entry the chain names`);
  requireStoredAt(entry, epoch, seq);
  return entry;
}

const isEpochOrNull = (value) => value === null || isEpochId(value);
const sameKeys = (value, keys) => isObject(value) && Object.keys(value).sort().join() === [...keys].sort().join();
const EPOCH_RECORD_KEYS = ['epoch', 'generation', 'opening', 'previous', 'schema', 'scope'];
const HEAD_KEYS = ['epoch', 'schema', 'seq', 'snapshot'];

/** `catalog/v1/epoch.json`: the one epoch that is the truth, and where its opening entry is (contract §2.2). */
function readEpochRecord(store, scope) {
  const record = store.get(EPOCH_KEY);
  if (record === undefined) fail(`${EPOCH_KEY} is missing`);
  if (!isObject(record) || record.schema !== 'catalog-epoch/1') fail(`${EPOCH_KEY}: unknown schema`);
  if (!sameKeys(record, EPOCH_RECORD_KEYS)) fail(`${EPOCH_KEY}: other fields than those of catalog-epoch/1`);
  if (!isObject(record.scope)) fail(`${EPOCH_KEY}: no scope`);
  if (!sameRecord(record.scope, scope, EPOCH_KEY)) fail(`${EPOCH_KEY}: another scope`);
  const { epoch, previous, generation, opening } = record;
  if (!isEpochId(epoch) || !isEpochOrNull(previous) || !isSeq(generation)) fail(`${EPOCH_KEY}: bad fields`);
  if (!sameKeys(opening, ['entry', 'seq']) || !isSeq(opening.seq) || typeof opening.entry !== 'string') {
    fail(`${EPOCH_KEY}: opening is not {seq, entry}`);
  }
  return record;
}

/** The epoch an opening names before it, checked before it is used to build any key; `null` only at entry 1. */
function previousOf(opening, seq) {
  const { previous } = opening.changes[0];
  if (!isEpochOrNull(previous)) fail(`${entryKey(opening.epoch, seq)}: epoch.open names no epoch before it`);
  if (previous === null && seq !== 1) fail(`${entryKey(opening.epoch, seq)}: only entry 1 opens the first epoch`);
  return previous;
}

/**
 * The entries before an opening, newest first, back to entry 1: each is read under the epoch the chain is in at
 * that point, checked against the `prev` of the entry after it and against its key, and an opening moves the walk
 * to its `previous`. So a key under a closed epoch above its boundary, and an epoch outside the chain, are never
 * read.
 */
function ancestryBefore(store, opening, epochsSeen) {
  const older = [];
  let epoch = previousOf(opening, opening.seq);
  let expected = opening.prev;
  for (let seq = opening.seq - 1; seq >= 1; seq -= 1) {
    const entry = entryAt(store, epoch, seq, expected);
    older.push(entry);
    expected = entry.prev;
    if (!isOpening(entry)) continue;
    if (epochsSeen.has(entry.epoch)) fail(`epoch ${shown(entry.epoch)} opens twice in one chain`);
    epochsSeen.add(entry.epoch);
    epoch = previousOf(entry, seq);
  }
  return older.reverse();
}

/**
 * The entries of the current epoch after its opening, until the first sequence that is not there. Only
 * `epoch.json` activates an epoch, so an opening here (of the same or of any other epoch) is an integrity failure.
 */
function currentAfter(store, opening) {
  const newer = [];
  let expected = digestOf(opening, EPOCH_KEY);
  for (let seq = opening.seq + 1; store.has(entryKey(opening.epoch, seq)); seq += 1) {
    const entry = store.get(entryKey(opening.epoch, seq));
    requireStoredAt(entry, opening.epoch, seq);
    if (entry.prev !== expected) fail(`${entryKey(opening.epoch, seq)}: prev is not the entry before it`);
    if (entry.changes.some((change) => change?.op === 'epoch.open')) {
      fail(`${entryKey(opening.epoch, seq)}: an opening that epoch.json does not activate`);
    }
    newer.push(entry);
    expected = digestOf(entry, entryKey(opening.epoch, seq));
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
  if (!sameKeys(head, HEAD_KEYS)) fail(`${key}: other fields than those of catalog-head/1`);
  if (head.epoch !== epoch) fail(`${key} names the epoch ${shown(head.epoch)}`);
  if (!isSeq(head.seq)) fail(`${key}: seq is not a sequence`);
  if (head.seq > last) fail(`${key} names entry ${head.seq}, after the last`);
  if (head.seq < first) fail(`${key} names entry ${head.seq}, before the opening of its epoch`);
  if (head.snapshot !== null) fail(`${key}: snapshot is reserved and must be null`);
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
