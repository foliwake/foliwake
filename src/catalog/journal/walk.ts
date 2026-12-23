// The chain walk of a cold replay (docs/contracts/media-catalog.md §2.3): from the root's tip back to entry 1. The
// current epoch's range is known and read whole; an older epoch is read in speculative batches below the entry its
// successor's opening names. Results are classified as they arrive, but only a key the walk proves to be on the chain
// counts: whatever an off-chain key holds, a key below an older epoch's opening included, is ignored.
import type { Digest } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { isOpening } from '../rules/entry-shape.js';
import { isEpochId, shown } from '../rules/values.js';
import type { Clock } from './clock.js';
import { evidence, storeUnsupported, unknownRead } from './halt.js';
import { getWithin } from './io.js';
import { entryKey } from './keys.js';
import type { Limiter } from './scope.js';
import { type Classified, classify, entryCheck } from './stored.js';
import type { CatalogEntry, CatalogScope, RootRecord } from './types.js';

/** How many keys of an older epoch are read at once, below the entry the walk needs next. */
export const OLDER_BATCH = 32;

export interface WalkContext {
  store: Store;
  scope: CatalogScope;
  clock: Clock;
  limiter: Limiter;
  deadline: number;
}

/** An entry of the chain as it was read: the record and the digest of its bytes. */
export interface ChainEntry {
  entry: CatalogEntry;
  digest: Digest;
}

type EntryRead = Classified<CatalogEntry>;

/** One walk: once it stopped, reads still waiting for their turn are dropped unsent. */
interface Run {
  context: WalkContext;
  stopped: boolean;
}

const DROPPED: EntryRead = { kind: 'unknown', reason: 'dropped: the walk stopped' };

/** Reads and classifies the entry at `epoch`, `seq`, through the scope's limit; never rejects. */
export async function readEntry(context: WalkContext, epoch: string, seq: number, run?: Run): Promise<EntryRead> {
  const key = entryKey(epoch, seq);
  return context.limiter.run(async () => {
    if (run?.stopped) return DROPPED;
    const outcome = await getWithin(context.store, context.clock, context.deadline, key);
    return classify(outcome, key, entryCheck(context.scope, epoch, seq));
  });
}

/** Starts the reads of `seqs` under `epoch` at once. */
function readAll(run: Run, epoch: string, seqs: number[]): Promise<EntryRead>[] {
  return seqs.map((seq) => readEntry(run.context, epoch, seq, run));
}

/** Starts the reads of `seqs` under `epoch` at once; `stop()` drops those not yet sent. */
export function readRange(context: WalkContext, epoch: string, seqs: number[]) {
  const run: Run = { context, stopped: false };
  return { reads: readAll(run, epoch, seqs), stop: () => (run.stopped = true) };
}

/** The entry a walk needs at `epoch`, `seq`, with the digest the chain names; anything else stops the walk. */
export function requireNeeded(found: EntryRead, epoch: string, seq: number, digest: unknown): ChainEntry {
  const key = entryKey(epoch, seq);
  if (found.kind === 'unknown') throw unknownRead(found.reason);
  if (found.kind === 'unsupported') throw storeUnsupported(found.reason);
  if (found.kind === 'missing') throw evidence(`${key}, which the chain names, is missing`);
  if (found.kind === 'damaged') throw evidence(found.reason);
  if (found.digest !== digest) throw evidence(`${key} is not the entry the chain names`);
  return { entry: found.value, digest: found.digest };
}

/** The epoch an opening names before it, checked before any key is built from it; `null` only at entry 1. */
function previousOf(opening: CatalogEntry): string | null {
  const previous = (opening.changes[0] as { previous?: unknown }).previous;
  const where = entryKey(opening.epoch, opening.seq);
  if (previous !== null && !isEpochId(previous)) throw evidence(`${where}: epoch.open names no epoch before it`);
  if (previous === null && opening.seq !== 1) throw evidence(`${where}: only entry 1 opens the first epoch`);
  return previous;
}

