// The media catalog of one scope (docs/contracts/media-catalog.md, contract A): an append-only journal in the
// scope's store. All state is in the store; a process holds only a cache of its replay, so any number of
// processes, on any number of machines, may serve one catalog (each commit is decided by a create-only write).
import type { Store } from '../store/types.js';
import { type CommitAnswer, type Lease, commit } from './journal/commit.js';
import type { CommitRequest } from './journal/admission.js';
import type { CatalogScope, CatalogState } from './journal/types.js';
import { JournalReader } from './journal/view.js';

export { CatalogError, type CatalogErrorCode } from './errors.js';
export type { CommitAnswer, Lease } from './journal/commit.js';
export type { CommitRequest } from './journal/admission.js';
export { newItemId, newRequestId, requestTime } from './journal/ids.js';
export { CATALOG_PREFIX, EPOCH_KEY, entryKey, headKey } from './journal/keys.js';
export type * from './journal/types.js';

/** What a read of the catalog gives: the state, and why it stops early when the journal cannot be read further. */
export interface CatalogRead {
  state: CatalogState;
  /** Null when the whole journal was read; otherwise reads go on from the last good state and writes are refused. */
  failure: string | null;
}

export interface CatalogOptions {
  store: Store;
  scope: CatalogScope;
  /** The server's clock, for admission only (replay reads none). */
  now?: () => Date;
  /** The scope's state lease, held from catch-up to the last check of a commit. */
  lease?: Lease;
}

export interface Catalog {
  read(): Promise<CatalogRead>;
  commit(request: CommitRequest): Promise<CommitAnswer>;
}

const unleased: Lease = (work) => work();

/** The catalog of `scope` in `store`. */
export function openCatalog({ store, scope, now = () => new Date(), lease = unleased }: CatalogOptions): Catalog {
  const reader = new JournalReader(store, scope);
  const context = { store, scope, reader, now, lease };
  return {
    async read() {
      const view = await reader.read();
      return { state: view.state, failure: view.failure?.message ?? null };
    },
    commit: (request) => commit(context, request),
  };
}
