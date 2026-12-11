// Bounded downloads of a Drive file's bytes (`files.get?alt=media`): checked against the declared
// Content-Length before reading and while streaming, and against the listed size when one is given.
import type { OperationContext } from 'foliwake/plugin-api';

import { DRIVE_FILES } from './drive-constants.js';
import { failureFor } from './http.js';
import { SourceFailure } from './source-failure.js';

/** An authorized GET (drive.ts authorizedGet). */
export type AuthorizedGet = (
  op: OperationContext,
  url: string,
  what: string,
  accept: string,
  metric?: string,
) => Promise<Response>;

/** download options: the listed size, when there is one. */
export interface DownloadOptions {
  expectedSize?: number | null;
}

/** The listed size when it is a whole number within `maxBytes`, else null. */
function expectedSizeOf(options: DownloadOptions, maxBytes: number): number | null {
  const size = options.expectedSize;
  const valid = typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 && size <= maxBytes;
  return valid ? size : null;
}

/** The size limit failure; `fileTooLarge` tells this file's own size apart from the operation's budgets. */
function tooLarge(what: string, n: number, maxBytes: number): SourceFailure {
  const failure = new SourceFailure('SOURCE_LIMIT_EXCEEDED', `${what} has ${n} bytes (limit ${maxBytes})`, {
    retryable: false,
    fix: 'Use a smaller file.',
  });
  return Object.assign(failure, { fileTooLarge: true });
}

/** The chunks of `body`, read to the end; `check` runs with the running total after each chunk. */
async function readChunks(
  op: OperationContext,
  body: ReadableStream<Uint8Array>,
  what: string,
  check: (total: number) => SourceFailure | null,
): Promise<{ chunks: Uint8Array[]; total: number }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let chunk;
    try {
      chunk = await reader.read();
    } catch {
      if (op.signal.aborted)
        throw new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });
      throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the download was interrupted`, { retryable: true });
    }
    if (chunk.done) break;
    total += chunk.value.byteLength;
    const failure = check(total);
    if (failure) {
      await reader.cancel().catch(() => {});
      throw failure;
    }
    chunks.push(chunk.value);
  }
  return { chunks, total };
}

/** The chunks joined into one array of `total` bytes. */
function joined(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * The bytes of a (non-Google-native) file, at most `maxBytes`: checked against
 * the declared Content-Length before reading and while streaming (a larger
 * file is SOURCE_LIMIT_EXCEEDED with `fileTooLarge: true`).
 * @param what names the file in messages (a path, never a URL)
 * @param options the listed size: when it is within `maxBytes`,
 *   a different Content-Length or body length is SOURCE_CHANGED (retryable), never a size-limit error
 */
export async function download(
  authorizedGet: AuthorizedGet,
  op: OperationContext,
  id: string,
  maxBytes: number,
  what: string,
  options: DownloadOptions = {},
): Promise<Uint8Array> {
  const expected = expectedSizeOf(options, maxBytes);
  // With a listed size within the limit, any other byte count means the file changed after it was listed.
  const changed = () =>
    new SourceFailure('SOURCE_CHANGED', `${what} changed while it was downloaded (Drive listed ${expected} bytes)`, {
      retryable: true,
      fix: 'Sync again when the file is saved.',
    });
  const url = `${DRIVE_FILES}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`;
  const response = await authorizedGet(op, url, what, '*/*', 'drive-download');
  if (response.status !== 200) {
    throw await failureFor(op, response, what, {
      notFound: 'not found, deleted or no longer shared with this source',
      fix404: 'Sync again; if it persists, check that the file still exists and is shared.',
    });
  }
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (expected !== null && Number.isFinite(declared) && declared !== expected) {
    await response.body?.cancel().catch(() => {});
    throw changed();
  }
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge(what, declared, maxBytes);
  }
  if (!response.body) return new Uint8Array(0);
  const check = (total: number) => {
    if (expected !== null && total > expected) return changed();
    if (total > maxBytes) return tooLarge(what, total, maxBytes);
    return null;
  };
  const { chunks, total } = await readChunks(op, response.body, what, check);
  if (expected !== null && total !== expected) throw changed();
  return joined(chunks, total);
}
