// Files delivered by ranges only: an indexed file over 8 MiB (release-formats data-files.ts, releases-delivery.md
// §8.6.8). What one request for such a file may get is decided here, for the origins and for `foliwake dev`, from
// the request, the file's ETag and its size alone: before a cache is asked and before a byte of the file is read.
//
// The whole file is never an answer. This stops a download in one go; it does not keep the data secret: whoever may
// read every range can put them together.
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';

import { LONGEST_RANGE_BYTES } from '@foliwake/release-formats/data-files';
import { closedByteRange, contentRangeOf } from '@foliwake/versioned-repository/store';
import { NO_STORE_TEXT_HEADERS, ifNoneMatchHits } from './responses.js';

/** What a request asks: its method (GET or HEAD) and headers. */
export interface RangesOnlyRequest {
  method: string | undefined;
  headers: IncomingHttpHeaders;
}

/** The file it is asked of. */
export interface RangesOnlyFile {
  etag: string;
  size: number;
}

/** The answer due: `head` (the size, no body), one span of bytes, or an answer without any of the file. */
export type RangesOnlyDecision =
  | { kind: 'head' }
  | { kind: 'not-modified' }
  | { kind: 'range'; start: number; end: number }
  | { kind: 'unsatisfiable' }
  | { kind: 'refused' };

const REFUSED: RangesOnlyDecision = { kind: 'refused' };

/** The body of a refusal, one line. */
export const RANGES_ONLY_REFUSAL = [
  'This file is sent in parts only:',
  `ask for one range with both ends, at most ${LONGEST_RANGE_BYTES} bytes.\n`,
].join(' ');

/** No cache keeps any answer: one that joins parts could otherwise send the whole file itself. */
const NO_STORE = { 'Cache-Control': 'no-store' };

// Both ends are checked as they were sent: a range the end of the file would shorten is still too long.
function askedSpan(range: string | undefined, size: number): RangesOnlyDecision {
  const asked = closedByteRange(range);
  if (asked === null || asked.last - asked.first >= BigInt(LONGEST_RANGE_BYTES)) return REFUSED;
  if (asked.first >= BigInt(size)) return { kind: 'unsatisfiable' };
  const end = asked.last >= BigInt(size) ? size - 1 : Number(asked.last);
  return { kind: 'range', start: Number(asked.first), end };
}

// `If-Range` with any value but this file's ETag asks for the whole file, which is refused.
function decideGet(headers: IncomingHttpHeaders, { etag, size }: RangesOnlyFile): RangesOnlyDecision {
  const ifRange = headers['if-range'];
  if (ifRange !== undefined && ifRange !== etag) return REFUSED;
  return askedSpan(headers.range, size);
}

/** What `request` gets of a file that is delivered by ranges only. */
export function decideRangesOnly(request: RangesOnlyRequest, file: RangesOnlyFile): RangesOnlyDecision {
  const decision = request.method === 'HEAD' ? { kind: 'head' as const } : decideGet(request.headers, file);
  const isAllowed = decision.kind === 'head' || decision.kind === 'range';
  const isHeld = ifNoneMatchHits(request.headers['if-none-match'], file.etag);
  return isAllowed && isHeld ? { kind: 'not-modified' } : decision;
}

/** An answer's status, headers and text; `bytes`: the span of the file that is its body instead. */
export interface RangesOnlyAnswer {
  status: number;
  headers: OutgoingHttpHeaders;
  text: string;
  bytes: { start: number; end: number } | null;
}

const withoutBytes = (status: number, headers: OutgoingHttpHeaders, text = ''): RangesOnlyAnswer => ({
  status,
  headers,
  text,
  bytes: null,
});

/** The decision as a response. `fileHeaders`: the file's type and what else its format is served with. */
export function rangesOnlyAnswer(
  decision: RangesOnlyDecision,
  { etag, size }: RangesOnlyFile,
  fileHeaders: OutgoingHttpHeaders,
): RangesOnlyAnswer {
  if (decision.kind === 'refused') return withoutBytes(403, NO_STORE_TEXT_HEADERS, RANGES_ONLY_REFUSAL);
  if (decision.kind === 'unsatisfiable') return withoutBytes(416, { ...NO_STORE, 'Content-Range': `bytes */${size}` });
  const base = { 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes' };
  const headers = { ...fileHeaders, ...base, ...NO_STORE, ETag: etag };
  if (decision.kind === 'not-modified') return withoutBytes(304, headers);
  if (decision.kind === 'head') return withoutBytes(200, { ...headers, 'Content-Length': size });
  const { start, end } = decision;
  const part = { 'Content-Range': contentRangeOf(start, end, size), 'Content-Length': end - start + 1 };
  return { status: 206, headers: { ...headers, ...part }, text: '', bytes: { start, end } };
}
