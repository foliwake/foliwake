// The answers of an S3 store's getStream (s3.ts) to a 200, 206 or 416, and a HEAD's size. A part must be the
// range that was asked for, as its Content-Range names it, with a numeric total, and Content-Length must agree. A
// whole object without Content-Length (a chunked answer) takes its size from a HEAD of the same version (the
// same ETag; an object replaced between them, or no ETag to tell, is refused); a 200 whose Content-Range
// names only a part is refused. A 416 names the total, or a HEAD does, and the result says which (`totalFrom`). An
// answer that cannot be told or does not agree is refused, and its body cancelled (not waited for: a cancellation
// that never ends must not hold a read).
import { resolveByteRange } from './byte-ranges.js';
import { StoreError } from './errors.js';
import type { HeadResult, StreamResult } from './types.js';

/** A HEAD's facts and the version (ETag) they describe; null when the store sent none. */
export type VersionedHead = { status: 'missing' } | (Extract<HeadResult, { status: 'ok' }> & { token: string | null });

/** What answering a streamed GET may need besides the response. */
export interface StreamedGet {
  key: string;
  /** The range asked for, as sent; undefined for the whole object. */
  range: string | undefined;
  head: () => Promise<VersionedHead>;
}

const PART = /^bytes (\d+)-(\d+)\/(\d+)$/i;
const UNSATISFIED = /^bytes \*\/(\d+)$/i;

const DECIMAL = /^\d+$/;

const isOffset = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const refused = (key: string, why: string) => new StoreError('unavailable', `get ${key}: ${why}`);

/** A Content-Length value as a byte count: decimal digits and a safe integer, else null. */
function byteCount(value: string | null): number | null {
  const count = value !== null && DECIMAL.test(value) ? Number(value) : NaN;
  return isOffset(count) ? count : null;
}

/** The Content-Length the answer states: null when it sends none; refused when it is not a byte count. */
function statedLength(response: Response, what: string): number | null {
  const value = response.headers.get('content-length');
  if (value === null) return null;
  const count = byteCount(value);
  if (count === null) throw new StoreError('unavailable', `${what}: the store's Content-Length is not a size`);
  return count;
}

/** A HEAD's size of the object; a HEAD that does not say it, or says no size, is refused rather than read as 0. */
export function headSizeOf(response: Response, key: string): number {
  const size = statedLength(response, `head ${key}`);
  if (size === null) throw new StoreError('unavailable', `head ${key}: the store did not say the object's size`);
  return size;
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
  const stated = statedLength(response, `get ${key}`);
  if (stated !== null && stated !== length) throw refused(key, "the store's Content-Length disagrees");
  return length;
}

/**
 * A 200 is the whole object. A Content-Range beside it must name the whole object, of the stated length: one
 * that names a part (or that cannot be read) contradicts the 200, and the answer is refused, never taken whole.
 * Answers the total it names, or null when there is none.
 */
function wholeRangeTotal(key: string, response: Response, stated: number | null): number | null {
  const contentRange = response.headers.get('content-range');
  if (contentRange === null) return null;
  const part = partOf(contentRange);
  const isWhole = part !== null && part.start === 0 && part.end === part.total - 1;
  const agrees = isWhole && (stated === null || stated === part.total);
  if (!agrees) throw refused(key, `a 200 whose Content-Range ${contentRange} is not the whole object`);
  return part.total;
}

/**
 * The bytes a 200 carries: its `Content-Length`, else the total its Content-Range names, else the object's
 * size by a HEAD of the same version. The body is then held to that size by its reader.
 */
async function wholeLength({ key, head }: StreamedGet, response: Response): Promise<number> {
  const stated = statedLength(response, `get ${key}`);
  const ranged = wholeRangeTotal(key, response, stated);
  if (stated !== null) return stated;
  if (ranged !== null) return ranged;
  const facts = await head();
  if (facts.status !== 'ok') throw refused(key, 'the object went missing between GET and HEAD');
  const token = response.headers.get('etag');
  const isSameVersion = token !== null && facts.token === token;
  if (!isSameVersion) throw refused(key, 'the HEAD that gives the size is not of the version the GET sent');
  return facts.size;
}

// Until the result is returned, the GET's body belongs here: any failure cancels it, and the failure is kept.
async function lengthOf(get: StreamedGet, response: Response): Promise<number> {
  try {
    return response.status === 206 ? partLength(get, response) : await wholeLength(get, response);
  } catch (error) {
    void response.body?.cancel().catch(() => {});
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

/** The size a 416 names, or null when it names none or something that is not a size. */
function namedTotalOf(response: Response): number | null {
  const named = UNSATISFIED.exec(response.headers.get('content-range') ?? '');
  return named ? byteCount(named[1]) : null;
}

// The size a 416 names, or a HEAD's when it names none: not every store says it. A HEAD that finds no object
// makes the read `missing`. A 416 for a range that the size can satisfy is the store's error, not the reader's.
async function unsatisfiable({ key, range, head }: StreamedGet, response: Response): Promise<StreamResult> {
  void response.body?.cancel().catch(() => {});
  const named = namedTotalOf(response);
  const facts = named === null ? await head() : null;
  if (facts?.status === 'missing') return { status: 'missing' };
  const total = named ?? (facts?.status === 'ok' ? facts.size : 0);
  if (resolveByteRange(range, total).kind !== 'unsatisfiable') throw refused(key, `416 for ${range} of ${total} bytes`);
  return { status: 'unsatisfiable', totalSize: total, totalFrom: named === null ? 'metadata' : 'refusal' };
}

/** getStream's result for a 200, 206 or 416 answer. */
export function answerOfStreamedGet(get: StreamedGet, response: Response): Promise<StreamResult> {
  return response.status === 416 ? unsatisfiable(get, response) : openStream(get, response);
}
