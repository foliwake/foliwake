// Listing a Drive folder and downloading the listed bytes of an image. A download is accepted only when its
// bytes have the checksum the listing gave (sha256Checksum when Drive lists one, else md5Checksum). When they
// differ (the file is still being saved), it is downloaded again after a pause, a bounded number of times, and
// still only the listed bytes are accepted: newer bytes are never served under an older listing.
import { createHash } from 'node:crypto';

import type { OperationContext } from 'foliwake/plugin-api';

import {
  type DriveClient,
  type DriveFile,
  type DriveImage,
  type FolderRef,
  type Read,
  type Refused,
  type SettleTiming,
  failureProblem,
  isCodedFailure,
  problem,
} from './drive-files.js';

const CHILD_FIELDS = 'id,name,mimeType,md5Checksum,sha256Checksum,size,headRevisionId,trashed';
const PAGE_SIZE = 1000;
export const MAX_CHILDREN = 20_000;

/** Downloads per image before it counts as still being saved, and the pause between them. */
export const SETTLE: SettleTiming = Object.freeze({ attempts: 3, delayMs: 4000 });

const md5 = (bytes: Uint8Array): string => createHash('md5').update(bytes).digest('hex');
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/**
 * Whether downloaded bytes are the ones the listing describes: sha256Checksum when Drive lists one
 * (the stronger checksum), else md5Checksum. An image with neither never matches (fail closed).
 */
export const matchesImage = (image: Pick<DriveImage, 'md5' | 'sha256'>, bytes: Uint8Array): boolean =>
  image.sha256 !== null ? sha256(bytes) === image.sha256 : image.md5 !== null && md5(bytes) === image.md5;

function tooManyChildren(): Error {
  const message = `a Drive art folder has more than ${MAX_CHILDREN} files`;
  return Object.assign(new Error(message), { code: 'SOURCE_LIMIT_EXCEEDED', retryable: false });
}

/**
 * Every child of a Drive folder that is not trashed, all pages of the listing.
 * Throws the client's coded failure, or SOURCE_LIMIT_EXCEEDED past MAX_CHILDREN.
 */
export async function listFolder(drive: DriveClient, op: OperationContext, folder: FolderRef): Promise<DriveFile[]> {
  const all: DriveFile[] = [];
  let pageToken: string | null = null;
  do {
    const options = { fields: CHILD_FIELDS, pageSize: PAGE_SIZE };
    const page = await drive.listChildren(op, folder, pageToken, options);
    all.push(...page.files.filter((f) => f.trashed !== true));
    if (all.length > MAX_CHILDREN) throw tooManyChildren();
    pageToken = page.next;
  } while (pageToken !== null);
  return all;
}

/** Resolves after `ms`, or earlier when `op` is cancelled. */
function sleepUnlessCancelled(op: OperationContext, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      op.signal.removeEventListener('abort', done);
      resolve(undefined);
    }
    op.signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * A pause that ends early on cancellation. 'no-time' when the deadline leaves no room for the
 * pause and one more download.
 */
async function pause(op: OperationContext, ms: number): Promise<'done' | 'no-time' | 'cancelled'> {
  if (Date.now() + 2 * ms > op.deadline) return 'no-time';
  await sleepUnlessCancelled(op, ms);
  return op.signal.aborted ? 'cancelled' : 'done';
}

const stillSaving = (handle: string): Refused =>
  problem(
    'SOURCE_CHANGED',
    `${handle} is still being saved to Google Drive: its bytes differ from the Drive listing`,
    'Wait until Google Drive has finished saving the image, then sync again.',
    true,
  );

/** One download: the bytes, null when the file changed meanwhile (a retry), or a Problem. */
async function downloadOnce(
  drive: DriveClient,
  op: OperationContext,
  image: DriveImage,
  what: string,
  maxBytes: number,
): Promise<{ bytes: Uint8Array | null } | Refused> {
  try {
    const bytes = await drive.download(op, image.id, maxBytes, what, { expectedSize: image.size });
    return { bytes: matchesImage(image, bytes) ? bytes : null };
  } catch (error) {
    if (isCodedFailure(error) && error.code === 'SOURCE_CHANGED') return { bytes: null };
    return failureProblem(error, what);
  }
}

/**
 * The listed bytes of an image, after at most `settle.attempts` downloads.
 * @param what names the file in messages
 */
export async function downloadSettled(
  { drive, settle }: { drive: DriveClient; settle: SettleTiming },
  op: OperationContext,
  image: DriveImage,
  what: string,
  maxBytes: number,
): Promise<Read> {
  for (let attempt = 1; ; attempt += 1) {
    const got = await downloadOnce(drive, op, image, what, maxBytes);
    if ('problem' in got) return got;
    if (got.bytes !== null) return { ok: true, image, bytes: got.bytes };
    if (attempt >= settle.attempts) break;
    const waited = await pause(op, settle.delayMs);
    if (waited === 'cancelled') return problem('SOURCE_CANCELLED', 'the operation was cancelled');
    if (waited === 'no-time') break;
  }
  op.logger.warn(`git-markdown: ${what}: the Drive listing and the downloaded bytes still differ`);
  return stillSaving(what);
}
