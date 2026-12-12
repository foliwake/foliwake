// readMedia of a git-markdown session: the bytes of an image the scan's pages referenced, from the engine's
// copy of the pinned commit, or from the Drive art folder (drive-media.ts). An image that cannot be read is
// an error tied to the page and line that referenced it.
import type { MediaResult, OperationContext, ReadMediaRequest } from 'foliwake/plugin-api';

import { parseArtHandle } from './art-keys.js';
import { readDriveMedia } from './drive-media.js';
import { isRepositoryFailure, retryAfterOf } from './failures.js';
import { imageProblem } from './image-problem.js';
import { MEDIA_TYPES_FIX, mediaTypeOf } from './media-types.js';
import { isLfsPointer } from './paths.js';
import { UNSUPPORTED_FIX, type SessionTools } from './session-tools.js';

const LFS_FIX = 'Store the image directly in Git (not in LFS).';

/** readMedia of a session. */
export async function readMedia(
  tools: SessionTools,
  request: ReadMediaRequest,
  op: OperationContext,
): Promise<MediaResult> {
  const scan = tools.scanOf(request.scanId);
  if (scan.art?.owns(request.handle)) return readDriveMedia(tools, { art: scan.art }, request, op);
  if (scan.keys && parseArtHandle(request.handle)) return readDriveMedia(tools, { keys: scan.keys }, request, op);
  const file = tools.repoPath(request.handle);
  const users = scan.handles.get(request.handle);
  // The page's reference (file and line) when known, else the image path.
  const origin = users?.get(request.nativeId) ?? tools.fileOrigin(file);
  const { nativeId } = request;
  const fail = (
    code: string,
    message: string,
    fix: string | null = null,
    retryable = false,
    retryAfterMs: number | null = null,
  ): MediaResult => ({
    kind: 'error',
    diagnostic: tools.diagnostic({ code, operation: 'readMedia', nativeId, message, retryable, fix, origin }),
    retryable,
    retryAfterMs,
  });
  const pre = tools.precheck(op);
  if (pre) return fail(pre.code, pre.message, null, pre.retryable);
  // Handles are opaque to the engine; only ones this scan issued are read.
  if (!users) return fail('SOURCE_INVALID_OUTPUT', 'unknown media handle');
  const mediaType = mediaTypeOf(request.handle);
  if (!mediaType) return fail('CONTENT_IMAGE_TYPE', `${file} is not a supported image type`, MEDIA_TYPES_FIX);
  const problem = imageProblem(scan.index, request.handle, op, tools.repoPath);
  if (problem) return fail(problem.code, problem.message, problem.fix);
  const repository = tools.accessOf(op);
  if (typeof repository === 'string') return fail('SOURCE_UNSUPPORTED', repository, UNSUPPORTED_FIX);
  let bytes: Uint8Array;
  try {
    bytes = await repository.read(request.handle, op.limits.maxMediaBytes);
  } catch (error) {
    if (!isRepositoryFailure(error)) throw error;
    return fail(error.code, `${file}: ${error.message}`, null, error.retryable, retryAfterOf(error));
  }
  if (isLfsPointer(bytes)) {
    return fail('SOURCE_UNSUPPORTED', `${file} is a Git LFS pointer; LFS content is not supported`, LFS_FIX);
  }
  return { kind: 'ready', bytes, mediaType, revision: scan.index.pin.commit };
}
