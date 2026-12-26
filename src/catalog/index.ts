// The media catalog of one scope (docs/contracts/media-catalog.md, contract A): an append-only journal in the scope's
// store, committed by one conditional write of its root. The engine reaches it through `openSiteCatalog`, whose writes
// run under the site's state lease and binding check; the journal's own `openCatalog` is not exported here.
export { CatalogError, type CatalogErrorCode, type Submitted } from './errors.js';
export { FOUNDINGS_TABLE, hasFounding, recordFounding as markFounding } from './founding.js';
export type { CatalogRead } from './journal/catalog.js';
export type { CommitAnswer, CommitHooks } from './journal/answers.js';
export { type CommitRequest, MAX_CHANGES, MAX_ENTRY_BYTES, payloadOf } from './journal/admission.js';
export type { Budgets } from './journal/clock.js';
export { crockford, newItemId, newRequestId, requestTime } from './journal/ids.js';
export { CATALOG_PREFIX, EPOCH_KEY, GENESIS_KEY, MAX_GENERATION, MAX_SEQ, USED_KEY, entryKey } from './journal/keys.js';
export { voidCodeOf } from './journal/refusals.js';
export { kindOfExt } from './rules/kinds.js';
export { isItemIdOf, isPath, timeOfRequestId } from './rules/values.js';
export type { RequestStatus, RootSummary } from './journal/status.js';
export { type CarryProblem, JournalCarry, JournalCarryError } from './journal/carry.js';
export type * from './journal/types.js';
export {
  type CatalogSite,
  type CatalogWriter,
  type SiteCatalog,
  openSiteCatalog,
  unlessMoved,
} from './site-catalog.js';
