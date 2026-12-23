// Moves the head of an epoch up to an entry that is known to exist (docs/contracts/media-catalog.md §3.1): over
// the token read, and only upward. The head is a hint: losing this write loses nothing, so a store error here is
// not the caller's error, and a head this writer cannot read is left for the reader to report.
import { StoreError } from '../../store/errors.js';
import type { Store } from '../../store/types.js';
import { CatalogIntegrityError } from '../rules/values.js';
import { headKey } from './keys.js';
import { checkHeadRecord, headRecord } from './markers.js';
import { JSON_TYPE, readStored, recordBytes } from './stored.js';
import type { HeadRecord } from './types.js';

const ATTEMPTS = 5;

/** Whether `record` is a head of `epoch`; one that is not is left as it is, for the reader to report. */
function isHead(record: unknown, epoch: string): record is HeadRecord {
  try {
    checkHeadRecord(record, epoch);
    return true;
  } catch (error) {
    if (error instanceof CatalogIntegrityError) return false;
    throw error;
  }
}

/** One attempt: true when the head is at `seq` or above afterwards, false when another writer moved it first. */
async function raiseOnce(store: Store, epoch: string, seq: number, mayWrite: () => boolean): Promise<boolean> {
  const key = headKey(epoch);
  const bytes = recordBytes(headRecord(epoch, seq));
  const current = await readStored(store, key);
  if (!mayWrite()) return true;
  if (current === null) return (await store.putCreateOnly(key, bytes, JSON_TYPE)).status === 'created';
  const { record } = current;
  if (!isHead(record, epoch) || record.seq >= seq) return true;
  return (await store.putIfMatch(key, bytes, current.token, JSON_TYPE)).status === 'ok';
}

/** Raises the head of `epoch` to `seq` unless it is there already; best effort, and never once `mayWrite` says no. */
export async function raiseHead(store: Store, epoch: string, seq: number, mayWrite = () => true): Promise<void> {
  try {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) if (await raiseOnce(store, epoch, seq, mayWrite)) return;
  } catch (error) {
    if (!(error instanceof StoreError) && !(error instanceof CatalogIntegrityError)) throw error;
  }
}
