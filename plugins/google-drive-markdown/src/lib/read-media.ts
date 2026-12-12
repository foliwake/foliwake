// readMedia of a google-drive-markdown scan: an image a page of this scan references, downloaded once per
// scan and returned only with the bytes it was listed with (settle.ts); an image of a Google Docs document
// read in this scan is served as the document reader kept it (readers/doc-page.ts).
import { SourceFailure } from '@foliwake/google-docs/http';
import type { MediaResult, OperationContext, Origin, SourceSession } from 'foliwake/plugin-api';

import type { Scan } from './discovery.js';
import * as errors from './errors.js';
import type { Problem } from './errors.js';
import { imageProblem } from './image-problem.js';
import { MEDIA_TYPES } from './policy.js';
import { isDocMediaHandle, readDocMedia } from './readers/doc-page.js';
import type { Session } from './session.js';
import { downloadSettled, matchesListing } from './settle.js';
import { extensionOf, type Entry } from './tree.js';

type MediaRequest = Parameters<SourceSession['readMedia']>[0];

/** The error result of a media request, with its texts redacted. */
function mediaFailure(
  session: Session,
  request: MediaRequest,
  origin: Origin | null,
  { code, message, fix = null, retryable = false }: Problem,
  retryAfterMs: number | null = null,
): MediaResult {
  return {
    kind: 'error',
    diagnostic: session.safe.diagnostic({
      code,
      operation: 'readMedia',
      nativeId: request.nativeId,
      message,
      retryable,
      fix,
      origin,
    }),
    retryable,
    retryAfterMs,
  };
}

/** The download of one image of this scan: shared by every request for it; a failed one may be retried. */
function downloadOnce(session: Session, scan: Scan, handle: string, entry: Entry, file: string, op: OperationContext) {
  let pending = scan.media.get(handle);
  if (!pending) {
    pending = (async () => {
      const read = await downloadSettled(session.drive, op, entry, op.limits.maxMediaBytes, file, session.settle);
      // Only the listed bytes (sha256Checksum when listed, else md5Checksum): readPage already gave the engine this
      // image's fingerprint from the listing, so a newer version that a retry found waits for the next sync.
      if (!read.settled || !matchesListing(entry, read.bytes)) throw errors.imageStillBeingSaved(file);
      return { bytes: read.bytes, revision: entry.revision };
    })();
    scan.media.set(handle, pending);
    // A failed download may be retried by a later request of this scan.
    pending.catch(() => scan.media.delete(handle));
  }
  return pending;
}

/** One image a page of this scan references: downloaded once per scan, only the listed bytes. */
export async function readMedia(
  session: Session,
  scan: Scan,
  request: MediaRequest,
  op: OperationContext,
): Promise<MediaResult> {
  const { safe } = session;
  if (isDocMediaHandle(request.handle)) return readDocMedia(session, scan, request, op);
  const file = safe.shownPath(request.handle, scan.byPath.get(request.handle)?.id ?? null);
  const users = scan.handles.get(request.handle);
  const origin = users?.get(request.nativeId) ?? safe.fileOrigin(safe.drivePath(request.handle));
  const fail = (problem: Problem, retryAfterMs: number | null = null) =>
    mediaFailure(session, request, origin, problem, retryAfterMs);
  if (op.signal.aborted) return fail(errors.cancelled());
  // Handles are opaque to the engine; only ones this scan issued are read.
  if (!users) return fail(errors.unknownMediaHandle());
  const problem = imageProblem(session, scan, request.handle, op);
  if (problem) return fail(problem);
  const entry = scan.byPath.get(request.handle);
  const mediaType = MEDIA_TYPES[extensionOf(request.handle)];
  if (!entry || !mediaType) return fail(errors.imageType(file, null));
  const pending = downloadOnce(session, scan, request.handle, entry, file, op);
  try {
    const { bytes, revision } = await pending;
    return { kind: 'ready', bytes: new Uint8Array(bytes), mediaType, revision };
  } catch (error) {
    if (!(error instanceof SourceFailure)) throw error;
    return fail(
      { code: error.code, message: error.message, fix: error.fix, retryable: error.retryable },
      error.retryAfterMs,
    );
  }
}
