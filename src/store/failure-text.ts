// What a failure of a site's storage is called in a message that leaves the server: fixed words for each kind. The
// store's own words name keys (private ones too), the bucket and the endpoint; they are for the log of the operator.
import { StoreError, type StoreErrorKind } from './errors.js';

export const STORE_FAILURE_TEXTS: Readonly<Record<StoreErrorKind, string>> = {
  unavailable: 'The storage of this site cannot be reached.',
  ambiguous: 'The storage of this site did not answer clearly.',
  unsupported: 'The storage of this site does not support safe publication.',
  integrity: 'The storage of this site holds a missing or unexpected record.',
  missing_bucket: 'The storage of this site does not exist yet; initialise the site first.',
};

/** The failure of a store that an error is, or was caused by; null: another one. */
export function storeErrorOf(error: unknown): StoreError | null {
  if (error instanceof StoreError) return error;
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof StoreError ? cause : null;
}
