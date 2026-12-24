// Who owns a catalog in a process (docs/contracts/media-catalog.md §5): one process state, one queue and one read
// limit for each place in a store and each scope, whatever handle names them. Two catalogs opened on the same store,
// or on equivalent handles of it (two S3 clients of one bucket, two views with one prefix), share them, so a latch
// holds for every handle until the process restarts. Tests that stand for several processes in one make a process
// each (`newCatalogProcess`).
import { canonicalJson } from '../../shared/canonical.js';
import { prefixedPlace } from '../../store/prefixed.js';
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

/** Where a store keeps its objects: a name for a store reached by configuration, else the handle itself. */
interface Place {
  anchor: string | object;
  prefix: string;
}

/** The name of the objects a handle reaches, when it has one: a bucket of an endpoint, or a folder. */
function nameOf(store: Store): string | null {
  const fields = store as Partial<{ endpoint: unknown; bucket: unknown; root: unknown }>;
  if (store.kind === 's3' && typeof fields.endpoint === 'string' && typeof fields.bucket === 'string') {
    return `s3:${fields.endpoint}/${fields.bucket}`;
  }
  return typeof fields.root === 'string' ? `folder:${fields.root}` : null;
}

/** The place of a handle: through every prefixed view down to the store it was made over. */
function placeOf(store: Store): Place {
  const view = prefixedPlace(store);
  if (view !== null) {
    const below = placeOf(view.base);
    return { anchor: below.anchor, prefix: below.prefix + view.prefix };
  }
  return { anchor: nameOf(store) ?? store, prefix: '' };
}

export class CatalogProcess {
  readonly #named = new Map<string, Map<string, ScopeShare>>();
  readonly #handles = new WeakMap<object, Map<string, ScopeShare>>();

  constructor(private readonly readsInFlight: number) {}

  /** The share of `scope` at the place `store` reaches; made at its first use. */
  shareOf(store: Store, scope: CatalogScope): ScopeShare {
    const place = placeOf(store);
    const shares = this.#sharesAt(place.anchor);
    const key = `${place.prefix}\n${canonicalJson(scope)}`;
    let share = shares.get(key);
    if (share === undefined) {
      share = { state: new ScopeState(), limiter: new Limiter(this.readsInFlight), queue: new Queue() };
      shares.set(key, share);
    }
    return share;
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
