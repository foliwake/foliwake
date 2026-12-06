// The listings of a move: each pass over the source records its objects in the ledger and answers what
// changed since the pass before (the delta a catch-up copies); the target is listed once, before the move
// writes anything, to learn what it already held; the preflight refuses objects the target cannot take.
import type { BucketAdmin, BucketObject } from '../../store/bucket-admin.js';
import {
  type ListingDelta,
  type MoveLedger,
  MoveError,
  OBJECT_TOO_LARGE,
  isMovedKey,
  objectLimitOf,
} from './records.js';

async function* movedObjects(pages: AsyncIterable<BucketObject[]>): AsyncGenerator<BucketObject[]> {
  for await (const page of pages) {
    const kept = page.filter((item) => isMovedKey(item.key));
    if (kept.length > 0) yield kept;
  }
}

/** One listing pass over the source, recorded in the ledger. */
export function listSource(ledger: MoveLedger, moveId: string, source: BucketAdmin): Promise<ListingDelta> {
  return ledger.recordListing(moveId, movedObjects(source.list()));
}

/**
 * Records every key the target held before the move: run once per move, before the first write (the copy
 * refuses to start without it). Later runs (a resume) do nothing, so what this move wrote is never taken for
 * the target's own; a key recorded here stays the target's own whatever pass first lists it in the source.
 */
export function listTargetOnce(ledger: MoveLedger, moveId: string, target: BucketAdmin): Promise<number> {
  return ledger.recordTargetKeys(moveId, movedObjects(target.list()));
}

/** Refuses the move when an object of the source is larger than the target takes. */
export async function checkObjectLimits(ledger: MoveLedger, moveId: string, target: BucketAdmin): Promise<void> {
  const limit = objectLimitOf(target);
  const { largest, overLimit } = await ledger.sizeFacts(moveId, limit);
  if (overLimit === 0) return;
  const what = overLimit === 1 ? 'One file is' : `${overLimit} files are`;
  const message = `${what} larger than the new storage takes (${limit} bytes; the largest has ${largest}).`;
  throw new MoveError(OBJECT_TOO_LARGE, message);
}
