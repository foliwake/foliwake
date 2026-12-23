// The first use of a store as the home of a journal (docs/contracts/media-catalog.md §2.2): a new epoch, its
// opening as entry 1, then `epoch.json`, written last and create-only. Two writers that start a journal at once
// each write an opening under an epoch of their own; one `epoch.json` is created, and the other epoch is outside
// every reader's path. Only `epoch.json` activates an epoch.
import { digestRecord } from '../../shared/canonical.js';
import { StoreError } from '../../store/errors.js';
import type { Store } from '../../store/types.js';
import { EPOCH_KEY, entryKey } from './keys.js';
import { newEpochId, newRequestId } from './ids.js';
import { JSON_TYPE, recordBytes } from './stored.js';
import type { CatalogChange, CatalogEntry, CatalogScope, EpochRecord } from './types.js';

/** The opening of a journal's first epoch: entry 1, by `by`, at `at`. */
export function firstOpening(scope: CatalogScope, epoch: string, at: string, by: string): CatalogEntry {
  const changes: CatalogChange[] = [{ op: 'epoch.open', previous: null, last_seq: 0, last_entry: null }];
  const request = { id: newRequestId(at), at, by, payload: digestRecord(changes) };
  return { schema: 'catalog-entry/1', scope, epoch, seq: 1, prev: null, request, job: null, changes };
}

/** Writes a create-only record; a lost answer is settled by reading the key: true when it holds these bytes. */
async function created(store: Store, key: string, bytes: Buffer): Promise<boolean> {
  try {
    return (await store.putCreateOnly(key, bytes, JSON_TYPE)).status === 'created';
  } catch (error) {
    if (!(error instanceof StoreError) || error.kind !== 'ambiguous') throw error;
    const found = await store.get(key);
    return found.status === 'ok' && found.body.equals(bytes);
  }
}

/**
 * Starts the journal of a store that has none. Resolves when `epoch.json` exists, whoever wrote it; the caller
 * reads the journal again. A lost answer of the opening is settled by a read, so an opening is written once.
 */
export async function startJournal(store: Store, scope: CatalogScope, at: string, by: string): Promise<void> {
  const epoch = newEpochId();
  const opening = firstOpening(scope, epoch, at, by);
  const openingBytes = recordBytes(opening);
  if (!(await created(store, entryKey(epoch, 1), openingBytes))) {
    throw new StoreError('unavailable', `${entryKey(epoch, 1)}: the opening of a new epoch was not written`);
  }
  const record: EpochRecord = {
    schema: 'catalog-epoch/1',
    scope,
    epoch,
    generation: 1,
    previous: null,
    opening: { seq: 1, entry: digestRecord(opening) },
  };
  await created(store, EPOCH_KEY, recordBytes(record));
}
