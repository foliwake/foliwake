// One file of `foliwake dev` answered from an open handle, whole or by one byte range, as an origin answers a
// streamed asset (contract §8.6.2): `Accept-Ranges: bytes`; one range is `206` with `Content-Range`; a range
// past the end is `416` with `Content-Range: bytes */<size>`; any other form is ignored and the whole file
// sent; `If-Range` with any value but the ETag sends the whole file; HEAD ignores Range.
import type { FileHandle } from 'node:fs/promises';
import type { IncomingHttpHeaders, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';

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

function askedRange({ method, headers }: DevRangeRequest, etag: string): string | undefined {
  const ifRange = headers['if-range'];
  const isOtherVersion = ifRange !== undefined && ifRange !== etag;
  return method !== 'GET' || isOtherVersion ? undefined : headers.range;
}

function streamPart(res: ServerResponse, handle: FileHandle, start: number, end: number): void {
  pipeline(handle.createReadStream({ start, end }), res, (error) => {
    if (error) res.destroy(error);
  });
}

function answerUnsatisfiable(res: ServerResponse, file: DevRangedFile, method: string | undefined): void {
  void file.handle.close();
  const headers = { ...BASE_HEADERS, 'Content-Range': `bytes */${file.size}` };
  res.writeHead(416, headers);
  res.end(method === 'HEAD' ? undefined : '');
}

/** Answers `request` from `file`: 200 whole, 206 one range, or 416. */
export function answerDevFile(res: ServerResponse, request: DevRangeRequest, file: DevRangedFile): void {
  const { size, etag } = file;
  const headers = { ...BASE_HEADERS, ...file.headers, ETag: etag, 'Accept-Ranges': 'bytes' };
  const asked = resolveByteRange(askedRange(request, etag), size);
  if (asked.kind === 'unsatisfiable') return answerUnsatisfiable(res, file, request.method);
  if (asked.kind === 'range') {
    const { start, end } = asked;
    const partHeaders = {
      ...headers,
      'Content-Range': contentRangeOf(start, end, size),
      'Content-Length': end - start + 1,
    };
    res.writeHead(206, partHeaders);
    return streamPart(res, file.handle, start, end);
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  if (request.method === 'HEAD' || size === 0) {
    void file.handle.close();
    res.end();
    return;
  }
  streamPart(res, file.handle, 0, size - 1);
}
