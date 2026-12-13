// One byte range of an object, as RFC 9110 §14 reads a `Range: bytes=…` value, for the stores and readers
// that answer ranges themselves (memory, filesystem, `foliwake dev`). An S3 store asks the bucket instead.
//
//   bytes=a-b   a through b; b past the end means the last byte
//   bytes=a-    a through the last byte
//   bytes=-n    the last n bytes; all of them when n is the size or more
//
// A start past the last byte, `bytes=-0` and any range of an empty object cannot be satisfied (416).
// Anything else (several ranges, another unit, b before a) is not one range: it is ignored and the
// whole object is meant (RFC 9110 §14.2 lets a server ignore a Range it does not honour).
import type { StreamResult } from './types.js';

/** What one `Range` value asks of an object of a known size. */
export type ByteRangeAnswer =
  { kind: 'whole' } | { kind: 'range'; start: number; end: number } | { kind: 'unsatisfiable' };

/** The one-range forms. Several ranges, or any other unit, do not match. */
export const ONE_BYTE_RANGE = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/;

const WHOLE: ByteRangeAnswer = { kind: 'whole' };
const UNSATISFIABLE: ByteRangeAnswer = { kind: 'unsatisfiable' };

function fromStart(start: number, lastAsked: number | null, size: number): ByteRangeAnswer {
  if (lastAsked !== null && lastAsked < start) return WHOLE;
  if (start >= size) return UNSATISFIABLE;
  const end = lastAsked === null ? size - 1 : Math.min(lastAsked, size - 1);
  return { kind: 'range', start, end };
}

function suffix(length: number, size: number): ByteRangeAnswer {
  if (length === 0 || size === 0) return UNSATISFIABLE;
  return { kind: 'range', start: Math.max(0, size - length), end: size - 1 };
}

/** The range `value` asks of an object of `size` bytes; no value, or a form not honoured, is the whole. */
export function resolveByteRange(value: string | null | undefined, size: number): ByteRangeAnswer {
  const match = typeof value === 'string' ? ONE_BYTE_RANGE.exec(value) : null;
  if (!match) return WHOLE;
  const [, first, last, suffixLength] = match;
  if (suffixLength !== undefined) return suffix(Number(suffixLength), size);
  return fromStart(Number(first), last === '' ? null : Number(last), size);
}

/** The `Content-Range` value of a range that was answered. */
export function contentRangeOf(start: number, end: number, size: number): string {
  return `bytes ${start}-${end}/${size}`;
}

/** A stream of bytes already in memory. */
export function streamOfBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** getStream()'s answer for an object held whole in memory: the range of `options`, or all of it. */
export function streamFromBytes(
  body: Buffer,
  facts: { token: string | null; contentType: string | null },
  range: string | undefined,
): StreamResult {
  const asked = resolveByteRange(range, body.byteLength);
  if (asked.kind === 'unsatisfiable') return { status: 'unsatisfiable', totalSize: body.byteLength };
  const isRange = asked.kind === 'range';
  const part = isRange ? body.subarray(asked.start, asked.end + 1) : body;
  const contentRange = isRange ? contentRangeOf(asked.start, asked.end, body.byteLength) : null;
  return { status: 'ok', stream: streamOfBytes(part), size: part.byteLength, contentRange, ...facts };
}
