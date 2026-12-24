// The media catalog of one scope (docs/contracts/media-catalog.md, contract A): an append-only journal in the scope's
// store, committed by one conditional write of its root. No API, command or page uses it yet.
export { CatalogError, type CatalogErrorCode, type Submitted } from './errors.js';
export {
  type Catalog,
  type CatalogOptions,
  type CatalogRead,
  newCatalogProcess,
  openCatalog,
} from './journal/catalog.js';
export type { CommitAnswer } from './journal/answers.js';
export { type CommitRequest, MAX_CHANGES, MAX_ENTRY_BYTES, payloadOf } from './journal/admission.js';
export type { Budgets } from './journal/clock.js';
export { newItemId, newRequestId, requestTime } from './journal/ids.js';
export { CATALOG_PREFIX, EPOCH_KEY, GENESIS_KEY, MAX_GENERATION, MAX_SEQ, entryKey } from './journal/keys.js';
export type { RequestStatus, RootSummary } from './journal/status.js';
export type * from './journal/types.js';
