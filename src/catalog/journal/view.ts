// A process's view of one catalog journal: the state replayed from the store, kept as a cache of that replay
// (docs/contracts/media-catalog.md §5). The cache is only ever extended by entries read from the store.
//
// Trust in what was read (contract §5): journal entries are written once, so a reader trusts the entries it
// authenticated for a bounded time (`verifyAfterMs`, on a monotonic clock, from the start of the pass that
// authenticated them). A read or a commit attempt with an older cache first reads every kept entry again and checks
// its bytes against their digest; a younger cache checks the entry it ends at.
//
// Three rules make the stop on damage hold by construction:
// - One queue: every read, check, replay and commit of a reader runs alone, one after the other (`exclusive`), so
//   nothing in flight can extend the state or write while another part of the reader stops it.
// - One store: the reader reaches the store only through its GuardedStore, which stops the reader at the first sign
//   of damage from any operation and refuses every write once it is stopped; every check of a record that fails in
//   the reader goes through `fail` too. The first failure wins and is never cleared, for the life of the reader.
// - Knowledge only grows: that the reader saw `epoch.json` (also by writing it) and the digest it had, and the
//   digest of every entry it confirmed (authenticated by replay, written by it, or found by the read that settles a
//   write). A journal that ends before a confirmed entry, holds another entry where one was confirmed, or whose
//   `epoch.json` is gone is an integrity failure, never a shorter, other or new journal; and a writer never writes
//   at a confirmed sequence. The head of an epoch is reserved: the end is the first missing entry.
// A stopped reader gives the state after the last entry that still held; nothing outside this module sees the
// cached objects: reads get copies.
import type { Digest } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { CatalogIntegrityError } from '../rules/values.js';
import { type ChainEntry, readEpoch, readPrefix, readTail } from './chain.js';
import { GuardedStore } from './guarded-store.js';
import { EPOCH_KEY, entryKey } from './keys.js';
import { Replay } from './replay.js';
import { type KeptEntry, PrefixDamage, replayKept, verifyPrefix } from './trust.js';
import type { CatalogScope, CatalogState, EpochRecord } from './types.js';

/** What a read gives: a copy of the state, `epoch.json`, and an integrity failure that stopped the reader. */
export interface JournalView {
  state: CatalogState;
  /** `epoch.json` as read; null while the store has no journal. */
  epoch: EpochRecord | null;
  /** Why the reader stopped: reads give the last good state, writes are refused, for the life of the reader. */
  failure: CatalogIntegrityError | null;
}

/** The replay itself, lent to work that runs inside the reader's queue; never kept beyond it. */
export interface LiveJournal {
  replay: Replay;
  epoch: EpochRecord | null;
  failure: CatalogIntegrityError | null;
}

interface Cached {
  epochDigest: Digest;
  replay: Replay;
  /** Every entry the replay was built from, in order. */
  kept: KeptEntry[];
  /** When the pass that last authenticated every kept entry began (ms of the monotonic clock). */
  verifiedAt: number;
}

export interface ReaderOptions {
  /** How long the entries this reader authenticated are trusted before they are all checked again (ms; 0: never). */
  verifyAfterMs: number;
  /** A monotonic clock in ms (performance.now), for that interval only; replay reads none. */
  elapsed: () => number;
}

/** The entries to replay again for the last good state, when a damaged kept prefix stopped the reader. */
interface PendingPrefix {
  kept: readonly KeptEntry[];
  count: number;
}

function asFailure(error: unknown): CatalogIntegrityError {
  if (error instanceof CatalogIntegrityError) return error;
  throw error;
}

export class JournalReader {
  /** The guarded store: the only way to the store, for the reader and for its writers. */
  readonly store: GuardedStore;
  #cached: Cached | null = null;
  /** The replay the running operation builds: what a stop keeps when no other state is given. */
  #current: Replay | null = null;
  #failure: CatalogIntegrityError | null = null;
  #lastGood: Replay | null = null;
  #lastEpoch: EpochRecord | null = null;
  #pending: PendingPrefix | null = null;
  #sawMarker = false;
  /** The digest of the `epoch.json` this reader last read; a commit's last check holds it to the same bytes. */
  #markerDigest: Digest | null = null;
  /** The digest of every entry this reader confirmed, by sequence; and the highest such sequence. */
  readonly #confirmed = new Map<number, { epoch: string; digest: Digest }>();
  #highest = 0;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #scope: CatalogScope;
  readonly #options: ReaderOptions;