/** The current epoch's entries, tip to opening, each the one the entry after it names. */
async function currentEpoch(run: Run, root: RootRecord, out: ChainEntry[]): Promise<void> {
  const seqs: number[] = [];
  for (let seq = root.tip.seq; seq >= root.opening.seq; seq -= 1) seqs.push(seq);
  const reads = readAll(run, root.epoch, seqs);
  let expected: unknown = root.tip.entry;
  for (const [index, seq] of seqs.entries()) {
    const found = requireNeeded(await reads[index]!, root.epoch, seq, expected);
    out.push(found);
    expected = found.entry.prev;
  }
}

/** The root's opening rules that need the chain: its digest, an `epoch.open` of the root's previous epoch. */
function requireOpening(root: RootRecord, opening: ChainEntry): void {
  const where = entryKey(root.epoch, root.opening.seq);
  if (opening.digest !== root.opening.entry) throw evidence(`${where} is not the opening the root names`);
  if (!isOpening(opening.entry)) throw evidence(`${where}, which the root names as its opening, opens no epoch`);
  const open = opening.entry.changes[0] as { previous?: unknown; last_seq?: unknown; last_entry?: unknown };
  if (open.previous !== root.previous) throw evidence(`${where}: previous is not the root's`);
  if (open.last_seq !== root.opening.seq - 1) throw evidence(`${where}: last_seq is not the entry before it`);
  if (open.last_entry !== opening.entry.prev) throw evidence(`${where}: last_entry is not the entry before it`);
}

/** Where the walk is in the older epochs: the epoch, the next sequence and the digest the chain names for it. */
interface Position {
  epoch: string;
  seq: number;
  expected: unknown;
}

/** The sequences of one batch: `from` and the ones below it, never below 1. */
function batchBelow(from: number): number[] {
  const seqs: number[] = [];
  for (let seq = from; seq >= Math.max(1, from - OLDER_BATCH + 1); seq -= 1) seqs.push(seq);
  return seqs;
}

/**
 * One batch of an older epoch, read at once and walked newest first. An opening moves the walk to its previous
 * epoch, and what the batch read below it is off the chain and dropped. Returns where the walk goes on.
 */
async function olderBatch(run: Run, at: Position, seen: Set<string>, out: ChainEntry[]): Promise<Position | null> {
  const seqs = batchBelow(at.seq);
  const reads = readAll(run, at.epoch, seqs);
  let expected = at.expected;
  for (const [index, seq] of seqs.entries()) {
    const found = requireNeeded(await reads[index]!, at.epoch, seq, expected);
    out.push(found);
    expected = found.entry.prev;
    if (!isOpening(found.entry)) continue;
    if (seen.has(found.entry.epoch)) throw evidence(`epoch ${shown(found.entry.epoch)} opens twice in one chain`);
    seen.add(found.entry.epoch);
    const previous = previousOf(found.entry);
    return previous === null ? null : { epoch: previous, seq: seq - 1, expected };
  }
  const next = seqs.at(-1)! - 1;
  return next >= 1 ? { epoch: at.epoch, seq: next, expected } : null;
}

/** Where the walk goes after the current epoch's opening: the epoch before it, or nowhere at entry 1. */
function belowOpening(root: RootRecord, opening: ChainEntry): Position | null {
  const previous = previousOf(opening.entry);
  return previous === null ? null : { epoch: previous, seq: root.opening.seq - 1, expected: opening.entry.prev };
}

/**
 * The authenticated chain of a supported root, entry 1 first: the current epoch from its tip to its opening, which
 * must be the one the root names, then each older epoch back to entry 1. Evidence, an unknown read and an unsupported
 * store stop it (halt.ts); reads not yet sent are dropped.
 */
export async function walkChain(context: WalkContext, root: RootRecord): Promise<ChainEntry[]> {
  const run: Run = { context, stopped: false };
  const newestFirst: ChainEntry[] = [];
  try {
    await currentEpoch(run, root, newestFirst);
    const opening = newestFirst.at(-1)!;
    requireOpening(root, opening);
    const seen = new Set([root.epoch]);
    let at = belowOpening(root, opening);
    while (at !== null) at = await olderBatch(run, at, seen, newestFirst);
  } finally {
    run.stopped = true;
  }
  if (newestFirst.at(-1)!.entry.seq !== 1) throw evidence('the chain does not reach entry 1');
  return newestFirst.reverse();
}
