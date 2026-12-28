// The bytes of an answer, never more than were wanted: the page holds what a viewer asked for, whatever a server sends.
import { ApiError } from './api-error';

const cutOff = () => new ApiError(0, { code: 'NETWORK', message: 'The file did not arrive whole. Try again.' });

/** The next piece; null at the end. A connection that broke off is told as the end of the file is. */
async function nextPiece(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Uint8Array | null> {
  const { value } = await reader.read().catch((error: unknown) => {
    const isStopped = error instanceof DOMException && error.name === 'AbortError';
    throw isStopped ? error : cutOff();
  });
  return value ?? null;
}

/** Its first `length` bytes; what comes after them is not read. */
export async function readAtMost({ body }: Pick<Response, 'body'>, length: number): Promise<Uint8Array<ArrayBuffer>> {
  if (body === null) throw cutOff();
  const bytes = new Uint8Array(length);
  const reader = body.getReader();
  let at = 0;
  while (at < length) {
    const piece = await nextPiece(reader);
    if (piece === null) throw cutOff();
    const wanted = piece.subarray(0, length - at);
    bytes.set(wanted, at);
    at += wanted.length;
  }
  await reader.cancel();
  return bytes;
}
