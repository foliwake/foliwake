// The listings of a move: each pass over the source records its objects in the ledger and answers what
// changed since the pass before (the delta a catch-up copies); the target is listed once, before the move
// writes anything, to learn what it already held; checkObjectLimits refuses objects a move cannot copy.
import type { BucketAdmin, BucketObject } from '../../store/bucket-admin.js';
import {
  type ListingDelta,
  type MoveLedger,
  MoveError,
  OBJECT_LIMIT,
  OBJECT_TOO_LARGE,
  isMovedKey,
  isWrittenKey,
} from './records.js';

async function* objectsOf(pages: AsyncIterable<BucketObject[]>, isWanted: (key: string) => boolean) {
  for await (const page of pages) {
    const kept = page.filter((item) => isWanted(item.key));
    if (kept.length > 0) yield kept;
  }
}

/** One listing pass over the source, recorded in the ledger. */
export function listSource(ledger: MoveLedger, moveId: string, source: BucketAdmin): Promise<ListingDelta> {
  return ledger.recordListing(moveId, objectsOf(source.list(), isMovedKey));
}

/**
 * Records every key the target held before the move: run once per move, before the first write (the copy
 * refuses to start without it). Later runs (a resume) do nothing, so what this move wrote is never taken for
 * the target's own; a key recorded here stays the target's own whatever pass first lists it in the source.
 */
export function listTargetOnce(ledger: MoveLedger, moveId: string, target: BucketAdmin): Promise<number> {
  return ledger.recordTargetKeys(moveId, objectsOf(target.list(), isWrittenKey));
}

const TOO_LARGE_ADVICE =
  'The site stays on its present storage: cancel this move. Such a site can move once a move streams large files.';

/** Refuses the move when an object still to copy is larger than a move copies (one copied before counts no more). */
export async function checkObjectLimits(ledger: MoveLedger, moveId: string): Promise<void> {
  const { largest, overLimit } = await ledger.sizeFacts(moveId, OBJECT_LIMIT);
  if (overLimit === 0) return;
  const what = overLimit === 1 ? 'One file is' : `${overLimit} files are`;
  const sizes = `${what} larger than a storage move copies (${OBJECT_LIMIT} bytes; the largest has ${largest}).`;
  throw new MoveError(OBJECT_TOO_LARGE, `${sizes} ${TOO_LARGE_ADVICE}`);
}
