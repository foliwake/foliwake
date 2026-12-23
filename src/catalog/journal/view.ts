// A process's view of one catalog journal: the state replayed from the store, kept as a cache of that replay
// (docs/contracts/media-catalog.md §5). The cache is only ever extended by entries read from the store; when
// `epoch.json` names anything other than what it was built from, or after an integrity failure, it is dropped and
// the journal is replayed again from entry 1. It never decides a commit the journal would decide otherwise.
import type { Digest } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import { CatalogIntegrityError } from '../rules/values.js';
import { type ChainEntry, readEpoch, readHead, readPrefix, readTail } from './chain.js';
import { entryKey } from './keys.js';
import { checkHead } from './markers.js';
import { applyEntry, emptyState } from './replay.js';
import { readStored } from './stored.js';
import type { CatalogScope, CatalogState, EpochRecord } from './types.js';

/** What a reader knows: the state, the entry it ends at, and an integrity failure that stopped the replay. */
export interface JournalView {
  state: CatalogState;
  /** `epoch.json` as read; null while the store has no journal. */
  epoch: EpochRecord | null;
  /** The digest of the entry the state ends at; null before entry 1. */
  last: Digest | null;
  /** Why the replay stopped before the end: reads go on from the last good state, writes are refused. */
  failure: CatalogIntegrityError | null;
}

interface Cached {
  epochDigest: Digest;
  view: JournalView;
}

function asFailure(error: unknown): CatalogIntegrityError {
  if (error instanceof CatalogIntegrityError) return error;
  throw error;
}

/** Applies entries as they are read; the first one that fails stops it, keeping the state before it. */
class Replayer {
  constructor(public view: JournalView) {}

  /** False once an entry failed: nothing after it is read. */
  apply = (found: ChainEntry): boolean => {
    if (this.view.failure) return false;
    try {
      const state = applyEntry(this.view.state, found.entry, this.view.last);
      this.view = { ...this.view, state, last: found.digest };
      return true;
    } catch (error) {
      this.view = { ...this.view, failure: asFailure(error) };
      return false;
    }
  };

  fail(error: unknown): void {
    if (!this.view.failure) this.view = { ...this.view, failure: asFailure(error) };
  }
}

export class JournalReader {
  #cached: Cached | null = null;

  constructor(
    private readonly store: Pick<Store, 'get'>,
    private readonly scope: CatalogScope,
  ) {}

  /** The view of the journal now in the store. Store errors throw; integrity failures are part of the view. */
  async read(): Promise<JournalView> {
    let found;
    try {
      found = await readEpoch(this.store, this.scope);
    } catch (error) {
      return this.failed(asFailure(error));
    }
    if (found === null) return this.empty();
    const cached = this.#cached?.epochDigest === found.digest ? this.#cached.view : null;
    const reused = cached && (await this.stillStored(found.epoch, cached)) ? cached : null;
    const view = await this.replayed(found.epoch, reused);
    this.#cached = view.failure ? null : { epochDigest: found.digest, view };
    return view;
  }

  /** Whether the entry the cached view ends at is still in the store, as it was: else the cache is dropped. */
  private async stillStored(epoch: EpochRecord, cached: JournalView): Promise<boolean> {
    try {
      return (await readStored(this.store, entryKey(epoch.epoch, cached.state.seq)))?.digest === cached.last;
    } catch (error) {
      if (error instanceof CatalogIntegrityError) return false;
      throw error;
    }
  }

  private empty(): JournalView {
    this.#cached = null;
    return { state: emptyState(this.scope), epoch: null, last: null, failure: null };
  }

  private failed(failure: CatalogIntegrityError): JournalView {
    this.#cached = null;
    return { state: emptyState(this.scope), epoch: null, last: null, failure };
  }

  /**
   * From the cached view on (same `epoch.json`), or from entry 1: the head first, then every entry until one is
   * missing. The head is read before the entries, so a head another writer raised meanwhile is never ahead of them.
   */
  private async replayed(epoch: EpochRecord, cached: JournalView | null): Promise<JournalView> {
    const replayer = new Replayer(cached ?? { state: emptyState(this.scope), epoch, last: null, failure: null });
    try {
      const head = await readHead(this.store, epoch.epoch);
      if (!cached) for (const found of await readPrefix(this.store, epoch)) replayer.apply(found);
      if (replayer.view.failure) return replayer.view;
      const last = { seq: replayer.view.state.seq, digest: replayer.view.last! };
      await readTail(this.store, epoch.epoch, last, replayer.apply);
      if (!replayer.view.failure) checkHead(head, epoch.epoch, epoch.opening.seq, replayer.view.state.seq);
    } catch (error) {
      replayer.fail(error);
    }
    return replayer.view;
  }
}
