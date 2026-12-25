// The check pass: every copied object is read back from the target and its SHA-256 compared with the hash of
// the bytes the copy read from the source. Our own hash, not the store's ETag: an ETag is no content hash on
// every service, and a local bucket has none. An object this move wrote that differs (or is gone) is copied
// once more and checked again. An object the target held before the move is never deleted or replaced: a
// write-once one fails the check, a ref is a conflict unless the target is this site's own old copy.
import { type Lease, runBounded } from './pool.js';
import { isCatalogKey } from './protected-keys.js';
import {
  JOURNAL_DIVERGED,
  type LedgerObject,
  type MoveLedger,
  MoveError,
  type Place,
  VERIFY_FAILED,
  OBJECT_LIMIT,
} from './records.js';
import { type PassOptions, boundsOf, forEachChunk, progressReporter } from './copy.js';
import {
  SOURCE_MISSING,
  objectSize,
  readWithin,
  sha256Of,
  targetConflict,
  transferObject,
  withRetries,
} from './transfer.js';

export interface VerifyOutcome {
  verified: number;
  /** Objects found different or missing and copied again. */
  recopied: number;
  stopped: boolean;
  /** The most bytes the pass held at one time. */
  peakBytes: number;
}

interface Check {
  ledger: MoveLedger;
  moveId: string;
  from: Place;
  to: Place;
  options: PassOptions;
}

/** Reads back every copied object of the move and marks it verified. */
export async function verifyPass(ledger: MoveLedger, moveId: string, from: Place, to: Place, options: PassOptions) {
  const outcome: VerifyOutcome = { verified: 0, recopied: 0, stopped: false, peakBytes: 0 };
  const check: Check = { ledger, moveId, from, to, options };
  const report = progressReporter(ledger, moveId, options);
  const checkOne = async (object: LedgerObject, lease: Lease): Promise<void> => {
    if (!(await matches(check, object, object.sha256, lease))) {
      if ((await recopy(check, object, lease)) === 'forgotten') return;
      outcome.recopied += 1;
    }
    await ledger.markVerified(moveId, object.key);
    outcome.verified += 1;
    await report();
  };
  outcome.stopped = await forEachChunk(ledger, moveId, 'copied', async (rows) => {
    const pool = await runBounded(rows, boundsOf(options), checkOne);
    outcome.peakBytes = Math.max(outcome.peakBytes, pool.peakBytes);
    return pool.stopped;
  });
  await report(true);
  return outcome;
}

/**
 * Whether the target holds exactly the bytes whose hash is `sha256`. Its size is asked first: an object of
 * another size differs without being read, and the lease covers the body before it is read.
 */
async function matches({ to, options }: Check, object: LedgerObject, sha256: string | null, lease: Lease) {
  const size = await withRetries(() => objectSize(to, object.key), options);
  if (size === null || size !== object.size) return false;
  lease.ensure(size);
  const got = await withRetries(() => readWithin(to.store, object.key, lease), options);
  if (got.status === 'missing') return false;
  return got.body.length === object.size && sha256Of(got.body) === sha256;
}

function verifyFailed(): MoveError {
  const message = 'A file in the new storage differs from the one copied, and it was there before the move.';
  return new MoveError(VERIFY_FAILED, message, { retryable: true });
}

/** A key of the media catalog holds one content for good: other bytes are another journal's. */
function journalDiverged(): MoveError {
  const message = 'The new storage holds another record of a media catalog, and the move never replaces one.';
  return new MoveError(JOURNAL_DIVERGED, message);
}

/** An object the target held before the move that differs now: never replaced (a ref of its own old copy is). */
function refuseTargetOwn(object: LedgerObject, options: PassOptions): void {
  if (!object.mutable) throw verifyFailed();
  if (!options.ownPreviousCopy) throw targetConflict();
}

/**
 * Copies a bad object again and checks it once more. A write-once object this move wrote is deleted first
 * (create-only would keep it); a ref is replaced at its token. A ref the source no longer has is forgotten.
 */
async function recopy(check: Check, object: LedgerObject, lease: Lease) {
  const { ledger, moveId, from, to, options } = check;
  const present = await to.admin.exists(object.key);
  if (present && isCatalogKey(object.key)) throw journalDiverged();
  if (present && !object.wrote) refuseTargetOwn(object, options);
  if (present && !object.mutable) await to.admin.remove([object.key]);
  const transfer = { ...options, limit: OBJECT_LIMIT };
  const again = await transferObject(from, to, object, transfer, lease);
  if (again === SOURCE_MISSING && object.mutable) return forget(ledger, moveId, object.key);
  if (again === SOURCE_MISSING) throw verifyFailed();
  await ledger.markCopied(moveId, object.key, again);
  if (!(await matches(check, { ...object, size: again.size }, again.sha256, lease))) throw verifyFailed();
  return 'copied';
}

async function forget(ledger: MoveLedger, moveId: string, key: string): Promise<'forgotten'> {
  await ledger.forget(moveId, key);
  return 'forgotten';
}
