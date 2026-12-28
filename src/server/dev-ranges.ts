// One file of `foliwake dev` answered from an open handle, whole or by one byte range, as an origin answers a
// streamed asset (contract §8.6.2): `Accept-Ranges: bytes`; a matching `If-None-Match` is `304`; one range is
// `206` with `Content-Range`; a range past the end is `416` with `Content-Range: bytes */<size>`; any other form
// is ignored and the whole file sent; `If-Range` with any value but the ETag sends the whole file; HEAD ignores
// Range. A large file of a kind delivered by ranges only gets the origins' own decision (contract §8.6.8) and is never
// sent whole: its range is read into memory (2 MiB at most), the file compared once more, and only then sent.
// The handle is closed before an answer without a body, and when the transfer of one with a body ends.
import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import type { IncomingHttpHeaders, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { Transform, type TransformCallback, pipeline } from 'node:stream';

import {
  decideRangesOnly,
  ifNoneMatchHits,
  rangesOnlyAnswer,
  refusalAnswer,
  refusalByForm,
} from '@foliwake/origin/server';
import { contentRangeOf, resolveByteRange } from '@foliwake/versioned-repository/store';

import { BASE_HEADERS, NotFound } from './local-code.js';

/** The open file and what its check found. The handle is closed by the answer. */
export interface DevRangedFile {
  handle: FileHandle;
  size: number;
  /** The SHA-256 of the checked bytes, in hex; the ETag names it. */
  sha256: string;
  headers: OutgoingHttpHeaders;
  /** Those of them that the answer to a range beyond the end has too. Default: none. */
  refusalHeaders?: OutgoingHttpHeaders;
  /** False for a kind delivered without ranges (its registry entry): `Range` is ignored. Default: true. */
  ranges?: boolean;
  /** True for a file too large to be sent whole (data-files.ts isRangesOnly). Default: false. */
  rangesOnly?: boolean;
  /** Whether the open file is still the one that was checked (not written to since). */
  isUnchanged(): Promise<boolean>;
}

type ByteSpan = { start: number; end: number };

export interface DevRangeRequest {
  method: string | undefined;
  headers: IncomingHttpHeaders;
}

/** What to answer: the status and headers, and the bytes to send, if any. */
interface DevAnswer {
  status: number;
  headers: OutgoingHttpHeaders;
  bytes: ByteSpan | null;
  /** The text of a refusal. */
  text?: string;
}

const etagOf = (file: DevRangedFile): string => `"${file.sha256}"`;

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

function partsOnlyAnswer(request: DevRangeRequest, file: DevRangedFile): DevAnswer {
  const facts = { etag: etagOf(file), size: file.size };
  return rangesOnlyAnswer(decideRangesOnly(request, facts), facts, file.headers);
}

function answerOf(request: DevRangeRequest, file: DevRangedFile): DevAnswer {
  if (file.rangesOnly) return partsOnlyAnswer(request, file);
  const { size, headers: fileHeaders } = file;
  const etag = etagOf(file);
  const ranges = file.ranges !== false;
  const headers = { ...BASE_HEADERS, ...fileHeaders, ETag: etag, ...(ranges ? { 'Accept-Ranges': 'bytes' } : {}) };
  const ifNoneMatch = request.headers['if-none-match'];
  if (ifNoneMatchHits(ifNoneMatch, etag)) return { status: 304, headers, bytes: null };
  const asked = resolveByteRange(ranges ? askedRange(request, etag) : undefined, size);
  if (asked.kind === 'unsatisfiable') {
    const unsatisfiable = { ...BASE_HEADERS, ...file.refusalHeaders, 'Content-Range': `bytes */${size}` };
    return { status: 416, headers: unsatisfiable, bytes: null };
  }
  if (asked.kind === 'whole') return wholeAnswer(request, headers, size);
  const { start, end } = asked;
  const range = { 'Content-Range': contentRangeOf(start, end, size), 'Content-Length': end - start + 1 };
  return { status: 206, headers: { ...headers, ...range }, bytes: { start, end } };
}

/**
 * The bytes as read, held to what was checked: counted, hashed when they are the whole file, and the file
 * asked again whether it changed. The newest chunk waits for the next and the last for these checks, so a
 * file written to while it is sent never reaches the reader complete under the old ETag.
 */
function checkedBytes(file: DevRangedFile, { start, end }: ByteSpan): Transform {
  const expected = end - start + 1;
  const hasher = start === 0 && expected === file.size ? createHash('sha256') : null;
  let received = 0;
  let held: Buffer | null = null;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback: TransformCallback) {
      if (chunk.length === 0) return callback(); // an empty chunk must not release the held one
      received += chunk.length;
      hasher?.update(chunk);
      const previous = held;
      held = chunk;
      callback(null, previous ?? undefined);
    },
    flush(callback: TransformCallback) {
      finalCheck(file, received === expected, hasher).then(
        (problem) => callback(problem ? new Error(problem) : null, held ?? undefined),
        (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
      );
    },
  });
}

