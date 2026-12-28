// What a deployed site may answer to a request for one of its files in `foliwake dev --remote` (remote-dev-files.ts):
// the whole file, the range that was asked for, that nothing changed, or that the range lies beyond the end. Each says
// a size and a span, and they are compared with the request before anything is passed on: a player takes the bytes for
// what the headers say. A file that origins send in parts only is held to that rule here too (releases-delivery.md
// §8.6.8), whatever the site does.
import { refusalByForm } from '@foliwake/origin/server';
import { isRangesOnly, rangesOnlyAbove } from '@foliwake/release-formats/data-files';
import { contentRangeOf, resolveByteRange } from '@foliwake/versioned-repository/store';

/** The request as it was sent to the site. */
export interface AskedFile {
  method: 'GET' | 'HEAD';
  /** Of these `Range`, `If-Range` and `If-None-Match` count. */
  headers: Readonly<Record<string, string>>;
}

/** What the answer says of the bytes, or why it is no answer to the request. */
export type CheckedAnswer = { why: string } | { why: null; length: number | null; contentRange: string | null };

const SIZE = /^\d{1,15}$/;
const SHA256_ETAG = /^"[0-9a-f]{64}"$/;
const SPAN = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/;
const BEYOND = /^bytes \*\/(\d{1,15})$/;

const wrong = (why: string): CheckedAnswer => ({ why });
const fits = (length: number | null, contentRange: string | null = null): CheckedAnswer => ({
  why: null,
  length,
  contentRange,
});

const isEncoded = (headers: Headers): boolean => (headers.get('content-encoding') ?? 'identity') !== 'identity';

/** The length the answer states of its body as the file has it; null without one. */
function statedLength(headers: Headers): number | null {
  const value = headers.get('content-length');
  return value === null || isEncoded(headers) ? null : Number(value);
}

/** One file is asked for by its SHA-256, so every ETag that is one has to be the same. */
const isOther = (etag: string | null | undefined, sha256: string): boolean =>
  typeof etag === 'string' && SHA256_ETAG.test(etag) && etag !== `"${sha256}"`;

/** What is wrong with an answer of any status by itself: its headers say two things, or something that is no value. */
function contradiction({ headers: asked }: AskedFile, sha256: string, { status, headers }: Response): string | null {
  const length = headers.get('content-length');
  if (length !== null && !SIZE.test(length)) return 'it stated a length that is no number';
  if (isOther(headers.get('etag'), sha256)) return 'it sent the ETag of another file';
  const hasSpan = headers.get('content-range') !== null;
  if (hasSpan && status !== 206 && status !== 416) return `it named a part of the file in an answer with ${status}`;
  if (status === 206 && isOther(asked['If-Range'], sha256)) return 'it sent a part to a request for another version';
  if (status === 304 && isOther(asked['If-None-Match'], sha256)) return 'it said "not modified" of another version';
  return null;
}

const WHOLE_REFUSED = 'it sent the whole of a file that is sent in parts only';

function checkedWhole({ method }: AskedFile, extension: string, headers: Headers): CheckedAnswer {
  const length = statedLength(headers);
  const hasRule = method === 'GET' && rangesOnlyAbove(extension) !== null;
  if (hasRule && length === null) return wrong('it did not say the size of a file that may be sent in parts only');
  if (hasRule && isRangesOnly(extension, length!)) return wrong(WHOLE_REFUSED);
  return fits(length);
}

function checkedPart({ method, headers: asked }: AskedFile, extension: string, headers: Headers): CheckedAnswer {
  const span = SPAN.exec(headers.get('content-range') ?? '');
  if (span === null || isEncoded(headers)) return wrong('it sent a part of the file without saying which');
  const [start, end, size] = span.slice(1).map(Number) as [number, number, number];
  const due = resolveByteRange(asked.Range, size);
  const isDue = due.kind === 'range' && due.start === start && due.end === end;
  if (!isDue) return wrong(`it sent ${span[0]}, which is not the range that was asked for`);
  const request = { method, headers: { range: asked.Range, 'if-range': asked['If-Range'] } };
  if (isRangesOnly(extension, size) && refusalByForm(request, size) !== null) return wrong(WHOLE_REFUSED);
  const length = end - start + 1;
  const stated = statedLength(headers);
  if (stated !== null && stated !== length) return wrong(`it sent ${stated} bytes as a part of ${length}`);
  return fits(length, contentRangeOf(start, end, size));
}

function checkedBeyond({ headers: asked }: AskedFile, headers: Headers): CheckedAnswer {
  const size = BEYOND.exec(headers.get('content-range') ?? '')?.[1];
  const isDue = size !== undefined && resolveByteRange(asked.Range, Number(size)).kind === 'unsatisfiable';
  return isDue ? fits(null, `bytes */${size}`) : wrong('it refused a range that the file has, or did not say its size');
}

/** The file that was asked for: its SHA-256, and its extension with the dot. */
export interface NamedFile {
  sha256: string;
  extension: string;
}

/** Compares an answer (200, 206, 304 or 416) with the request, and what it says with itself. */
export function checkedAnswer(asked: AskedFile, { sha256, extension }: NamedFile, response: Response): CheckedAnswer {
  const { status, headers } = response;
  const contradicts = contradiction(asked, sha256, response);
  if (contradicts !== null) return wrong(contradicts);
  if (status === 200) return checkedWhole(asked, extension, headers);
  if (status === 206) return checkedPart(asked, extension, headers);
  if (status === 416) return checkedBeyond(asked, headers);
  return asked.headers['If-None-Match'] === undefined
    ? wrong('it said "not modified" to nobody who asked')
    : fits(null);
}

/** The pieces of a body, held to the length its headers state: never more, and an error when they are fewer. */
export async function* ofLength(pieces: AsyncIterable<Uint8Array>, length: number | null): AsyncGenerator<Uint8Array> {
  let count = 0;
  for await (const piece of pieces) {
    count += piece.byteLength;
    if (length !== null && count > length) throw new Error('it sent more bytes than it said');
    yield piece;
  }
  if (length !== null && count !== length) throw new Error('it sent fewer bytes than it said');
}
