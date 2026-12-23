// The answer to a writer whose request would be void (docs/contracts/media-catalog.md §3.1 step 3): the request is
// refused before anything is written, with the reason replay would give and what the caller needs to try again
// (the item as it is now, or which item holds the name).
import { CatalogError, type CatalogErrorCode } from '../errors.js';
import { ChangeVoid, applyChange, holderOf } from '../rules/changes.js';
import type { CatalogEntry, CatalogState, ItemChange, VoidReason } from './types.js';

const CODES: Record<VoidReason, CatalogErrorCode> = {
  'request-reused': 'CATALOG_REQUEST_REUSED',
  'request-expired': 'CATALOG_REQUEST_EXPIRED',
  'unknown-item': 'CATALOG_UNKNOWN_ITEM',
  'item-changed': 'CATALOG_ITEM_CHANGED',
  'item-exists': 'CATALOG_ITEM_EXISTS',
  'name-taken': 'CATALOG_NAME_TAKEN',
  'same-path': 'CATALOG_SAME_PATH',
  'kind-differs': 'CATALOG_KIND_DIFFERS',
};

const MESSAGES: Record<VoidReason, string> = {
  'request-reused': 'This request id was used by another request.',
  'request-expired': 'The request is more than 24 hours older than the journal. Make a new request.',
  'unknown-item': 'No item has this id.',
  'item-changed': 'The item changed since it was read. Read it again and repeat the change.',
  'item-exists': 'An item with this id exists.',
  'name-taken': 'Another item has this path.',
  'same-path': 'The item is at this path already.',
  'kind-differs': 'The version is of another kind than the item.',
};

/** The index of the change that does not hold, and the state just before it. */
function failingChange(state: CatalogState, entry: CatalogEntry): { index: number; before: CatalogState } {
  const next = structuredClone(state);
  for (const [index, change] of entry.changes.entries()) {
    const before = structuredClone(next);
    try {
      applyChange(next, change, entry);
    } catch (error) {
      if (error instanceof ChangeVoid) return { index, before };
      throw error;
    }
  }
  return { index: -1, before: next };
}

const targetOf = (change: ItemChange): string | null =>
  change.op === 'item.create' ? change.path : change.op === 'item.move' ? change.to : null;

/** What the caller is told about the change that failed: the item now, or the item that holds the name. */
function detailsOf(reason: VoidReason, change: ItemChange, before: CatalogState): Record<string, unknown> {
  const item = Object.hasOwn(before.items, change.item) ? before.items[change.item] : undefined;
  if (reason === 'item-changed') return { item };
  if (reason !== 'name-taken') return { item: change.item };
  const path = targetOf(change)!;
  return { path, holder: holderOf(before, path)?.id ?? null };
}

/** The refusal of a request whose entry would be void at the state the writer holds. */
export function refusal(state: CatalogState, entry: CatalogEntry, reason: VoidReason): CatalogError {
  if (reason === 'request-reused' || reason === 'request-expired') {
    return new CatalogError(CODES[reason], MESSAGES[reason], { request: entry.request.id });
  }
  const { index, before } = failingChange(state, entry);
  const change = entry.changes[index] as ItemChange;
  const details: Record<string, unknown> = { change: index, ...detailsOf(reason, change, before) };
  const holder = reason === 'name-taken' ? before.items[details.holder as string] : undefined;
  if (holder && holder.path !== details.path) {
    return new CatalogError('CATALOG_NAME_IS_ALIAS', 'The path is a former path of another item.', details);
  }
  return new CatalogError(CODES[reason], MESSAGES[reason], details);
}
