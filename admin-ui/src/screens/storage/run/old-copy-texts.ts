// The words of a cancelled move and of the kept old copy that do not need React: what a cancel deleted and
// left alone, where the old copy is and since when, and what its removal deleted. Kept apart so a test reads
// them without a browser. Counts come from core's results; nothing here is made up.
import type { MoveView } from '../../../api/storage-move-types';
import type {
  CancelStorageMoveResult,
  RemovePreviousStoragePlan,
  RemovePreviousStorageResult,
} from '../../../api/storage-old-copy-types';
import type { PreviousCopy } from '../../../api/storage-types';
import { typedMatches } from '../move/plan-texts';
import { KIND_NAME } from '../storage-kind';
import { fileCount, formatBytes } from '../summary-texts';
import { doneWhen, placeName } from './run-texts';

const counted = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "was" for one, "were" for more. */
const was = (n: number) => (n === 1 ? 'was' : 'were');

/** "The move to Cloudflare R2 was cancelled today at 10:50." */
export function cancelledHeadline(move: MoveView): string {
  return `The move to ${placeName(move, 'to')} was cancelled ${doneWhen(move.finishedAt ?? move.updatedAt)}.`;
}

/** "1,284 files it had added there were deleted. learn still uses this server’s disk." */
export function cancelledLine(site: string, move: MoveView, result: CancelStorageMoveResult | null): string {
  const still = `${site} still uses ${placeName(move, 'from')}.`;
  if (!result) return still;
  const files = counted(result.deleted, 'file', 'files');
  return `${files} it had added there ${was(result.deleted)} deleted. ${still}`;
}

/** "2 refs of the old copy were put back as they were." (a cancelled move back); null for none. */
export function refsRestoredLine(result: CancelStorageMoveResult | null): string | null {
  if (!result || result.refsRestored === 0) return null;
  const n = result.refsRestored;
  return `${counted(n, 'ref', 'refs')} of the old copy ${was(n)} put back as ${n === 1 ? 'it' : 'they'} ${was(n)}.`;
}

/** "3 refs were changed by someone else and left alone."; null when none were. */
export function refsLeftLine(result: CancelStorageMoveResult | null): string | null {
  if (!result || result.refsLeftChanged === 0) return null;
  const n = result.refsLeftChanged;
  return `${counted(n, 'ref', 'refs')} ${was(n)} changed by someone else and left alone.`;
}

/** The old copy's place in running text; with its bucket or folder for the owner. */
export function oldCopyPlace(previous: Pick<PreviousCopy, 'kind' | 'bucket' | 'folder'>): string {
  const kind = KIND_NAME[previous.kind];
  if (previous.bucket) return `${kind}, bucket ${previous.bucket}`;
  if (previous.folder) return `${kind}, folder ${previous.folder}`;
  return kind;
}

/** "3,912 files, 2.4 GB on this server’s disk, folder /data/…, as it was today at 10:46." */
export function oldCopyLine(previous: PreviousCopy): string {
  const amount = `${fileCount(previous.objects)}, ${formatBytes(previous.bytes)}`;
  return `${amount} on ${oldCopyPlace(previous)}, as it was ${doneWhen(previous.asOf)}.`;
}

/** Whether a key variable of the old copy is not set on this server (moving back and removing need both). */
export function oldCopyKeysMissing(previous: Pick<PreviousCopy, 'keys'>): boolean {
  return previous.keys !== null && (previous.keys.keyId === 'missing' || previous.keys.secret === 'missing');
}

/** "Move back to this server’s disk…" */
export function moveBackLabel(previous: PreviousCopy): string {
  return `Move back to ${KIND_NAME[previous.kind]}…`;
}

/** "The old copy was removed: 3,912 files deleted from Cloudflare R2." */
export function removedLine(result: RemovePreviousStorageResult): string {
  return `The old copy was removed: ${fileCount(result.deleted)} deleted from ${KIND_NAME[result.kind]}.`;
}

/** The removal plan as the dialog has it. */
export type RemovePlanRead =
  { state: 'loading' } | { state: 'ready'; plan: RemovePreviousStoragePlan } | { state: 'failed'; message: string };

/** Why the removal cannot be sent yet; null when it can. */
export function removeWhyNot(read: RemovePlanRead, typed: string): string | null {
  if (read.state !== 'ready') return read.state === 'failed' ? 'Read the old copy first.' : 'Reading the old copy…';
  if (read.plan.problem) return 'The old copy can’t be removed now.';
  return typedMatches(typed, read.plan.confirm) ? null : 'Type the site ID first.';
}
