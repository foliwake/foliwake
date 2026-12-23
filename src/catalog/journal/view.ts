// A process's view of one catalog journal: the state replayed from the store, kept as a cache of that replay
// (docs/contracts/media-catalog.md §5). The cache is only ever extended by entries read from the store. It is
// dropped, and the journal replayed again from entry 1, when `epoch.json` names anything other than what it was
// built from, when the entry it ends at is no longer stored as it was, and after an integrity failure.
//
// Trust in what was read (contract §5): journal entries are written once, so a reader trusts the entries it
// authenticated for a bounded time (`verifyAfterMs`, measured on a monotonic clock from the start of the pass that
// authenticated them). Each read and each commit attempt with an older cache first reads every cached entry again
// and checks its bytes against their digest; a younger cache checks only the entry it ends at. With an interval of
// zero, every read and attempt checks every entry.
//
// What this reader has authenticated it never forgets: a journal that later ends before the longest chain it
// read (an entry removed, a gap), or a store whose `epoch.json` vanished after it read one, is an integrity
// failure, not a shorter or a new journal. So a detected gap is never taken for the place to append. Nothing outside
// this module sees the cached objects: reads get copies, and work on the replay runs inside the reader's queue.
import { type Digest, digestBytes } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { CatalogIntegrityError } from '../rules/values.js';
import { type ChainEntry, type StoredHead, readEpoch, readHead, readPrefix, readTail } from './chain.js';
import { EPOCH_KEY, entryKey } from './keys.js';
import { checkHead } from './markers.js';
import { Replay } from './replay.js';
import { getChecked, readStored } from './stored.js';
import type { CatalogScope, CatalogState, EpochRecord } from './types.js';

/** What a read gives: a copy of the state, `epoch.json`, and an integrity failure that stopped the replay. */
export interface JournalView {
  state: CatalogState;
  /** `epoch.json` as read; null while the store has no journal. */
  epoch: EpochRecord | null;
  /** Why the replay stopped before the end: reads go on from the last good state, writes are refused. */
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
  /** The key and digest of every entry the replay was built from, in order. */
  chain: { key: string; digest: Digest }[];
  /** When the pass that last authenticated every entry of `chain` began (ms of the monotonic clock). */
  verifiedAt: number;
}

export interface ReaderOptions {
  /** How long the entries this reader authenticated are trusted before they are all checked again (ms; 0: never). */
  verifyAfterMs: number;
  /** A monotonic clock in ms (performance.now), for that interval only; replay reads none. */
  elapsed: () => number;
}

/** The longest chain this reader has authenticated: what it will not take a shorter journal for. */
interface Seen {
  epoch: string;
  seq: number;
}

/** How many entries are read at once when a warm cache is checked against the store. */
const VERIFY_CONCURRENCY = 16;

function asFailure(error: unknown): CatalogIntegrityError {
  if (error instanceof CatalogIntegrityError) return error;
  throw error;
}

/** Whether every listed entry is still stored with its digest; the first that is not throws. */
async function verifyChain(store: Pick<Store, 'get'>, chain: Cached['chain']): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < chain.length) {
      const { key, digest } = chain[next++]!;
      const stored = await getChecked(store, key);
      if (stored.status !== 'ok') throw new CatalogIntegrityError(`${key} is missing`);
      // The bytes alone: a record stored as canonical JSON has the digest of its bytes (stored.ts).
      if (digestBytes(stored.body) !== digest)
        throw new CatalogIntegrityError(`${key} is not the entry the chain names`);
    }
  };
  await Promise.all(Array.from({ length: VERIFY_CONCURRENCY }, worker));
}

export class JournalReader {
  #cached: Cached | null = null;
  #seen: Seen | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #store: Pick<Store, 'get'>;
  readonly #scope: CatalogScope;
  readonly #options: ReaderOptions;