  constructor(store: Store, scope: CatalogScope, options: ReaderOptions) {
    this.store = new GuardedStore(store, this);
    this.#scope = structuredClone(scope);
    this.#options = options;
  }

  /** The failure that stopped this reader, or null. */
  get failure(): CatalogIntegrityError | null {
    return this.#failure;
  }

  /** Whether this reader knows a journal exists here: it read a valid `epoch.json`, or confirmed its own. */
  get sawMarker(): boolean {
    return this.#sawMarker;
  }

  /** Records that a valid `epoch.json` exists (a journal start that confirmed its own activation). */
  noteMarker(): void {
    this.#sawMarker = true;
  }

  /** The digest of the `epoch.json` this reader last read. */
  get markerDigest(): Digest | null {
    return this.#markerDigest;
  }

  /** Whether an entry at `seq` was confirmed: no writer of this reader may write there. */
  isConfirmed(seq: number): boolean {
    return this.#confirmed.has(seq);
  }

  /**
   * Records that the entry at `seq` exists with `digest` (written by this process, or found by the read that settles
   * a write). One confirmed before with another digest is damage, and stops the reader.
   */
  confirm(epoch: string, seq: number, digest: Digest): void {
    const known = this.#confirmed.get(seq);
    if (known && known.digest !== digest) {
      this.fail(new CatalogIntegrityError(`${entryKey(epoch, seq)} is not the entry this reader confirmed there`));
      return;
    }
    if (!known) this.#confirmed.set(seq, { epoch, digest });
    this.#highest = Math.max(this.#highest, seq);
  }

