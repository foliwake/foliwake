// JSON:API documents of a Drupal site, read with the session's headers through op.fetch (http.ts):
// either every non-200 answer is a failure, or a 404 means "not there" (null).
import type { OperationContext } from 'foliwake/plugin-api';

import { discard, failureOf, get, readDocument } from './http.js';
import type { Site } from './site.js';

/** A JSON:API document as parsed JSON (its shape is checked where it is read). */
export type JsonRecord = Record<string, any>;

/** GET a JSON:API document; 404 → null. */
export async function maybeDocument(
  site: Site,
  op: OperationContext,
  url: string,
  what: string,
): Promise<JsonRecord | null> {
  const response = await get(op, url, site.headers, what);
  if (response.status === 404) {
    discard(response);
    return null;
  }
  if (response.status !== 200) {
    discard(response);
    throw failureOf(response, what);
  }
  return readDocument(response, what);
}

/** GET a JSON:API document; every non-200 answer is a failure. */
export async function document(site: Site, op: OperationContext, url: string, what: string): Promise<JsonRecord> {
  const response = await get(op, url, site.headers, what);
  if (response.status !== 200) {
    discard(response);
    throw failureOf(response, what);
  }
  return readDocument(response, what);
}
