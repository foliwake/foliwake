// The answers of an S3 store's getStream (s3.ts): how many bytes a streamed GET carries, what whole object it is
// part of, and a HEAD's size. A part's length is what its Content-Range names, and Content-Length must agree. A
// whole object without Content-Length (a chunked answer) takes its size from a HEAD. An answer whose length cannot
// be told, or does not agree, is refused and its body cancelled.
import { StoreError } from './errors.js';
import type { HeadResult, StreamResult } from './types.js';

const PART = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;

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

const isOffset = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/** The length a 206's `Content-Range` names, or null when the header is malformed or inconsistent. */
function partLengthOf(contentRange: string | null): number | null {
  const part = PART.exec(contentRange ?? '');
  if (!part) return null;
  const [first, last] = [Number(part[1]), Number(part[2])];
  const total = part[3] === '*' ? null : Number(part[3]);
  const isOrdered = isOffset(first) && isOffset(last) && first <= last;
  const isInside = total === null || (isOffset(total) && last < total);
  return isOrdered && isInside ? last - first + 1 : null;
}

/** The bytes a 206 carries: its `Content-Range`, which `Content-Length`, when sent, must agree with. */
function partLength(key: string, response: Response): number {
  const length = partLengthOf(response.headers.get('content-range'));
  const stated = response.headers.get('content-length');
  const agrees = length !== null && (stated === null || Number(stated) === length);
  if (!agrees) throw new StoreError('unavailable', `get ${key}: the store's range answer is inconsistent`);
  return length;
}

/** The bytes a 200 carries: its `Content-Length`, or else the object's size by a HEAD. */
async function wholeLength(response: Response, head: () => Promise<HeadResult>): Promise<number> {
  const stated = response.headers.get('content-length');
  if (stated !== null) return Number(stated);
  const facts = await head();
  if (facts.status !== 'ok') throw new StoreError('unavailable', 'the object went missing between GET and HEAD');
  return facts.size;
}

// Until the result is returned, the GET's body belongs here: any failure cancels it.
async function lengthOf(key: string, response: Response, head: () => Promise<HeadResult>): Promise<number> {
  try {
    return response.status === 206 ? partLength(key, response) : await wholeLength(response, head);
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
}

/** A 200 or 206 answer as getStream's result; `head` is asked only when a 200 does not state its length. */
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
