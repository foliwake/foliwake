// The check pass: every copied object is read back from the target and its SHA-256 compared with the hash of
// the bytes the copy read from the source. Our own hash, not the store's ETag: an ETag is no content hash on
// every service, and a local bucket has none. An object this move wrote that differs (or is gone) is copied
// once more and checked again; an object the target held before the move is never replaced: the pass fails.
import { runBounded } from './pool.js';
import { type LedgerObject, type MoveLedger, MoveError, type Place, VERIFY_FAILED, objectLimitOf } from './records.js';
import { type PassOptions, boundsOf, forEachChunk, progressReporter } from './copy.js';
import { SOURCE_MISSING, sha256Of, transferObject, withRetries } from './transfer.js';

export interface VerifyOutcome {
  verified: number;
  /** Objects found different or missing and copied again. */
  recopied: number;
  stopped: boolean;
}

/** Reads back every copied object of the move and marks it verified. */
export async function verifyPass(ledger: MoveLedger, moveId: string, from: Place, to: Place, options: PassOptions) {
  const outcome: VerifyOutcome = { verified: 0, recopied: 0, stopped: false };
  const report = progressReporter(ledger, moveId, options);
  const checkOne = async (object: LedgerObject): Promise<void> => {
    if (!(await matches(to, object, object.sha256, options))) {
      if ((await recopy(ledger, moveId, from, to, object, options)) === 'forgotten') return;
      outcome.recopied += 1;
    }
    await ledger.markVerified(moveId, object.key);
    outcome.verified += 1;
    await report();
  };
  outcome.stopped = await forEachChunk(ledger, moveId, 'copied', async (rows) => {
    return (await runBounded(rows, boundsOf(options), checkOne)).stopped;
  });
  await report(true);
  return outcome;
}

/** Whether the target holds exactly the bytes whose hash is `sha256`. */
async function matches(to: Place, object: LedgerObject, sha256: string | null, options: PassOptions) {
  const got = await withRetries(() => to.store.get(object.key), options);
  if (got.status === 'missing') return false;
  return got.body.length === object.size && sha256Of(got.body) === sha256;
}

function verifyFailed(): MoveError {
  const message = 'A file in the new storage differs from the one copied, and it was there before the move.';
  return new MoveError(VERIFY_FAILED, message, { retryable: true });
}

/**
 * Copies a bad object again and checks it once more. A write-once object this move wrote is deleted first
 * (create-only would keep it); a mutable one is replaced at its token. A mutable key the source no longer
 * has is forgotten.
 */
async function recopy(
  ledger: MoveLedger,
  moveId: string,
  from: Place,
  to: Place,
  object: LedgerObject,
  options: PassOptions,
) {
  const present = await to.admin.exists(object.key);
  if (present && !object.wrote && !object.mutable) throw verifyFailed();
  if (present && !object.mutable) await to.admin.remove([object.key]);
  const transfer = { limit: objectLimitOf(to.admin), retryDelayMs: options.retryDelayMs };
  const again = await transferObject(from.store, to.store, object, transfer);
  if (again === SOURCE_MISSING && object.mutable) return forget(ledger, moveId, object.key);
  if (again === SOURCE_MISSING) throw verifyFailed();
  await ledger.markCopied(moveId, object.key, again);
  if (!(await matches(to, { ...object, size: again.size }, again.sha256, options))) throw verifyFailed();
  return 'copied';
}

async function forget(ledger: MoveLedger, moveId: string, key: string): Promise<'forgotten'> {
  await ledger.forget(moveId, key);
  return 'forgotten';
}
