// Which entries of a store are the journal (docs/contracts/media-catalog.md §2.2): the authoritative chain, found
// backwards from `epoch.json` to entry 1, then forwards under the current epoch until an entry is missing. Keys
// under a closed epoch above its boundary, and epochs the chain does not name, are never read. The walk to entry 1
// is what proves that every epoch appears once; no shortcut skips it (snapshots are reserved, contract §5).
import type { Digest } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { isOpening } from '../rules/entry-shape.js';
import { CatalogIntegrityError, isEpochId, isObject, shown } from '../rules/values.js';
import { EPOCH_KEY, entryKey, headKey } from './keys.js';
import { checkEpochRecord, checkHead } from './markers.js';
import { readStored } from './stored.js';
import type { CatalogEntry, CatalogScope, EpochRecord } from './types.js';

type Reader = Pick<Store, 'get'>;

/** An entry of the chain as it was read: the record (checked later by replay) and the digest of its bytes. */
export interface ChainEntry {
  entry: CatalogEntry;
  digest: Digest;
}

/** What a reader found: the epoch record, the head it read, and the entries in order, each authenticated. */
export interface Chain {
  epoch: EpochRecord;
  epochDigest: Digest;
  entries: ChainEntry[];
}

function fail(problem: string): never {
  throw new CatalogIntegrityError(problem);
}

/** An entry read at the key of `epoch` and `seq` must say that epoch and that sequence (contract §2.2). */
function requireStoredAt(record: unknown, epoch: string, seq: number): asserts record is CatalogEntry {
  const key = entryKey(epoch, seq);
  if (!isObject(record) || !Array.isArray(record.changes)) fail(`${key} is not an entry`);
  if (record.epoch !== epoch || record.seq !== seq) {
    fail(`${key} holds entry ${shown(record.seq)} of ${shown(record.epoch)}: stored under another key`);
  }
}

/** The entry at the key of `epoch` and `seq`, whose digest must be `digest`. */
async function entryAt(store: Reader, epoch: string, seq: number, digest: unknown): Promise<ChainEntry> {
  const stored = await readStored(store, entryKey(epoch, seq));
  if (stored === null) fail(`${entryKey(epoch, seq)} is missing`);
  if (stored.digest !== digest) fail(`${entryKey(epoch, seq)} is not the entry the chain names`);
  requireStoredAt(stored.record, epoch, seq);
  return { entry: stored.record, digest: stored.digest };
}

/** The epoch an opening names before it, checked before it is used to build any key; `null` only at entry 1. */
function previousOf(opening: CatalogEntry, seq: number): string | null {
  const previous = (opening.changes[0] as { previous?: unknown }).previous;
  const named = previous === null || isEpochId(previous);
  if (!named) fail(`${entryKey(opening.epoch, seq)}: epoch.open names no epoch before it`);
  if (previous === null && seq !== 1) fail(`${entryKey(opening.epoch, seq)}: only entry 1 opens the first epoch`);
  return previous as string | null;
}

/**
 * The entries before an opening, back to entry 1, in order: each is read under the epoch the chain is in at that
 * point, checked against the `prev` of the entry after it and against its key; an opening moves the walk to its
 * `previous`, and an epoch that opens twice stops it.
 */
async function ancestryBefore(store: Reader, opening: CatalogEntry, seen: Set<string>): Promise<ChainEntry[]> {
  const older: ChainEntry[] = [];
  let epoch = previousOf(opening, opening.seq);
  let expected: unknown = opening.prev;
  for (let seq = opening.seq - 1; seq >= 1; seq -= 1) {
    const found = await entryAt(store, epoch!, seq, expected);
    older.push(found);
    expected = found.entry.prev;
    if (!isOpening(found.entry)) continue;
    if (seen.has(found.entry.epoch)) fail(`epoch ${shown(found.entry.epoch)} opens twice in one chain`);
    seen.add(found.entry.epoch);
    epoch = previousOf(found.entry, seq);
  }
  return older.reverse();
}

/**
 * The entries of the current epoch after `last` (seq and digest), until the first sequence that is not there. Only
 * `epoch.json` activates an epoch, so an opening here (of the same or of any other epoch) is an integrity failure.
 * `sink` receives each entry as soon as it is authenticated, so a failure further on keeps what came before it;
 * when it answers false, nothing after that entry is read.
 */
export async function readTail(
  store: Reader,
  epoch: string,
  last: { seq: number; digest: Digest },
  sink: (found: ChainEntry) => boolean | void,
): Promise<void> {
  let expected = last.digest;
  for (let seq = last.seq + 1; ; seq += 1) {
    const stored = await readStored(store, entryKey(epoch, seq));
    if (stored === null) return;
    requireStoredAt(stored.record, epoch, seq);
    if (stored.record.prev !== expected) fail(`${entryKey(epoch, seq)}: prev is not the entry before it`);
    const opens = stored.record.changes.some((change: unknown) => isObject(change) && change.op === 'epoch.open');
    if (opens) fail(`${entryKey(epoch, seq)}: an opening that epoch.json does not activate`);
    if (sink({ entry: stored.record, digest: stored.digest }) === false) return;
    expected = stored.digest;
  }
}

/** `epoch.json` of this scope, checked; null when the store has no journal yet. */
export async function readEpoch(store: Reader, scope: CatalogScope) {
  const stored = await readStored(store, EPOCH_KEY);
  if (stored === null) return null;
  return { epoch: checkEpochRecord(stored.record, scope), digest: stored.digest, token: stored.token };
}

/** A head as stored: absent, or present with whatever record it holds (a stored `null` is present). */
export type StoredHead = { present: false } | { present: true; record: unknown };

/** The head of `epoch` as stored, unchecked. Read before the tail, so it never runs ahead of it. */
export async function readHead(store: Reader, epoch: string): Promise<StoredHead> {
  const stored = await readStored(store, headKey(epoch));
  return stored === null ? { present: false } : { present: true, record: stored.record };
}

/** The opening `epoch.json` names, and the chain before it, back to entry 1. */
export async function readPrefix(store: Reader, epoch: EpochRecord): Promise<ChainEntry[]> {
  const opening = await entryAt(store, epoch.epoch, epoch.opening.seq, epoch.opening.entry);
  if (!isOpening(opening.entry)) fail(`${EPOCH_KEY} names no opening of its epoch`);
  const open = opening.entry.changes[0] as { previous?: unknown };
  if (open.previous !== epoch.previous) fail(`${EPOCH_KEY}: previous is not the opening's`);
  const older = await ancestryBefore(store, opening.entry, new Set([epoch.epoch]));
  return [...older, opening];
}

/** The sequence and digest of the last entry of a chain that holds at least its opening. */
export function lastOf(entries: ChainEntry[]): { seq: number; digest: Digest } {
  const last = entries.at(-1)!;
  return { seq: last.entry.seq, digest: last.digest };
}

/** The authoritative journal of a store, in order, from entry 1; any integrity failure throws (contract §2.2). */
export async function readJournal(store: Reader, scope: CatalogScope): Promise<Chain> {
  const found = await readEpoch(store, scope);
  if (found === null) fail(`${EPOCH_KEY} is missing`);
  const head = await readHead(store, found.epoch.epoch);
  const entries = await readPrefix(store, found.epoch);
  await readTail(store, found.epoch.epoch, lastOf(entries), (next) => {
    entries.push(next);
  });
  checkHead(head, found.epoch.epoch, found.epoch.opening.seq, entries.at(-1)!.entry.seq);
  return { epoch: found.epoch, epochDigest: found.digest, entries };
}
