// The answer to a writer whose request would be void (docs/contracts/media-catalog.md §3.1 step 3): the request is
// refused before anything is written, with the reason replay gives and what the caller needs to try again (the
// item as it is now, or which item holds the name). The details come from the replay's own attempt.
import { CatalogError, type CatalogErrorCode } from '../errors.js';
import type { Outcome } from './replay.js';
import type { CatalogEntry, VoidReason } from './types.js';

const CODES: Record<VoidReason, CatalogErrorCode> = {
  'request-reused': 'CATALOG_REQUEST_REUSED',
  'request-expired': 'CATALOG_REQUEST_EXPIRED',
  'unknown-item': 'CATALOG_UNKNOWN_ITEM',
  'item-changed': 'CATALOG_ITEM_CHANGED',
  'item-trashed': 'CATALOG_ITEM_TRASHED',
  'item-exists': 'CATALOG_ITEM_EXISTS',
  'name-taken': 'CATALOG_NAME_TAKEN',
  'same-path': 'CATALOG_SAME_PATH',
  'kind-differs': 'CATALOG_KIND_DIFFERS',
  'same-state': 'CATALOG_SAME_STATE',
};

/** The error code of a void reason. */
export const voidCodeOf = (reason: VoidReason): CatalogErrorCode => CODES[reason];

const MESSAGES: Record<VoidReason, string> = {
  'request-reused': 'This request id was used by another request.',
  'request-expired': 'The request is more than 24 hours older than the journal. Make a new request.',
  'unknown-item': 'No item has this id.',
  'item-changed': 'The item changed since it was read. Read it again and repeat the change.',
  'item-trashed': 'The item is in the trash. Restore it first.',
  'item-exists': 'An item with this id exists.',
  'name-taken': 'Another item has this path.',
  'same-path': 'The item is at this path already.',
  'kind-differs': 'The version is of another kind than the item.',
  'same-state': 'The item is in the trash already, or is not in the trash.',
};

/** The refusal of a request whose entry would be void, with the outcome replay gave it. */
export function refusal(entry: CatalogEntry, outcome: Outcome): CatalogError {
  const reason = outcome.reason!;
  if (!outcome.failed) return new CatalogError(CODES[reason], MESSAGES[reason], { request: entry.request.id });
  const { alias, ...details } = outcome.failed.details();
  const withIndex = { change: outcome.failed.index, ...details };
  if (alias === true) {
    return new CatalogError('CATALOG_NAME_IS_ALIAS', 'The path is a former path of another item.', withIndex);
  }
  return new CatalogError(CODES[reason], MESSAGES[reason], withIndex);
}
