// Reading a stored file of a site whole, for a store that cannot stream. Some files are never held whole
// (isNeverHeldWhole, release-formats: a download or a video, of any size), so every path of the engine that may read a
// file of `media/` whole comes through here, and is refused by the key alone, before the store is asked for anything.
import { isNeverHeldWhole } from '@foliwake/release-formats/download-only';
import { type StoredBytes, checkStoredStream } from '@foliwake/versioned-repository/store';

import { StoreError } from './errors.js';
import type { GetResult, Store, StoreToken } from './types.js';

/** The store cannot send a file in pieces, and the file is not read in any other way. */
export class NotStreamed extends StoreError {
  constructor(key: string) {
    super('unsupported', `read ${key}: this store cannot stream, and such a file is never read whole`);
    this.name = 'NotStreamed';
  }
}

/** The object read whole; a file that is never held whole is refused, unread. */
export async function getWhole(
  store: Pick<Store, 'get'>,
  key: string,
  options?: Parameters<Store['get']>[1],
): Promise<GetResult> {
  if (isNeverHeldWhole(key)) throw new NotStreamed(key);
  return store.get(key, options);
}

/** Refuses a file that is never held whole on a store that cannot stream it; any other may be read whole there. */
export function requireStreamFor(store: Partial<Pick<Store, 'getStream'>>, key: string): void {
  if (store.getStream === undefined && isNeverHeldWhole(key)) throw new NotStreamed(key);
}

/**
 * checkStoredStream for a file of `media/`. A store answers an ETag that does not match with the whole object, so none
 * is asked with for a file that is never held whole.
 */
export async function checkStoredFile(
  store: Parameters<typeof checkStoredStream>[0],
  key: string,
  digest: string,
  etag: StoreToken | null,
  options?: { signal?: AbortSignal | undefined },
): Promise<StoredBytes> {
  requireStreamFor(store, key);
  return checkStoredStream(store, key, digest, isNeverHeldWhole(key) ? null : etag, options);
}
