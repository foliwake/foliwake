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
import { type Limiter, NO_TURN } from './scope.js';
import { type Classified, classify, entryCheck } from './stored.js';
import type { CatalogEntry, CatalogScope, RootRecord } from './types.js';

/** How many keys of an older epoch are read at once, below the entry the walk needs next. */
export const OLDER_BATCH = 32;
/** How many reads of a known range are scheduled ahead of the one the walk needs next. */
const READ_AHEAD = 64;

export interface WalkContext {
  store: Store;
  scope: CatalogScope;
  clock: Clock;
  limiter: Limiter;
  deadline: number;
  /** Told of every valid entry read, before the walk decides whether it is on the chain. */
  onRead?: (epoch: string, seq: number, digest: Digest) => void;
  /** The batch size of an older epoch; OLDER_BATCH by default (measurements compare others). */
  olderBatch?: number;
}

/** An entry of the chain as it was read: the record and the digest of its bytes. */
export interface ChainEntry {
  entry: CatalogEntry;
  digest: Digest;
}

type EntryRead = Classified<CatalogEntry>;

/**
 * One walk: once it stopped, reads still waiting for their turn are dropped unsent, and reads in flight are
 * abandoned, so their turns go to the next reader at once.
 */
class Run {
  readonly #stop = new AbortController();

  constructor(readonly context: WalkContext) {}

  get stopped(): boolean {
    return this.#stop.signal.aborted;
  }

  get signal(): AbortSignal {
    return this.#stop.signal;
  }

  stop(): void {
    this.#stop.abort();
  }
}

const DROPPED: EntryRead = { kind: 'unknown', reason: 'dropped: the walk stopped' };
const NO_SLOT: EntryRead = { kind: 'unknown', reason: 'no read of the scope was free before the deadline' };

/** Reads and classifies the entry at `epoch`, `seq`, through the scope's limit; never rejects. */
export async function readEntry(context: WalkContext, epoch: string, seq: number, run?: Run): Promise<EntryRead> {
  const key = entryKey(epoch, seq);
  const read = async (): Promise<EntryRead> => {
    if (run?.stopped) return DROPPED;
    const outcome = await getWithin(context.store, context.clock, context.deadline, key, run?.signal);
    const found = classify(outcome, key, entryCheck(context.scope, epoch, seq));
    if (found.kind === 'valid') context.onRead?.(epoch, seq, found.digest);
    return found;
  };
  const found = await context.limiter.run(read, context.clock, context.deadline);
  return found === NO_TURN ? NO_SLOT : found;
}

/**
 * The reads of `count` keys under `epoch`, from `first` in steps of `step`, taken in that order. At most `ahead`
 * are scheduled beyond the one taken last, so a range of any length costs a bounded number of pending reads, and a
 * walk that stops early leaves almost nothing unsent behind it.
 */
export class Prefetch {
  readonly #pending: Promise<EntryRead>[] = [];
  #next: number;
  #left: number;

  constructor(
    private readonly run: Run,
    private readonly epoch: string,
    first: number,
    private readonly step: 1 | -1,
    count: number,
    private readonly ahead = READ_AHEAD,
  ) {
    this.#next = first;
    this.#left = count;
    this.#fill();
  }

  /** The next read in order, scheduling another behind it. */
  take(): Promise<EntryRead> {
    const read = this.#pending.shift() ?? Promise.resolve(DROPPED);
    this.#fill();
    return read;
  }

  /** Drops the reads not yet sent, and abandons those in flight. */
  stop(): void {
    this.run.stop();
  }

  #fill(): void {
    while (this.#pending.length < this.ahead && this.#left > 0 && !this.run.stopped) {
      this.#pending.push(readEntry(this.run.context, this.epoch, this.#next, this.run));
      this.#next += this.step;
      this.#left -= 1;
    }
  }
}

/** The reads of `count` keys under `epoch` upwards from `first`, for a catch-up. */
export function readUpwards(context: WalkContext, epoch: string, first: number, count: number): Prefetch {
  return new Prefetch(new Run(context), epoch, first, 1, count);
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
  const reads = new Prefetch(run, root.epoch, root.tip.seq, -1, root.tip.seq - root.opening.seq + 1);
  let expected: unknown = root.tip.entry;
  for (let seq = root.tip.seq; seq >= root.opening.seq; seq -= 1) {
    const found = requireNeeded(await reads.take(), root.epoch, seq, expected);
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

/**
 * One batch of an older epoch, read at once and walked newest first. An opening moves the walk to its previous
 * epoch, and what the batch read below it is off the chain and dropped. Returns where the walk goes on.
 */
async function olderBatch(run: Run, at: Position, seen: Set<string>, out: ChainEntry[]): Promise<Position | null> {
  const size = Math.min(run.context.olderBatch ?? OLDER_BATCH, at.seq);
  const batch = new Run(run.context);
  const reads = new Prefetch(batch, at.epoch, at.seq, -1, size, size);
  let expected = at.expected;
  try {
    for (let seq = at.seq; seq > at.seq - size; seq -= 1) {
      const found = requireNeeded(await reads.take(), at.epoch, seq, expected);
      out.push(found);
      expected = found.entry.prev;
      if (!isOpening(found.entry)) continue;
      if (seen.has(found.entry.epoch)) throw evidence(`epoch ${shown(found.entry.epoch)} opens twice in one chain`);
      seen.add(found.entry.epoch);
      const previous = previousOf(found.entry);
      return previous === null ? null : { epoch: previous, seq: seq - 1, expected };
    }
  } finally {
    batch.stop();
  }
  const next = at.seq - size;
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
  const run = new Run(context);
  const newestFirst: ChainEntry[] = [];
  try {
    await currentEpoch(run, root, newestFirst);
    const opening = newestFirst.at(-1)!;
    requireOpening(root, opening);
    const seen = new Set([root.epoch]);
    let at = belowOpening(root, opening);
    while (at !== null) at = await olderBatch(run, at, seen, newestFirst);
  } finally {
    run.stop();
  }
  if (newestFirst.at(-1)!.entry.seq !== 1) throw evidence('the chain does not reach entry 1');
  return newestFirst.reverse();
}
