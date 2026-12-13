// The answers of an S3 store's getStream (s3.ts): how many bytes a streamed GET carries and what whole object it
// is part of, and a HEAD's size. A store may leave out Content-Length (a chunked answer); the length then comes from the answer's
// Content-Range, or for a whole object from a HEAD, and an answer whose length cannot be told is refused.
import { StoreError } from './errors.js';
import type { HeadResult, StreamResult } from './types.js';

const PART = /^bytes (\d+)-(\d+)\//;

/** The whole object's size in a `Content-Range: bytes a-b/total` or `bytes *\/total` header. */
export function totalSizeOf(response: Response): number | null {
  const total = /\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
  return total ? Number(total[1]) : null;
}

/** A HEAD's size of the object; a HEAD that does not say it is refused rather than read as 0. */
export function headSizeOf(response: Response, key: string): number {
  const length = response.headers.get('content-length');
  if (length === null) throw new StoreError('unavailable', `head ${key}: the store did not say the object's size`);
  return Number(length);
}

/** The bytes the answer carries, as its headers say; null when they do not. */
function statedLengthOf(response: Response): number | null {
  const length = response.headers.get('content-length');
  if (length !== null) return Number(length);
  const part = response.status === 206 ? PART.exec(response.headers.get('content-range') ?? '') : null;
  return part ? Number(part[2]) - Number(part[1]) + 1 : null;
}

async function lengthOf(key: string, response: Response, head: () => Promise<HeadResult>): Promise<number> {
  const stated = statedLengthOf(response);
  if (stated !== null) return stated;
  const facts = response.status === 200 ? await head() : null;
  if (facts?.status === 'ok') return facts.size;
  await response.body?.cancel();
  throw new StoreError('unavailable', `get ${key}: the store did not say how many bytes it sends`);
}

/** A 200 or 206 answer as getStream's result; `head` is asked only when the answer does not state its length. */
export async function openStream(
  key: string,
  response: Response,
  head: () => Promise<HeadResult>,
): Promise<StreamResult> {
  if (response.body === null) throw new StoreError('unavailable', `get ${key}: the store sent no body`);
  return {
    status: 'ok',
    stream: response.body,
    size: await lengthOf(key, response, head),
    token: response.headers.get('etag'),
    contentRange: response.status === 206 ? response.headers.get('content-range') : null,
    contentType: response.headers.get('content-type'),
  };
}
