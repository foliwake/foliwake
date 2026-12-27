// Why the catalog did not give a committed answer (docs/contracts/media-catalog.md §3.4). Admission failures and
// refusals are decided before this request wrote anything. The answers whose outcome is unknown carry `submitted` in
// their details: `maybe` when this call may itself have written or committed an entry of the request, `false` when it
// did not (which says nothing about other calls with the same request; its status says what the journal holds).
//
//   CATALOG_OPTIONS_INVALID    an option of the catalog is out of its range
//   CATALOG_SCOPE_INVALID      the scope is neither {org, site} nor {org, library: true}
//   CATALOG_REQUEST_INVALID    the request id, its principal or its changes do not follow the contract
//   CATALOG_REQUEST_EXPIRED    the request is more than 24 hours old (by the server, or by journal time)
//   CATALOG_REQUEST_AHEAD      the request's time is more than 5 minutes ahead of the server's clock
//   CATALOG_REQUEST_TOO_LARGE  the request's entry would be larger than 1,048,576 bytes
//   CATALOG_TOO_MANY_CHANGES   more than 2,000 changes in one request
//   CATALOG_REQUEST_REUSED     the id belongs to another request (another payload): a committed fact
//   CATALOG_UNKNOWN_ITEM       a change names an item that does not exist
//   CATALOG_ITEM_CHANGED       the item is not at the revision the change expects (details: the item now)
//   CATALOG_ITEM_TRASHED       a change of an item that is in the trash
//   CATALOG_ITEM_EXISTS        an item with this id exists
//   CATALOG_NAME_TAKEN         the path is another item's path
//   CATALOG_NAME_IS_ALIAS      the path is an alias of another item
//   CATALOG_SAME_PATH          a move to the item's own path
//   CATALOG_KIND_DIFFERS       a version of another kind than the item's
//   CATALOG_SAME_STATE         a trash of an item in the trash, or a restore of one that is not
//   CATALOG_JOURNAL_FULL       the journal reached its last sequence or root generation
//   CATALOG_INTEGRITY          the store holds what this journal cannot hold: the scope is refused until restart
//   CATALOG_ROOT_UNSUPPORTED   the root is of a format or state this engine does not write or read
//   CATALOG_ROOT_CHANGED       the root names another epoch than this process read: refused until restart
//   CATALOG_BUSY               no definite answer within the time of the request (details: submitted, pending)
//   STORAGE_MOVED              the site's storage moved before the write began: nothing was written
//   STORE_UNAVAILABLE          the store did not answer a read the answer needs
//   STORE_UNSUPPORTED          the store broke a capability the journal relies on: refused until restart
export type CatalogErrorCode =
  | 'CATALOG_OPTIONS_INVALID'
  | 'CATALOG_SCOPE_INVALID'
  | 'CATALOG_REQUEST_INVALID'
  | 'CATALOG_REQUEST_EXPIRED'
  | 'CATALOG_REQUEST_AHEAD'
  | 'CATALOG_REQUEST_TOO_LARGE'
  | 'CATALOG_TOO_MANY_CHANGES'
  | 'CATALOG_REQUEST_REUSED'
  | 'CATALOG_UNKNOWN_ITEM'
  | 'CATALOG_ITEM_CHANGED'
  | 'CATALOG_ITEM_TRASHED'
  | 'CATALOG_ITEM_EXISTS'
  | 'CATALOG_NAME_TAKEN'
  | 'CATALOG_NAME_IS_ALIAS'
  | 'CATALOG_SAME_PATH'
  | 'CATALOG_KIND_DIFFERS'
  | 'CATALOG_SAME_STATE'
  | 'CATALOG_JOURNAL_FULL'
  | 'CATALOG_INTEGRITY'
  | 'CATALOG_ROOT_UNSUPPORTED'
  | 'CATALOG_ROOT_CHANGED'
  | 'CATALOG_BUSY'
  | 'STORAGE_MOVED'
  | 'STORE_UNAVAILABLE'
  | 'STORE_UNSUPPORTED';

/** Whether this call may itself have written or committed an entry of the request. */
export type Submitted = false | 'maybe';

export class CatalogError extends Error {
  readonly code: CatalogErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: CatalogErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CatalogError';
    this.code = code;
    this.details = details;
  }

  /** The same error, with `submitted` (and the details given) added for one call. */
  withDetails(details: Record<string, unknown>): CatalogError {
    return new CatalogError(this.code, this.message, { ...this.details, ...details });
  }
}
