// The body of a failed streamed read or HEAD of the S3 adapter (s3.ts), read only as far as an error body can
// need: an S3 error is a short XML document whose <Code> says, for a 404, whether the key or the bucket is
// missing. A longer body is cancelled after ERROR_BODY_MAX_BYTES and marked truncated, so that a failing
// provider or intermediary cannot make a bounded read hold more than this; a caller that cannot tell what a
// truncated answer means fails closed (a 404 is then not "the key is absent").
import { StoreError } from './errors.js';
import { s3ErrorCode } from './s3-errors.js';

/** The most of an error body that is read. */
export const ERROR_BODY_MAX_BYTES = 16 * 1024;

/** A failed answer: its status, headers, the first bytes of its body, and whether more were cancelled. */
export interface ErrorAnswer {
  status: number;
  headers: Headers;
  body: Buffer;
  truncated: boolean;
}

/** The answer's status and headers, and its body read no further than ERROR_BODY_MAX_BYTES. */
export async function boundedErrorBody(response: Response): Promise<ErrorAnswer> {
  const { status, headers } = response;
  if (!response.body) return { status, headers, body: Buffer.alloc(0), truncated: false };
  try {
    const read = await prefixOf(response.body.getReader());
    return { status, headers, ...read };
  } catch (error) {
    throw new StoreError('unavailable', `HTTP ${status}: the error body failed while it arrived`, { cause: error });
  }
}

/**
 * Whether a failed GET says the key is absent: a 404 whose code is not NoSuchBucket (a missing bucket is a
 * misconfiguration). A truncated 404 is not: its code may lie past what was read.
 */
export function isMissingKey(answer: ErrorAnswer): boolean {
  if (answer.status !== 404 || answer.truncated) return false;
  return s3ErrorCode(answer.body.toString('utf8')) !== 'NoSuchBucket';
}

async function prefixOf(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { body: Buffer.concat(chunks, length), truncated: false };
    const room = ERROR_BODY_MAX_BYTES - length;
    chunks.push(value.subarray(0, room));
    length += Math.min(value.byteLength, room);
    if (value.byteLength > room) return { body: await cancelled(reader, chunks, length), truncated: true };
  }
}

async function cancelled(reader: ReadableStreamDefaultReader<Uint8Array>, chunks: Uint8Array[], length: number) {
  await reader.cancel().catch(() => {});
  return Buffer.concat(chunks, length);
}
