// Who owns a catalog in a process (docs/contracts/media-catalog.md §5): one process state, one queue and one read
// limit for each place in a store and each scope, whatever handle names them. Two catalogs opened on the same store,
// or on equivalent handles of it (two S3 clients of one bucket, two views with one prefix), share them, so a latch
// holds for every handle until the process restarts. Tests that stand for several processes in one make a process
// each (`newCatalogProcess`).
import { canonicalJson } from '../../shared/canonical.js';
import { storePlace } from '@foliwake/versioned-repository/store';
import type { Store } from '../../store/types.js';
import { Queue } from './queue.js';
import { Limiter, ScopeState } from './scope.js';
import type { CatalogScope } from './types.js';

/** What one process keeps for one place and scope. */
export interface ScopeShare {
  state: ScopeState;
  limiter: Limiter;
  queue: Queue;
}

export class CatalogProcess {
  readonly #named = new Map<string, Map<string, ScopeShare>>();
  readonly #handles = new WeakMap<object, Map<string, ScopeShare>>();

  constructor(private readonly readsInFlight: number) {}

  /** The share of `scope` at the place `store` reaches; made at its first use. */
  shareOf(store: Store, scope: CatalogScope): ScopeShare {
    const place = storePlace(store);
    const shares = this.#sharesAt(place.anchor);
    const key = `${place.prefix}\n${canonicalJson(scope)}`;
    let share = shares.get(key);
    if (share === undefined) {
      share = { state: new ScopeState(), limiter: new Limiter(this.readsInFlight), queue: new Queue() };
      shares.set(key, share);
    }
    return share;
  }

  /** Forgets every scope at the place `store` reaches, and below it. */
  forget(store: Store): void {
    const place = storePlace(store);
    const shares = this.#sharesAt(place.anchor);
    for (const key of shares.keys()) if (key.startsWith(place.prefix)) shares.delete(key);
  }

  #sharesAt(anchor: string | object): Map<string, ScopeShare> {
    const found = typeof anchor === 'string' ? this.#named.get(anchor) : this.#handles.get(anchor);
    if (found !== undefined) return found;
    const shares = new Map<string, ScopeShare>();
    if (typeof anchor === 'string') this.#named.set(anchor, shares);
    else this.#handles.set(anchor, shares);
    return shares;
  }
}
