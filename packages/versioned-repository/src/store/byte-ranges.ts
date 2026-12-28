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

/** The one-range forms; the unit is case-insensitive (RFC 9110 §14.1). Several ranges do not match. */
export const ONE_BYTE_RANGE = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/i;

/** One range as asked, in exact integers: offsets of any length keep their order. */
type AskedRange = { kind: 'from'; first: bigint; last: bigint | null } | { kind: 'suffix'; length: bigint };

const WHOLE: ByteRangeAnswer = { kind: 'whole' };
const UNSATISFIABLE: ByteRangeAnswer = { kind: 'unsatisfiable' };

/** The one range `value` asks for; null for no value, another form, or a last byte before the first. */
function parseOneRange(value: string | null | undefined): AskedRange | null {
  const match = typeof value === 'string' ? ONE_BYTE_RANGE.exec(value) : null;
  if (!match) return null;
  const [, first, last, suffixLength] = match;
  if (suffixLength !== undefined) return { kind: 'suffix', length: BigInt(suffixLength) };
  const asked: AskedRange = { kind: 'from', first: BigInt(first), last: last === '' ? null : BigInt(last) };
  return asked.last !== null && asked.last < asked.first ? null : asked;
}

/**
 * `value` in the one form every reader and store reads alike (`bytes=a-b`, `bytes=a-`, `bytes=-n`, lowercase,
 * no leading zeros), or null when it is not one range a reader honours: the whole file is meant.
 */
export function normalizedByteRange(value: string | null | undefined): string | null {
  const asked = parseOneRange(value);
  if (asked === null) return null;
  if (asked.kind === 'suffix') return `bytes=-${asked.length}`;
  return `bytes=${asked.first}-${asked.last ?? ''}`;
}

/** Both ends of a `bytes=a-b` range as it was sent, before an object's size cuts it; null for every other form. */
export function closedByteRange(value: string | null | undefined): { first: bigint; last: bigint } | null {
  const asked = parseOneRange(value);
  if (asked?.kind !== 'from' || asked.last === null) return null;
  return { first: asked.first, last: asked.last };
}

function fromStart(first: bigint, last: bigint | null, size: number): ByteRangeAnswer {
  const total = BigInt(size);
  if (first >= total) return UNSATISFIABLE;
  const end = last === null || last >= total ? size - 1 : Number(last);
  return { kind: 'range', start: Number(first), end };
}

function suffix(length: bigint, size: number): ByteRangeAnswer {
  if (length === 0n || size === 0) return UNSATISFIABLE;
  const start = length >= BigInt(size) ? 0 : size - Number(length);
  return { kind: 'range', start, end: size - 1 };
}

/** The range `value` asks of an object of `size` bytes; no value, or a form not honoured, is the whole. */
export function resolveByteRange(value: string | null | undefined, size: number): ByteRangeAnswer {
  const asked = parseOneRange(value);
  if (asked === null) return WHOLE;
  if (asked.kind === 'suffix') return suffix(asked.length, size);
  return fromStart(asked.first, asked.last, size);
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

/**
 * getStream()'s answer for an object held whole in memory: the range of `options`, or all of it. `take`: how the bytes
 * to send are had from the body; a store that goes on holding the body copies them, and only them.
 */
export function streamFromBytes(
  body: Buffer,
  facts: { token: string | null; contentType: string | null },
  range: string | undefined,
  take: (part: Buffer) => Buffer = (part) => part,
): StreamResult {
  const asked = resolveByteRange(range, body.byteLength);
  if (asked.kind === 'unsatisfiable') {
    return { status: 'unsatisfiable', totalSize: body.byteLength, totalFrom: 'refusal' };
  }
  const isRange = asked.kind === 'range';
  const part = take(isRange ? body.subarray(asked.start, asked.end + 1) : body);
  const contentRange = isRange ? contentRangeOf(asked.start, asked.end, body.byteLength) : null;
  return { status: 'ok', stream: streamOfBytes(part), size: part.byteLength, contentRange, ...facts };
}
