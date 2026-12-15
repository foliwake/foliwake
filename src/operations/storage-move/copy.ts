// The copy pass: every listed object of the ledger is transferred to the target, a few at a time within a
// byte budget, and marked copied as soon as it is. Objects already copied or checked are not read again, so
// a pass that stopped (a crash, a stop request, a failure) goes on where it was when it runs again.
//
// Mutable objects (refs) are left for the final pass under the site's locks (`mutable: 'skip'`), unless the
// caller holds those locks for the whole move (`mutable: 'copy'`).
//
// Every pass first refuses the move when a listed object is larger than a move copies (listing.ts): an object that
// appeared since the last pass is refused too, before this pass copies anything.
import { checkObjectLimits } from './listing.js';
import { type Lease, runBounded } from './pool.js';
import {
  COPY_CONCURRENCY,
  IN_FLIGHT_BYTES,
  type LedgerObject,
  type MoveCounts,
  type MoveLedger,
  MoveError,
  type ObjectState,
  type Place,
  MOVE_UNKNOWN,
  OBJECT_LIMIT,
  SOURCE_OBJECT_MISSING,
} from './records.js';
import { SOURCE_MISSING, type TransferOptions, bytesHeldBy, transferObject } from './transfer.js';

export interface PassOptions {
  /** True stops taking new objects; those in flight finish. */
  shouldStop?(): boolean;
  /** The move row's counters, at most once a second and at the end. */
  onProgress?(counts: MoveCounts): void;
  concurrency?: number;
  budgetBytes?: number;
  retryDelayMs?: number;
  /**
   * The target is this site's own old copy (a move back, decided by the caller): its refs may be brought up to
   * date. Off by default: a ref the target held before the move that differs is a conflict.
   */
  ownPreviousCopy?: boolean;
  /** Runs right before a ref is written to the target (a move back records what it wrote). */
  onRefWrite?(key: string, sha256: string): void;
}

export interface CopyOptions extends PassOptions {
  mutable: 'skip' | 'copy';
}

export interface CopyOutcome {
  copied: number;
  /** Objects this pass created in the target. */
  wrote: number;
  /** Mutable objects left for a later pass. */
  leftMutable: number;
  /** Mutable objects the source no longer has (forgotten by the ledger). */
  forgotten: number;
  stopped: boolean;
  /** The most bytes the pass held at one time. */
  peakBytes: number;
}

/** Ledger rows read at a time. */
export const CHUNK = 500;
const PROGRESS_EVERY_MS = 1000;

/** Writes the move row's counters at most once a second (and always when `force`). */
export function progressReporter(ledger: MoveLedger, moveId: string, options: PassOptions) {
  let last = 0;
  return async (force = false): Promise<void> => {
    if (!force && Date.now() - last < PROGRESS_EVERY_MS) return;
    last = Date.now();
    const counts = await ledger.refreshCounts(moveId);
    options.onProgress?.(counts);
  };
}

/** Copies every listed object of the move to the target. */
export async function copyPass(ledger: MoveLedger, moveId: string, from: Place, to: Place, options: CopyOptions) {
  await requireTargetListed(ledger, moveId);
  await checkObjectLimits(ledger, moveId);
  const outcome: CopyOutcome = { copied: 0, wrote: 0, leftMutable: 0, forgotten: 0, stopped: false, peakBytes: 0 };
  const transfer: TransferOptions = { ...options, limit: OBJECT_LIMIT };
  const report = progressReporter(ledger, moveId, options);
  const copyOne = async (object: LedgerObject, lease: Lease): Promise<void> => {
    const result = await transferObject(from, to, object, transfer, lease);
    if (result === SOURCE_MISSING) return settleMissing(ledger, moveId, object, outcome);
    await ledger.markCopied(moveId, object.key, result);
    outcome.copied += 1;
    if (result.wrote) outcome.wrote += 1;
    await report();
  };
  outcome.stopped = await forEachChunk(ledger, moveId, 'listed', async (rows) => {
    const work = rows.filter((row) => options.mutable === 'copy' || !row.mutable);
    outcome.leftMutable += rows.length - work.length;
    const pool = await runBounded(work, boundsOf(options), copyOne);
    outcome.peakBytes = Math.max(outcome.peakBytes, pool.peakBytes);
    return pool.stopped;
  });
  await report(true);
  return outcome;
}

/** Runs `each` on the move's objects in `state`, a chunk at a time in key order; answers whether it stopped. */
export async function forEachChunk(
  ledger: MoveLedger,
  moveId: string,
  state: ObjectState,
  each: (rows: LedgerObject[]) => Promise<boolean>,
): Promise<boolean> {
  let after = '';
  for (;;) {
    const rows = await ledger.objectsIn(moveId, state, after, CHUNK);
    if (rows.length === 0) return false;
    after = rows[rows.length - 1]?.key ?? after;
    if (await each(rows)) return true;
  }
}

export function boundsOf(options: PassOptions) {
  return {
    concurrency: options.concurrency ?? COPY_CONCURRENCY,
    budgetBytes: options.budgetBytes ?? IN_FLIGHT_BYTES,
    sizeOf: bytesHeldBy,
    shouldStop: options.shouldStop,
  };
}

/** No copy writes before the target's own keys are recorded: they are what it may never replace. */
async function requireTargetListed(ledger: MoveLedger, moveId: string): Promise<void> {
  const move = await ledger.getMove(moveId);
  if (!move) throw new MoveError(MOVE_UNKNOWN, 'This storage move is not recorded.');
  if (!move.targetListedAt) throw new Error('the target must be listed (listTargetOnce) before the copy');
}

/** A mutable key may be removed from the source (a branch closed); a write-once object may not. */
async function settleMissing(ledger: MoveLedger, moveId: string, object: LedgerObject, outcome: CopyOutcome) {
  if (!object.mutable) {
    throw new MoveError(SOURCE_OBJECT_MISSING, 'A file of the current storage disappeared during the copy.');
  }
  await ledger.forget(moveId, object.key);
  outcome.forgotten += 1;
}
