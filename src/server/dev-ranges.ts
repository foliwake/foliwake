// One file of `foliwake dev` answered from an open handle, whole or by one byte range, as an origin answers a
// streamed asset (contract §8.6.2): `Accept-Ranges: bytes`; a matching `If-None-Match` is `304`; one range is
// `206` with `Content-Range`; a range past the end is `416` with `Content-Range: bytes */<size>`; any other form
// is ignored and the whole file sent; `If-Range` with any value but the ETag sends the whole file; HEAD ignores
// Range. The handle is closed before an answer without a body, and by the stream of one with a body.
import type { FileHandle } from 'node:fs/promises';
import type { IncomingHttpHeaders, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';

import { ifNoneMatchHits } from '@foliwake/origin/server';
import { contentRangeOf, resolveByteRange } from '@foliwake/versioned-repository/store';

import { BASE_HEADERS } from './local-code.js';

/** The open file and what is known of it. The handle is closed by the answer. */
export interface DevRangedFile {
  handle: FileHandle;
  size: number;
  etag: string;
  headers: OutgoingHttpHeaders;
}

export interface DevRangeRequest {
  method: string | undefined;
  headers: IncomingHttpHeaders;
}

/** What to answer: the status and headers, and the bytes to send, if any. */
interface DevAnswer {
  status: number;
  headers: OutgoingHttpHeaders;
  bytes: { start: number; end: number } | null;
}

function askedRange({ method, headers }: DevRangeRequest, etag: string): string | undefined {
  const ifRange = headers['if-range'];
  const isOtherVersion = ifRange !== undefined && ifRange !== etag;
  return method !== 'GET' || isOtherVersion ? undefined : headers.range;
}

function wholeAnswer(request: DevRangeRequest, headers: OutgoingHttpHeaders, size: number): DevAnswer {
  const hasBody = request.method !== 'HEAD' && size > 0;
  const bytes = hasBody ? { start: 0, end: size - 1 } : null;
  return { status: 200, headers: { ...headers, 'Content-Length': size }, bytes };
}

function answerOf(request: DevRangeRequest, { size, etag, headers: fileHeaders }: DevRangedFile): DevAnswer {
  const headers = { ...BASE_HEADERS, ...fileHeaders, ETag: etag, 'Accept-Ranges': 'bytes' };
  const ifNoneMatch = request.headers['if-none-match'];
  if (ifNoneMatchHits(ifNoneMatch, etag)) return { status: 304, headers, bytes: null };
  const asked = resolveByteRange(askedRange(request, etag), size);
  if (asked.kind === 'unsatisfiable') {
    return { status: 416, headers: { ...BASE_HEADERS, 'Content-Range': `bytes */${size}` }, bytes: null };
  }
  if (asked.kind === 'whole') return wholeAnswer(request, headers, size);
  const { start, end } = asked;
  const range = { 'Content-Range': contentRangeOf(start, end, size), 'Content-Length': end - start + 1 };
  return { status: 206, headers: { ...headers, ...range }, bytes: { start, end } };
}

// The read stream closes the handle when it ends, fails or is destroyed with the response.
function streamBytes(res: ServerResponse, handle: FileHandle, { start, end }: { start: number; end: number }): void {
  pipeline(handle.createReadStream({ start, end }), res, (error) => {
    if (error) res.destroy(error);
  });
}

/** Answers `request` from `file`: 304, 200 whole, 206 one range, or 416. */
export async function answerDevFile(res: ServerResponse, request: DevRangeRequest, file: DevRangedFile): Promise<void> {
  const answer = answerOf(request, file);
  if (answer.bytes === null) {
    await file.handle.close();
    res.writeHead(answer.status, answer.headers);
    res.end();
    return;
  }
  res.writeHead(answer.status, answer.headers);
  streamBytes(res, file.handle, answer.bytes);
}
