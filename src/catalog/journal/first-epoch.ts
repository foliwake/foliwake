// The first use of a store as the home of a journal (docs/contracts/media-catalog.md §2.2): a new epoch, its
// opening as entry 1, then `epoch.json`, written last and create-only. Two writers that start a journal at once
// each write an opening under an epoch of their own; one `epoch.json` is created, and the other epoch is outside
// every reader's path. Only `epoch.json` activates an epoch, and it is written only for an opening that replay
// itself has accepted.
import { type Digest, digestBytes, digestRecord } from '../../shared/canonical.js';
import { StoreError } from '../../store/errors.js';
import { EPOCH_KEY, entryKey } from './keys.js';
import { newEpochId, newRequestId } from './ids.js';
import { Replay } from './replay.js';
import type { GuardedStore } from './guarded-store.js';
import { recordBytes } from './stored.js';
import type { CatalogChange, CatalogEntry, CatalogScope, EpochRecord } from './types.js';

/** How often a create-only write without an answer, whose key a read then finds missing, is sent again. */
const RESENDS = 5;

/** A journal not yet written: its opening, the state after it, and the `epoch.json` that would activate it. */
export interface PreparedJournal {
  opening: CatalogEntry;
  activation: EpochRecord;
  replay: Replay;
}

/** The opening of a journal's first epoch: entry 1, by `by`, at `at`. */
export function firstOpening(scope: CatalogScope, epoch: string, at: string, by: string): CatalogEntry {
  const changes: CatalogChange[] = [{ op: 'epoch.open', previous: null, last_seq: 0, last_entry: null }];
  const request = { id: newRequestId(at), at, by, payload: digestRecord(changes) };
  return { schema: 'catalog-entry/1', scope, epoch, seq: 1, prev: null, request, job: null, changes };
}

/**
 * A new journal for `scope`, checked by replay before anything is written: an opening this reader would refuse
 * throws CatalogIntegrityError here, and the store stays untouched.
 */
export function prepareJournal(scope: CatalogScope, at: string, by: string): PreparedJournal {
  const epoch = newEpochId();
  const opening = firstOpening(scope, epoch, at, by);
  const replay = new Replay(scope);
  replay.apply(opening);
  const entry = digestRecord(opening);
  const activation: EpochRecord = {
    schema: 'catalog-epoch/1',
    scope,
    epoch,
    generation: 1,
    previous: null,
    opening: { seq: 1, entry },
  };
  return { opening, activation, replay };
}

/**
 * A create-only write whose lost answer is settled by reading the key through `settle`, and sent again, identical,
 * while the key is missing. `mayWrite` is asked right before every send and says no to stop quietly (`skipped`); a
 * stopped reader is refused in the guarded store. `created`: the key holds these bytes; `exists`: it holds another
 * valid record (`settle` refuses one that is not). A key still missing after the resends is a retryable failure.
 */
async function createSettled(
  store: GuardedStore,
  key: string,
  bytes: Buffer,
  mayWrite: () => boolean,
  settle: () => Promise<Digest | null>,
) {
  for (let resend = 0; resend <= RESENDS; resend += 1) {
    if (!mayWrite()) return 'skipped';
    try {
      return (await store.putCreateOnly(key, bytes)).status;
    } catch (error) {
      if (!(error instanceof StoreError) || error.kind !== 'ambiguous') throw error;
      const found = await settle();
      if (found !== null) return found === digestBytes(bytes) ? 'created' : 'exists';
    }
  }
  throw new StoreError('unavailable', `${key}: written ${RESENDS + 1} times without an answer, and still missing`);
}

/**
 * Writes a prepared journal: the opening, then `epoch.json`, each send allowed by `mayWrite` first; what the reads
 * that settle a lost answer find goes through the one parser of each record. Once an `epoch.json` is known to exist
 * (this one, or another writer's valid one), `onMarker` records it at once. Resolves when `epoch.json` exists or
 * `mayWrite` stopped the start; the caller reads the journal again and follows it.
 */
export async function startJournal(
  store: GuardedStore,
  prepared: PreparedJournal,
  mayWrite: () => boolean,
  onMarker: () => void,
): Promise<void> {
  const { opening, activation } = prepared;
  const key = entryKey(opening.epoch, opening.seq);
  const settleOpening = async () => (await store.entry(opening.epoch, opening.seq))?.digest ?? null;
  const written = await createSettled(store, key, recordBytes(opening), mayWrite, settleOpening);
  if (written === 'skipped') return;
  if (written !== 'created')
    throw new StoreError('unavailable', `${key}: the opening of a new epoch holds other bytes`);
  const settleMarker = async () => (await store.marker(activation.scope))?.digest ?? null;
  const marked = await createSettled(store, EPOCH_KEY, recordBytes(activation), mayWrite, settleMarker);
  if (marked !== 'skipped') onMarker();
}
