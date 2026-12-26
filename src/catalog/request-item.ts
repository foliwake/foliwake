// The item a create request makes (docs/contracts/media-catalog.md §11): a function of the site and the request id, so
// every retry makes the same item, and whoever keeps the request id knows the item before it exists.
import { createHash } from 'node:crypto';

import { crockford } from './journal/ids.js';

/** The id of the item the request creates in the catalog of `site`: never that of another request. */
export function itemOfCreate(site: string, request: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(['catalog-item/1', site, request]))
    .digest();
  return `as_${crockford(digest, 20)}`;
}