  constructor(store: Pick<Store, 'get'>, scope: CatalogScope, options: ReaderOptions) {
    this.#store = store;
    this.#scope = structuredClone(scope);
    this.#options = options;
  }

  /**
   * The journal now in the store, as a copy. Store errors throw; integrity failures are part of the view, with the
   * last good state.
   */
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
    const started = this.#options.elapsed();
    let found;
    try {
      found = await readEpoch(this.#store, this.#scope);
    } catch (error) {
      return this.#failed(asFailure(error));
    }
    if (found === null) return this.#failed(this.#vanished());
    let cached = this.#cached?.epochDigest === found.digest ? this.#cached : null;
    if (cached && !(await this.#stillStored(cached))) cached = null;
    const fresh = { epochDigest: found.digest, replay: new Replay(this.#scope), chain: [], verifiedAt: started };
    const run = cached ?? fresh;
    const failure = (await this.#extend(run, found.epoch, cached !== null, started)) ?? this.#shorter(run);
    this.#cached = failure ? null : run;
    if (!failure) this.#remember(found.epoch.epoch, run.replay.seq);
    return { replay: run.replay, epoch: found.epoch, failure };
  }

  /** A store without `epoch.json` is new, unless this reader read a journal there before. */
  #vanished(): CatalogIntegrityError | null {
    if (this.#seen === null) return null;
    const { epoch, seq } = this.#seen;
    return new CatalogIntegrityError(`${EPOCH_KEY} is missing, but this reader read epoch ${epoch} up to entry ${seq}`);
  }

  /** A journal that ends before the longest chain this reader authenticated has lost entries. */
  #shorter(run: Cached): CatalogIntegrityError | null {
    if (this.#seen === null || run.replay.seq >= this.#seen.seq) return null;
    const { seq } = run.replay;
    return new CatalogIntegrityError(
      `the journal ends at entry ${seq}, but this reader authenticated entry ${this.#seen.seq}`,
    );
  }

  #remember(epoch: string, seq: number): void {
    if (this.#seen === null || seq >= this.#seen.seq) this.#seen = { epoch, seq };
  }

  #failed(failure: CatalogIntegrityError | null): LiveJournal {
    this.#cached = null;
    return { replay: new Replay(this.#scope), epoch: null, failure };
  }

  /** Whether the entry the cache ends at is still in the store as it was; else the cache is dropped. */
  async #stillStored(cached: Cached): Promise<boolean> {
    const tip = cached.chain.at(-1)!;
    try {
      return (await readStored(this.#store, tip.key))?.digest === tip.digest;
    } catch (error) {
      if (error instanceof CatalogIntegrityError) return false;
      throw error;
    }
  }

  /**
   * Reads the head, then the chain (from entry 1 for a new run, after the cached tip otherwise) into `run`. The
   * head is read before the entries, so a head another writer raised meanwhile is never ahead of them; a head that
   * cannot be read stops writes but keeps every entry that could be.
   */
  async #extend(run: Cached, epoch: EpochRecord, warm: boolean, started: number) {
    let failure: CatalogIntegrityError | null = null;
    const head = await this.#headOf(epoch.epoch);
    const take = (found: ChainEntry): boolean => {
      try {
        run.replay.apply(found.entry, found.digest);
        run.chain.push({ key: entryKey(found.entry.epoch, found.entry.seq), digest: found.digest });
        return true;
      } catch (error) {
        failure = asFailure(error);
        return false;
      }
    };
    try {
      if (warm && this.#stale(run, started)) {
        await verifyChain(this.#store, run.chain);
        run.verifiedAt = started;
      }
      if (!warm) for (const found of await readPrefix(this.#store, epoch)) if (!take(found)) return failure;
      const last = { seq: run.replay.seq, digest: run.replay.last! };
      await readTail(this.#store, epoch.epoch, last, take);
    } catch (error) {
      failure ??= asFailure(error);
    }
    if (failure) return failure;
    return this.#headFailure(head, epoch, run.replay.seq);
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
