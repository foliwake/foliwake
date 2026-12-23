// A process's view of one catalog journal: the state replayed from the store, kept as a cache of that replay
// (docs/contracts/media-catalog.md §5). The cache is only ever extended by entries read from the store.
//
// Trust in what was read (contract §5): journal entries are written once, so a reader trusts the entries it
// authenticated for a bounded time (`verifyAfterMs`, on a monotonic clock, from the start of the pass that
// authenticated them). A read or a commit attempt with an older cache first reads every kept entry again and checks
// its bytes against their digest; a younger cache checks only the entry it ends at. Zero checks every time.
//
// What the reader knows only grows, for the life of the reader: that it saw `epoch.json`, and the longest chain it
// authenticated, entry by entry, also in a replay that failed later on. And an integrity failure stops it for good:
// every detection, wherever it happens (reading, replay, a check of the kept prefix or its last entry, the read that
// settles a write, the last check of a commit, starting a journal), goes through `fail`, which stops the reader
// before anything else; from then on every read gives the state after the last entry that still held, and every
// write is refused (writers look at `failure` right before each write), until the process opens the catalog
// again. So a gap it found is never taken for the place of the next entry, a lost `epoch.json` never for a new
// store, and a damaged journal is never written to. Nothing outside this module sees the cached objects: reads get
// copies, and work on the replay runs inside the reader's queue.
import type { Digest } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { CatalogIntegrityError } from '../rules/values.js';
import { type ChainEntry, type StoredHead, readEpoch, readHead, readPrefix, readTail } from './chain.js';
import { EPOCH_KEY, entryKey } from './keys.js';
import { checkHead } from './markers.js';
import { Replay } from './replay.js';
import { readStored } from './stored.js';
import { type KeptEntry, PrefixDamage, replayKept, verifyPrefix } from './trust.js';
import type { CatalogScope, CatalogState, EpochRecord } from './types.js';

/** What a read gives: a copy of the state, `epoch.json`, and an integrity failure that stopped the replay. */
export interface JournalView {
  state: CatalogState;
  /** `epoch.json` as read; null while the store has no journal. */
  epoch: EpochRecord | null;
  /** Why the replay stopped: reads give the last good state, writes are refused, for the life of the reader. */
  failure: CatalogIntegrityError | null;
}

/** The replay itself, lent to work that runs inside the reader's queue (`inspect`); never kept beyond it. */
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

function asFailure(error: unknown): CatalogIntegrityError {
  if (error instanceof CatalogIntegrityError) return error;
  throw error;
}

/** The entries to replay again for the last good state, when a damaged kept prefix stopped the reader. */
interface PendingPrefix {
  kept: readonly KeptEntry[];
  count: number;
}

export class JournalReader {
  #cached: Cached | null = null;
  /** The integrity failure that stopped this reader; set once, never cleared (contract §5). */
  #failure: CatalogIntegrityError | null = null;
  /** The state a stopped reader gives, its `epoch.json`, and the prefix still to replay for it, if any. */
  #lastGood: Replay | null = null;
  #lastEpoch: EpochRecord | null = null;
  #pending: PendingPrefix | null = null;
  /** Whether this reader read a valid `epoch.json`, and the longest chain it authenticated (epoch and entry). */
  #sawMarker = false;
  #seen: { epoch: string; seq: number } | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #store: Pick<Store, 'get'>;
  readonly #scope: CatalogScope;
  readonly #options: ReaderOptions;

  constructor(store: Pick<Store, 'get'>, scope: CatalogScope, options: ReaderOptions) {
    this.#store = store;
    this.#scope = structuredClone(scope);
    this.#options = options;
  }

  /** The failure that stopped this reader, or null. A writer checks it right before every write to the store. */
  get failure(): CatalogIntegrityError | null {
    return this.#failure;
  }

  /** Whether this reader has read a valid `epoch.json`: a journal exists, so none may be started. */
  get sawMarker(): boolean {
    return this.#sawMarker;
  }

  /**
   * The one way any part of the catalog reports an integrity failure: the reader stops first, for good, and keeps
   * the state it gives from then on (`lastGood`, or the cached replay, or a prefix to replay again). A second
   * failure changes nothing. Returns the failure that stopped the reader.
   */
  fail(failure: CatalogIntegrityError, lastGood?: Replay, pending?: PendingPrefix): CatalogIntegrityError {
    if (this.#failure === null) {
      this.#failure = failure;
      this.#lastGood = lastGood ?? this.#cached?.replay ?? new Replay(this.#scope);
      this.#pending = pending ?? null;
    }
    this.#cached = null;
    return this.#failure;
  }

  /** The journal as a copy. Store errors throw; an integrity failure is part of the view, with the last good state. */
  read(): Promise<JournalView> {
    return this.inspect(({ replay, epoch, failure }) => ({ state: replay.toState(), epoch, failure }));
  }

