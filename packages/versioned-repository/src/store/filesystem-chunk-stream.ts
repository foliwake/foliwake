// Reading a streamed object of the filesystem store (filesystem-chunks.ts): whole for get(), or one chunk at a
// time for getStream(), the range asked for included. Every chunk read is checked against its own SHA-256. A whole
// read is also checked against the object's SHA-256: get() before it answers; getStream() before it passes on the
// last chunk, so a reader never receives a complete body that is not the stored one (the stream fails instead).
import { createHash } from 'node:crypto';

import { contentRangeOf, resolveByteRange } from './byte-ranges.js';
import { StoreError } from './errors.js';
import { CHUNK_BYTES, type ChunkTables, type StreamedBody, chunksOf } from './filesystem-chunks.js';
import type { StreamResult } from './types.js';

const chunkCount = (size: number): number => Math.ceil(size / CHUNK_BYTES);

const notWhole = (key: string) =>
  new StoreError('integrity', `${key}: stored chunks do not match the recorded SHA-256`);

/** get(): every chunk, then the whole checked against the object's SHA-256. */
export function wholeOfChunks(chunks: ChunkTables, key: string, body: StreamedBody, sha256: string): Buffer {
  const parts: Buffer[] = [];
  for (let n = 0; n < chunkCount(body.size); n++) parts.push(sizedChunk(chunks, key, body, n));
  const whole = Buffer.concat(parts);
  const isRecorded = whole.byteLength === body.size && createHash('sha256').update(whole).digest('hex') === sha256;
  if (!isRecorded) throw notWhole(key);
  return whole;
}

/** Which bytes a chunk stream passes on: [start, end] of the body, and whether that is all of it. */
interface Span {
  start: number;
  end: number;
  whole: boolean;
}

/** One chunk's part inside the span. */
function partOf(chunk: Buffer, n: number, span: Span): Buffer {
  const offset = n * CHUNK_BYTES;
  return chunk.subarray(Math.max(0, span.start - offset), Math.min(chunk.byteLength, span.end + 1 - offset));
}

// Chunk n of a body of `size` bytes holds CHUNK_BYTES, the last one the rest: any other length is not that body.
function sizedChunk(chunks: ChunkTables, key: string, body: StreamedBody, n: number): Buffer {
  const chunk = chunks.chunk(body.blob, n, key);
  const expected = Math.min(CHUNK_BYTES, body.size - n * CHUNK_BYTES);
  if (chunk.byteLength !== expected) throw notWhole(key);
  return chunk;
}

function chunkStream(chunks: ChunkTables, key: string, body: StreamedBody & { sha256: string }, span: Span) {
  const { first, last } = chunksOf(span.start, span.end);
  const hash = span.whole ? createHash('sha256') : null;
  let n = first;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = sizedChunk(chunks, key, body, n);
      hash?.update(chunk);
      if (n === last && hash && hash.digest('hex') !== body.sha256) throw notWhole(key);
      controller.enqueue(partOf(chunk, n, span));
      if (n === last) controller.close();
      n += 1;
    },
  });
}

/** getStream(): the whole body or the range asked for, read chunk by chunk as the reader pulls. */
export function streamChunks(
  chunks: ChunkTables,
  key: string,
  body: StreamedBody & { sha256: string },
  facts: { token: string; contentType: string | null },
  range: string | undefined,
): StreamResult {
  const asked = resolveByteRange(range, body.size);
  if (asked.kind === 'unsatisfiable') return { status: 'unsatisfiable', totalSize: body.size, totalFrom: 'refusal' };
  const span: Span =
    asked.kind === 'range'
      ? { start: asked.start, end: asked.end, whole: false }
      : { start: 0, end: body.size - 1, whole: true };
  const contentRange = asked.kind === 'range' ? contentRangeOf(asked.start, asked.end, body.size) : null;
  const stream = chunkStream(chunks, key, body, span);
  return { status: 'ok', stream, size: span.end - span.start + 1, contentRange, ...facts };
}
