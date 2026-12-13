// The answers of an S3 store's getStream (s3.ts) to a 200, 206 or 416, and a HEAD's size. A part must be the
// range that was asked for, as its Content-Range names it, with a numeric total, and Content-Length must agree. A
// whole object without Content-Length (a chunked answer) takes its size from a HEAD. A 416 names the total, or a
// HEAD does. An answer that cannot be told or does not agree is refused, and its body cancelled.
import { resolveByteRange } from './byte-ranges.js';
import { StoreError } from './errors.js';
import type { HeadResult, StreamResult } from './types.js';

/** What answering a streamed GET may need besides the response. */
export interface StreamedGet {
  key: string;
  /** The range asked for, as sent; undefined for the whole object. */
  range: string | undefined;
  head: () => Promise<HeadResult>;
}

const PART = /^bytes (\d+)-(\d+)\/(\d+)$/i;
const UNSATISFIED = /^bytes \*\/(\d+)$/i;

const isOffset = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const refused = (key: string, why: string) => new StoreError('unavailable', `get ${key}: ${why}`);

/** A HEAD's size of the object; a HEAD that does not say it is refused rather than read as 0. */
export function headSizeOf(response: Response, key: string): number {
  const length = response.headers.get('content-length');
  if (length === null) throw new StoreError('unavailable', `head ${key}: the store did not say the object's size`);
  return Number(length);
}

/** A 206's offsets and total, or null when its Content-Range is malformed or out of order. */
function partOf(contentRange: string | null): { start: number; end: number; total: number } | null {
  const part = PART.exec(contentRange ?? '');
  if (!part) return null;
  const [start, end, total] = [Number(part[1]), Number(part[2]), Number(part[3])];
  const isOrdered = isOffset(start) && isOffset(end) && isOffset(total) && start <= end && end < total;
  return isOrdered ? { start, end, total } : null;
}

/** The bytes a 206 carries: exactly the range asked for, which Content-Length, when sent, must agree with. */
function partLength({ key, range }: StreamedGet, response: Response): number {
  const part = partOf(response.headers.get('content-range'));
  if (part === null) throw refused(key, "the store's Content-Range is malformed");
  const asked = resolveByteRange(range, part.total);
  const isAsked = asked.kind === 'range' && asked.start === part.start && asked.end === part.end;
  if (!isAsked) throw refused(key, `the store answered ${part.start}-${part.end} for ${range ?? 'no range'}`);
  const length = part.end - part.start + 1;
  const stated = response.headers.get('content-length');
  if (stated !== null && Number(stated) !== length) throw refused(key, "the store's Content-Length disagrees");
  return length;
}

/** The bytes a 200 carries: its `Content-Length`, or else the object's size by a HEAD. */
async function wholeLength({ key, head }: StreamedGet, response: Response): Promise<number> {
  const stated = response.headers.get('content-length');
  if (stated !== null) return Number(stated);
  const facts = await head();
  if (facts.status !== 'ok') throw refused(key, 'the object went missing between GET and HEAD');
  return facts.size;
}

// Until the result is returned, the GET's body belongs here: any failure cancels it, and the failure is kept.
async function lengthOf(get: StreamedGet, response: Response): Promise<number> {
  try {
    return response.status === 206 ? partLength(get, response) : await wholeLength(get, response);
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
}

async function openStream(get: StreamedGet, response: Response): Promise<StreamResult> {
  if (response.body === null) throw refused(get.key, 'the store sent no body');
  return {
    status: 'ok',
    stream: response.body,
    size: await lengthOf(get, response),
    token: response.headers.get('etag'),
    contentRange: response.status === 206 ? response.headers.get('content-range') : null,
    contentType: response.headers.get('content-type'),
  };
}

// The size a 416 names, or a HEAD's when it names none: not every store says it. A HEAD that finds no object
// makes the read `missing`.
async function unsatisfiable({ head }: StreamedGet, response: Response): Promise<StreamResult> {
  await response.body?.cancel().catch(() => {});
  const named = UNSATISFIED.exec(response.headers.get('content-range') ?? '');
  const total = named ? Number(named[1]) : null;
  if (total !== null && isOffset(total)) return { status: 'unsatisfiable', totalSize: total };
  const facts = await head();
  return facts.status === 'ok' ? { status: 'unsatisfiable', totalSize: facts.size } : { status: 'missing' };
}

/** getStream's result for a 200, 206 or 416 answer. */
export function answerOfStreamedGet(get: StreamedGet, response: Response): Promise<StreamResult> {
  return response.status === 416 ? unsatisfiable(get, response) : openStream(get, response);
}