  /**
   * The one way the catalog reports an integrity failure: the reader stops first, for good, and keeps the state it
   * gives from then on (`lastGood`, or the replay being built, or a prefix to replay again). A later failure changes
   * nothing, except that a damaged prefix found earlier in the history lowers what is replayed again.
   */
  fail(failure: CatalogIntegrityError, lastGood?: Replay, pending?: PendingPrefix): CatalogIntegrityError {
    if (this.#failure === null) {
      this.#failure = failure;
      this.#lastGood = lastGood ?? this.#current ?? new Replay(this.#scope);
      this.#pending = pending ?? null;
    } else if (pending && (this.#pending === null || pending.count < this.#pending.count)) {
      // Damage found further back in the history than the state kept: the state before it is the last good one.
      this.#pending = pending;
    }
    this.#cached = null;
    return this.#failure;
  }

  /** The journal as a copy. Store errors throw; an integrity failure is part of the view, with the last good state. */
  read(): Promise<JournalView> {
    return this.inspect(({ replay, epoch, failure }) => ({ state: replay.toState(), epoch, failure }));
  }

  /** Brings the replay to the newest entry and runs `work` on it, alone in the reader's queue. */
  inspect<T>(work: (live: LiveJournal) => T): Promise<T> {
    return this.exclusive(async () => work(await this.current()));
  }

  /** Runs `work` alone: no read, check, replay or other commit of this reader runs until it ends. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** The journal brought to its newest entry; only from inside `exclusive`. */
  async current(): Promise<LiveJournal> {
    if (!this.#failure) await this.#read();
    if (this.#failure) return this.#stopped();
    if (!this.#cached) return { replay: new Replay(this.#scope), epoch: null, failure: null };
    return { replay: this.#cached.replay, epoch: this.#lastEpoch, failure: null };
  }

  /** The view of a stopped reader; a prefix still to replay is replayed now (a store error leaves it pending). */
  async #stopped(): Promise<LiveJournal> {
    if (this.#pending) {
      const { kept, count } = this.#pending;
      this.#lastGood = await replayKept(this.store, this.#scope, kept, count);
      this.#pending = null;
    }
    return { replay: this.#lastGood!, epoch: this.#lastEpoch, failure: this.#failure };
  }

  /** One pass over the store; any integrity failure on the way stops the reader (`fail`) and ends the pass. */
  async #read(): Promise<void> {
    const started = this.#options.elapsed();
    this.#current = this.#cached?.replay ?? null;
    let found;
    try {
      found = await readEpoch(this.store, this.#scope);
    } catch (error) {
      this.fail(asFailure(error));
      return;
    }
    if (found === null) return this.#withoutMarker();
    this.#sawMarker = true;
    this.#markerDigest = found.digest;
    this.#lastEpoch = found.epoch;
    let cached = this.#cached?.epochDigest === found.digest ? this.#cached : null;
    if (cached && !(await this.#tipHolds(cached))) return;
    const run = cached ?? { epochDigest: found.digest, replay: new Replay(this.#scope), kept: [], verifiedAt: started };
    this.#current = run.replay;
    const failure = (await this.#extend(run, found.epoch, cached !== null, started)) ?? this.#shorter(run);
    if (failure) this.fail(failure, run.replay);
    else if (!this.#failure) this.#cached = run;
  }

  /** No `epoch.json`: a new store, unless this reader knows a journal was there. */
  #withoutMarker(): void {
    if (!this.#sawMarker) {
      this.#cached = null;
      this.#current = null;
      this.#lastEpoch = null;
      return;
    }
    const read = this.#highest > 0 ? `, up to entry ${this.#highest}` : '';
    this.fail(new CatalogIntegrityError(`${EPOCH_KEY} is missing, but this reader read the journal${read}`));
  }

  /** A journal that ends before an entry this reader confirmed has lost entries. */
  #shorter(run: Cached): CatalogIntegrityError | null {
    if (run.replay.seq >= this.#highest) return null;
    const { seq } = run.replay;
    return new CatalogIntegrityError(
      `the journal ends at entry ${seq}, but this reader confirmed entry ${this.#highest}`,
    );
  }

  /** Notes an authenticated entry; one where an entry was confirmed must be that entry. */
  #note(found: ChainEntry): CatalogIntegrityError | null {
    const { epoch, seq } = found.entry;
    const known = this.#confirmed.get(seq);
    if (known && found.digest !== known.digest) {
      return new CatalogIntegrityError(`${entryKey(epoch, seq)} is not the entry this reader confirmed there`);
    }
    if (!known) this.#confirmed.set(seq, { epoch, digest: found.digest });
    this.#highest = Math.max(this.#highest, seq);
    return null;
  }

  /**
   * Whether the entry the cache ends at is stored as it was. Missing, other bytes, or damaged bytes are all
   * evidence against the authenticated history: the reader stops at the state before it.
   */
  async #tipHolds(cached: Cached): Promise<boolean> {
    const tip = cached.kept.at(-1)!;
    const before = { kept: cached.kept, count: cached.kept.length - 1 };
    let stored;
    try {
      stored = await this.store.read(tip.key);
    } catch (error) {
      this.fail(asFailure(error), undefined, before);
      return false;
    }
    if (stored?.digest === tip.digest) return true;
    const problem = stored === null ? 'is missing' : 'is not the entry the chain names';
    this.fail(new CatalogIntegrityError(`${tip.key} ${problem}`), undefined, before);
    return false;
  }

  /** Applies one authenticated entry, unless the reader stopped meanwhile. */
  #take(run: Cached, found: ChainEntry): CatalogIntegrityError | 'taken' | 'stopped' {
    if (this.#failure) return 'stopped';
    const changed = this.#note(found);
    if (changed) return changed;
    try {
      run.replay.apply(found.entry, found.digest);
    } catch (error) {
      return asFailure(error);
    }
    run.kept.push({ key: entryKey(found.entry.epoch, found.entry.seq), digest: found.digest });
    return 'taken';
  }

  /** Reads the chain into `run` (from entry 1, or after the cached tip) until an entry is missing. */
  async #extend(run: Cached, epoch: EpochRecord, warm: boolean, started: number) {
    let failure: CatalogIntegrityError | null = null;
    const take = (found: ChainEntry): boolean => {
      const taken = this.#take(run, found);
      if (taken instanceof CatalogIntegrityError) failure = taken;
      return taken === 'taken';
    };
    try {
      if (warm && this.#stale(run, started)) await this.#verify(run, started);
      if (!warm) for (const found of await readPrefix(this.store, epoch)) if (!take(found)) return failure;
      await readTail(this.store, epoch.epoch, { seq: run.replay.seq, digest: run.replay.last! }, take);
    } catch (error) {
      failure ??= asFailure(error);
    }
    return failure;
  }

  /** Checks every kept entry; the first damage found stops the reader at once, the earliest one sets its state. */
  async #verify(run: Cached, started: number): Promise<void> {
    const onDamage = (damage: PrefixDamage) => this.fail(damage, undefined, { kept: run.kept, count: damage.index });
    await verifyPrefix(this.store, run.kept, onDamage);
    run.verifiedAt = started;
  }

  /** Whether the cache's trust ran out: always with an interval of zero. */
  #stale(run: Cached, now: number): boolean {
    const { verifyAfterMs } = this.#options;
    return verifyAfterMs === 0 || now - run.verifiedAt >= verifyAfterMs;
  }
}
