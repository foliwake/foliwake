// Why the catalog refused a request. A refusal is decided before anything is written, except
// CATALOG_REQUEST_REUSED (two requests raced for one id) and STORAGE_MOVED (the caller retries on the new storage
// with the same request id, where the new journal decides).
//
//   CATALOG_OPTIONS_INVALID   an option of the catalog is out of its range
//   CATALOG_SCOPE_INVALID     the scope is neither {org, site} nor {org, library: true}
//   CATALOG_REQUEST_INVALID   the request id, its time or its changes do not follow the contract
//   CATALOG_REQUEST_EXPIRED   the request is more than 24 hours old (by the server, or by journal time)
//   CATALOG_REQUEST_AHEAD     the request's time is more than 5 minutes ahead of the server's clock
//   CATALOG_REQUEST_REUSED    the id belongs to another request (another payload)
//   CATALOG_TOO_MANY_CHANGES  more than 2,000 changes in one request
//   CATALOG_UNKNOWN_ITEM      a change names an item that does not exist
//   CATALOG_ITEM_CHANGED      the item is not at the revision the change expects (details: the item now)
//   CATALOG_ITEM_EXISTS       an item with this id exists
//   CATALOG_NAME_TAKEN        the path is another item's path
//   CATALOG_NAME_IS_ALIAS     the path is an alias of another item
//   CATALOG_SAME_PATH         a move to the item's own path
//   CATALOG_KIND_DIFFERS      a version of another kind than the item's
//   CATALOG_INTEGRITY         the journal holds an entry this reader cannot accept: writes stop until it is looked at
//   CATALOG_BUSY              other writers kept taking the next entry; nothing of this request was written
//   STORAGE_MOVED             the journal's storage moved while the request ran
export type CatalogErrorCode =
  | 'CATALOG_OPTIONS_INVALID'
  | 'CATALOG_SCOPE_INVALID'
  | 'CATALOG_REQUEST_INVALID'
  | 'CATALOG_REQUEST_EXPIRED'
  | 'CATALOG_REQUEST_AHEAD'
  | 'CATALOG_REQUEST_REUSED'
  | 'CATALOG_TOO_MANY_CHANGES'
  | 'CATALOG_UNKNOWN_ITEM'
  | 'CATALOG_ITEM_CHANGED'
  | 'CATALOG_ITEM_EXISTS'
  | 'CATALOG_NAME_TAKEN'
  | 'CATALOG_NAME_IS_ALIAS'
  | 'CATALOG_SAME_PATH'
  | 'CATALOG_KIND_DIFFERS'
  | 'CATALOG_INTEGRITY'
  | 'CATALOG_BUSY'
  | 'STORAGE_MOVED';

export class CatalogError extends Error {
  readonly code: CatalogErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: CatalogErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CatalogError';
    this.code = code;
    this.details = details;
  }
}
