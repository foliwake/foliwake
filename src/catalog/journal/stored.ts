// Records of the catalog journal as the store holds them: canonical JSON bytes (contract §2.1). A record whose
// bytes do not parse, hold a value canonical JSON cannot write, or are not the canonical bytes of what they hold
// is an integrity failure, and so are bytes the store itself finds damaged; an error of the store that says nothing
// about the bytes (unavailable, ambiguous) stays a StoreError.
import { type Digest, canonicalBytes, digestBytes } from '../../shared/canonical.js';
import { StoreError } from '../../store/errors.js';
import type { Store, StoreToken } from '../../store/types.js';
import { CatalogIntegrityError, digestOf } from '../rules/values.js';

export const JSON_TYPE = 'application/json';

/** A record read from the store, with the digest of its bytes and the token it was read with. */
export interface StoredRecord {
  record: unknown;
  digest: Digest;
  token: StoreToken;
}

function parsed(key: string, body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new CatalogIntegrityError(`${key} does not parse as JSON`);
  }
}

/** The object at `key`; a store that finds its own bytes damaged reports an integrity failure of the journal. */
export async function getChecked(store: Pick<Store, 'get'>, key: string) {
  try {
    return await store.get(key);
  } catch (error) {
    if (!(error instanceof StoreError) || error.kind !== 'integrity') throw error;
    throw new CatalogIntegrityError(`${key}: the store holds damaged bytes (${error.message})`);
  }
}

/** The record at `key`, or null when the store has none. */
export async function readStored(store: Pick<Store, 'get'>, key: string): Promise<StoredRecord | null> {
  const object = await getChecked(store, key);
  if (object.status !== 'ok') return null;
  const record = parsed(key, object.body);
  const digest = digestOf(record, key);
  if (digestBytes(object.body) !== digest) throw new CatalogIntegrityError(`${key} is not stored as canonical JSON`);
  return { record, digest, token: object.token };
}

/** The canonical bytes of a record, as the journal stores it. */
export const recordBytes = (record: unknown): Buffer => canonicalBytes(record);
