// The media catalog of one scope (docs/contracts/media-catalog.md, contract A): an append-only journal in the
// scope's store. All state is in the store; a process holds only a cache of its replay, so any number of
// processes, on any number of machines, may serve one catalog (each commit is decided by a create-only write).
import type { Store } from '../store/types.js';
import { type CommitAnswer, type Lease, commit } from './journal/commit.js';
import type { CommitRequest } from './journal/admission.js';
import type { CatalogScope, CatalogState } from './journal/types.js';
import { JournalReader } from './journal/view.js';
import { CatalogError } from './errors.js';
import { scopeKind } from './rules/values.js';

export { CatalogError, type CatalogErrorCode } from './errors.js';
export type { CommitAnswer, Lease } from './journal/commit.js';
export type { CommitRequest } from './journal/admission.js';
export { newItemId, newRequestId, requestTime } from './journal/ids.js';
export { CATALOG_PREFIX, EPOCH_KEY, entryKey, headKey } from './journal/keys.js';
export type * from './journal/types.js';

/** What a read gives: a copy of the state, and why it stops early when the journal cannot be read further. */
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
  /** How many next sequences a commit may lose to other writers before it answers CATALOG_BUSY. */
  maxLost?: number;
  /**
   * How long the journal entries a catalog authenticated are trusted before a read or a commit attempt checks them
   * all again (ms; 0: every read and attempt). Contract §5.
   */
  verifyAfterMs?: number;
  /** The monotonic clock of that interval, in ms; `performance.now` by default. */
  elapsed?: () => number;
}

export interface Catalog {
  read(): Promise<CatalogRead>;
  commit(request: CommitRequest): Promise<CommitAnswer>;
}

const unleased: Lease = (work) => work();
const MAX_LOST = 10_000;
const VERIFY_AFTER_MS = 60_000;

/** A checked copy of a scope: the caller's object is never kept, so changing it later changes nothing here. */
function ownScope(scope: CatalogScope): CatalogScope {
  if (scopeKind(scope) === null) {
    const message = 'A catalog scope is {org, site} or {org, library: true}, with no other field.';
    throw new CatalogError('CATALOG_SCOPE_INVALID', message);
  }
  return structuredClone(scope);
}

/** The trust interval: a finite number of ms, zero or more. */
function ownInterval(value: number | undefined): number {
  if (value === undefined) return VERIFY_AFTER_MS;
  if (Number.isFinite(value) && value >= 0) return value;
  throw new CatalogError('CATALOG_OPTIONS_INVALID', 'verifyAfterMs is a finite number of milliseconds, 0 or more.');
}

/** The catalog of `scope` in `store`. */
export function openCatalog(options: CatalogOptions): Catalog {
  const { store, now = () => new Date(), lease = unleased, maxLost = MAX_LOST } = options;
  const scope = ownScope(options.scope);
  const elapsed = options.elapsed ?? (() => performance.now());
  const reader = new JournalReader(store, scope, { verifyAfterMs: ownInterval(options.verifyAfterMs), elapsed });
  const context = { store, scope, reader, now, lease, maxLost };
  return {
    async read() {
      const view = await reader.read();
      return { state: view.state, failure: view.failure?.message ?? null };
    },
    commit: (request) => commit(context, request),
  };
}