async function finalCheck(file: DevRangedFile, isFullLength: boolean, hasher: ReturnType<typeof createHash> | null) {
  if (!isFullLength) return 'the file changed while it was sent (another length)';
  if (hasher && hasher.digest('hex') !== file.sha256) return 'the file changed while it was sent (other bytes)';
  return (await file.isUnchanged()) ? null : 'the file changed while it was sent';
}

// The handle is closed once the transfer ended, failed or the reader went away.
function streamBytes(res: ServerResponse, file: DevRangedFile, span: ByteSpan): void {
  const read = file.handle.createReadStream({ ...span, autoClose: false });
  pipeline(read, checkedBytes(file, span), res, (error) => {
    void file.handle.close().catch(() => {});
    if (error) res.destroy(error);
  });
}

/** The bytes of one span, once the open file is known to be still the checked one; NotFound when it changed. */
async function unchangedBytes(file: DevRangedFile, { start, end }: ByteSpan): Promise<Buffer> {
  const bytes = Buffer.alloc(end - start + 1);
  let filled = 0;
  while (filled < bytes.length) {
    const { bytesRead } = await file.handle.read(bytes, filled, bytes.length - filled, start + filled);
    if (bytesRead === 0) throw new NotFound();
    filled += bytesRead;
  }
  if (!(await file.isUnchanged())) throw new NotFound();
  return bytes;
}

// Nothing of a changed file goes out: the headers with the ETag are written after the comparison.
async function sendPart(res: ServerResponse, file: DevRangedFile, answer: DevAnswer & { bytes: ByteSpan }) {
  const bytes = await unchangedBytes(file, answer.bytes).finally(() => file.handle.close());
  res.writeHead(answer.status, answer.headers);
  res.end(bytes);
}

/**
 * Answers a request that a file sent in parts only refuses in any version (a whole GET, say), from its size alone;
 * false when the answer depends on the file.
 */
export function refusedByForm(res: ServerResponse, request: DevRangeRequest, size: number): boolean {
  const refusal = refusalByForm(request, size);
  if (refusal === null) return false;
  const { status, headers, text } = refusalAnswer(refusal, size);
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(text);
  return true;
}

/** Answers `request` from `file`: 304, 200 whole, 206 one range, 416, or 403 for a file sent in parts only. */
export async function answerDevFile(res: ServerResponse, request: DevRangeRequest, file: DevRangedFile): Promise<void> {
  const answer = answerOf(request, file);
  if (answer.bytes === null) {
    await file.handle.close();
    res.writeHead(answer.status, answer.headers);
    res.end(answer.text);
    return;
  }
  if (file.rangesOnly) return sendPart(res, file, { ...answer, bytes: answer.bytes });
  try {
    res.writeHead(answer.status, answer.headers);
    streamBytes(res, file, answer.bytes);
  } catch (error) {
    await file.handle.close();
    throw error;
  }
}