  /**
   * Brings the replay to the newest entry and runs `work` on it, alone: no other read of this reader changes the
   * replay meanwhile. A cache older than `verifyAfterMs` is first checked entry by entry against the store.
   */
  inspect<T>(work: (live: LiveJournal) => T): Promise<T> {
    const run = this.#queue.then(async () => work(this.#failure ? await this.#stopped() : await this.#read()));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** The view of a stopped reader; a prefix still to replay is replayed now (a store error leaves it pending). */
  async #stopped(): Promise<LiveJournal> {
    if (this.#pending) {
      const { kept, count } = this.#pending;
      this.#lastGood = await replayKept(this.#store, this.#scope, kept, count);
      this.#pending = null;
    }
    return { replay: this.#lastGood!, epoch: this.#lastEpoch, failure: this.#failure };
  }

  async #read(): Promise<LiveJournal> {
    const started = this.#options.elapsed();
    let found;
    try {
      found = await readEpoch(this.#store, this.#scope);
    } catch (error) {
      this.fail(asFailure(error));
      return this.#stopped();
    }
    if (found === null) return this.#withoutMarker();
    this.#sawMarker = true;
    this.#lastEpoch = found.epoch;
    let cached = this.#cached?.epochDigest === found.digest ? this.#cached : null;
    if (cached) {
      const tip = await this.#tipProblem(cached);
      if (tip) {
        this.fail(tip, undefined, { kept: cached.kept, count: cached.kept.length - 1 });
        return this.#stopped();
      }
    }
    const fresh = { epochDigest: found.digest, replay: new Replay(this.#scope), kept: [], verifiedAt: started };
    const run = cached ?? fresh;
    const failure = (await this.#extend(run, found.epoch, cached !== null, started)) ?? this.#shorter(run);
    if (!failure) {
      this.#cached = run;
      return { replay: run.replay, epoch: found.epoch, failure: null };
    }
    const pending = failure instanceof PrefixDamage ? { kept: run.kept, count: failure.index } : undefined;
    this.fail(failure, run.replay, pending);
    return this.#stopped();
  }

  /** No `epoch.json`: a new store, unless this reader read one there before. */
  async #withoutMarker(): Promise<LiveJournal> {
    const vanished = this.#vanished();
    if (vanished) {
      this.fail(vanished);
      return this.#stopped();
    }
    this.#cached = null;
    return { replay: new Replay(this.#scope), epoch: null, failure: null };
  }

  /** A store without `epoch.json` is new, unless this reader read one there before. */
  #vanished(): CatalogIntegrityError | null {
    if (!this.#sawMarker) return null;
    const read = this.#seen ? `, up to entry ${this.#seen.seq} of epoch ${this.#seen.epoch}` : '';
    return new CatalogIntegrityError(`${EPOCH_KEY} is missing, but this reader read the journal${read}`);
  }

  /** A journal that ends before the longest chain this reader authenticated has lost entries. */
  #shorter(run: Cached): CatalogIntegrityError | null {
    if (this.#seen === null || run.replay.seq >= this.#seen.seq) return null;
    const { seq } = run.replay;
    return new CatalogIntegrityError(
      `the journal ends at entry ${seq}, but this reader authenticated entry ${this.#seen.seq}`,
    );
  }

  #note(epoch: string, seq: number): void {
    if (this.#seen === null || seq > this.#seen.seq) this.#seen = { epoch, seq };
  }

  /**
   * Why the entry the cache ends at no longer holds, or null when it is stored as it was: missing, other bytes, or
   * damaged bytes are all evidence against the authenticated history, never a reason to read it again from scratch.
   */
  async #tipProblem(cached: Cached): Promise<CatalogIntegrityError | null> {
    const tip = cached.kept.at(-1)!;
    let stored;
    try {
      stored = await readStored(this.#store, tip.key);
    } catch (error) {
      return asFailure(error);
    }
    if (stored === null) return new CatalogIntegrityError(`${tip.key} is missing`);
    if (stored.digest !== tip.digest) return new CatalogIntegrityError(`${tip.key} is not the entry the chain names`);
    return null;
  }

  /**
   * Reads the head, then the chain (from entry 1 for a new run, after the cached tip otherwise) into `run`, noting
   * each entry it authenticates. The head is read before the entries, so a head another writer raised meanwhile is
   * never ahead of them; a head that cannot be read stops the reader but keeps every entry that could be.
   */
  async #extend(run: Cached, epoch: EpochRecord, warm: boolean, started: number) {
    let failure: CatalogIntegrityError | null = null;
    const head = await this.#headOf(epoch.epoch);
    const take = (found: ChainEntry): boolean => {
      try {
        run.replay.apply(found.entry, found.digest);
      } catch (error) {
        failure = asFailure(error);
        return false;
      }
      run.kept.push({ key: entryKey(found.entry.epoch, found.entry.seq), digest: found.digest });
      this.#note(found.entry.epoch, found.entry.seq);
      return true;
    };
    try {
      if (warm && this.#stale(run, started)) {
        await verifyPrefix(this.#store, run.kept);
        run.verifiedAt = started;
      }
      if (!warm) for (const found of await readPrefix(this.#store, epoch)) if (!take(found)) return failure;
      await readTail(this.#store, epoch.epoch, { seq: run.replay.seq, digest: run.replay.last! }, take);
    } catch (error) {
      failure ??= asFailure(error);
    }
    return failure ?? this.#headFailure(head, epoch, run.replay.seq);
  }

  /** Whether the cache's trust ran out: always with an interval of zero. */
  #stale(run: Cached, now: number): boolean {
    const { verifyAfterMs } = this.#options;
    return verifyAfterMs === 0 || now - run.verifiedAt >= verifyAfterMs;
  }

  async #headOf(epoch: string): Promise<StoredHead | CatalogIntegrityError> {
    try {
      return await readHead(this.#store, epoch);
    } catch (error) {
      return asFailure(error);
    }
  }

  #headFailure(head: StoredHead | CatalogIntegrityError, epoch: EpochRecord, last: number) {
    if (head instanceof CatalogIntegrityError) return head;
    try {
      checkHead(head, epoch.epoch, epoch.opening.seq, last);
      return null;
    } catch (error) {
      return asFailure(error);
    }
  }
}
