// Moves the head of an epoch up to an entry that is known to exist (docs/contracts/media-catalog.md §3.1): over
// the token read, and only upward. The head is a hint, so losing this write loses nothing: a store that does not
// answer is not the caller's error. A damaged head is: the guarded store, or the check here, stops the reader.
import { StoreError } from '../../store/errors.js';
import { CatalogIntegrityError } from '../rules/values.js';
import type { GuardedStore } from './guarded-store.js';
import { headKey } from './keys.js';
import { checkHeadRecord, headRecord } from './markers.js';
import { recordBytes } from './stored.js';

const ATTEMPTS = 5;

/** One attempt: true when the head is at `seq` or above afterwards, false when another writer moved it first. */
async function raiseOnce(store: GuardedStore, epoch: string, seq: number): Promise<boolean> {
  const key = headKey(epoch);
  const bytes = recordBytes(headRecord(epoch, seq));
  const current = await store.read(key);
  if (current === null) return (await store.putCreateOnly(key, bytes)).status === 'created';
  try {
    checkHeadRecord(current.record, epoch);
  } catch (error) {
    if (error instanceof CatalogIntegrityError) throw store.fail(error);
    throw error;
  }
  if (current.record.seq >= seq) return true;
  return (await store.putIfMatch(key, bytes, current.token)).status === 'ok';
}

/**
 * Raises the head of `epoch` to `seq` unless it is there already. Best effort against a store that does not answer;
 * a damaged head stops the reader (and is not thrown: the commit it follows is in the journal), and a stopped reader
 * writes nothing.
 */
export async function raiseHead(store: GuardedStore, epoch: string, seq: number): Promise<void> {
  try {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) if (await raiseOnce(store, epoch, seq)) return;
  } catch (error) {
    if (error instanceof CatalogIntegrityError) return void store.fail(error);
    if (!(error instanceof StoreError)) throw error;
  }
}
