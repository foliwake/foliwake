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
// from then on every read gives the state after the last entry that still held, and every write is refused, until
// the process opens the catalog again. So a gap it found is never taken for the place of the next entry, a lost
// `epoch.json` never for a new store, and a damaged journal is never written to. Nothing outside this module sees
// the cached objects: reads get copies, and work on the replay runs inside the reader's queue.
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

export class JournalReader {
  #cached: Cached | null = null;
  /** The view an integrity failure stopped this reader at; every later call gets it. */
  #stopped: LiveJournal | null = null;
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

  /** The journal as a copy. Store errors throw; an integrity failure is part of the view, with the last good state. */
  read(): Promise<JournalView> {
    return this.inspect(({ replay, epoch, failure }) => ({ state: replay.toState(), epoch, failure }));
  }

  /**
   * Brings the replay to the newest entry and runs `work` on it, alone: no other read of this reader changes the
   * replay meanwhile. A cache older than `verifyAfterMs` is first checked entry by entry against the store.
   */
  inspect<T>(work: (live: LiveJournal) => T): Promise<T> {
    const run = this.#queue.then(async () => work(await this.#catchUp()));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #catchUp(): Promise<LiveJournal> {
    if (this.#stopped) return this.#stopped;
    const live = await this.#read();
    if (live.failure) {
      this.#cached = null;
      this.#stopped = live;
    }
    return live;
  }

  async #read(): Promise<LiveJournal> {
    const started = this.#options.elapsed();
    let found;
    try {
      found = await readEpoch(this.#store, this.#scope);
    } catch (error) {
      return this.#withoutMarker(asFailure(error));
    }
    if (found === null) return this.#withoutMarker(this.#vanished());
    this.#sawMarker = true;
    let cached = this.#cached?.epochDigest === found.digest ? this.#cached : null;
    if (cached && !(await this.#stillStored(cached))) cached = null;
    const fresh = { epochDigest: found.digest, replay: new Replay(this.#scope), kept: [], verifiedAt: started };
    const run = cached ?? fresh;
    let failure = await this.#extend(run, found.epoch, cached !== null, started);
    failure ??= this.#shorter(run);
    if (!failure) this.#cached = run;
    if (failure instanceof PrefixDamage)
      run.replay = await replayKept(this.#store, this.#scope, run.kept, failure.index);
    return { replay: run.replay, epoch: found.epoch, failure };
  }

  /** No readable `epoch.json`: the state kept so far, with the failure (if any) that says why. */
  #withoutMarker(failure: CatalogIntegrityError | null): LiveJournal {
    const replay = failure && this.#cached ? this.#cached.replay : new Replay(this.#scope);
    this.#cached = null;
    return { replay, epoch: null, failure };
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

  /** Whether the entry the cache ends at is still in the store as it was; else the cache is dropped. */
  async #stillStored(cached: Cached): Promise<boolean> {
    const tip = cached.kept.at(-1)!;
    try {
      return (await readStored(this.#store, tip.key))?.digest === tip.digest;
    } catch (error) {
      if (error instanceof CatalogIntegrityError) return false;
      throw error;
    }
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
