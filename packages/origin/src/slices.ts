// Slices of a large indexed file (releases-delivery.md §8.6.9): the file cut into spans of 16,384 bytes, each with an
// address of its own (asset-urls.ts) and an answer that any cache may keep. Decided here, from numbers and request
// headers alone: which bytes a slice is, and what a request for it gets. No store, no runtime, so every origin can
// use it; how the bytes and the size are proved is the caller's part (slice-assets.ts).
import { isRangesOnly } from '@foliwake/release-formats/data-files';
import { SLICE_SIZE_WORD } from './asset-urls.js';

/** How a file is cut, as its slice addresses and the offer say it. There is one size. */
export type SliceSize = typeof SLICE_SIZE_WORD;

export const SLICE_BYTES = 16_384;

/** On the ranged answers of a file: its slices can be asked for, in this size. */
export const SLICES_HEADER = 'X-Foliwake-Slices';

// A slice is kept like an image, and nothing on the way may re-encode it: it carries no digest to notice by.
const SLICE_CACHE_CONTROL = 'public, max-age=31536000, immutable, no-transform';

/** Bytes `start` to `end` of a file, both included. */
export interface ByteSpan {
  start: number;
  end: number;
}

/** The bytes of slice `n` of an indexed file of `size` bytes; null when the file has no such slice, or none at all. */
export function sliceSpan(n: number, size: number): ByteSpan | null {
  if (!isRangesOnly('.fwix', size)) return null;
  const start = n * SLICE_BYTES;
  if (start >= size) return null;
  return { start, end: Math.min(start + SLICE_BYTES, size) - 1 };
}

/** The request headers that can change the answer. */
export interface SliceConditions {
  'if-match'?: string | undefined;
  'if-none-match'?: string | undefined;
}

/** An answer's status and headers; `text` is its body, null when the slice's bytes are. */
export interface SliceAnswer {
  status: number;
  headers: Record<string, string | number>;
  text: string | null;
}

const isAnyVersion = (field: string | undefined): boolean => field?.trim() === '*';

/**
 * What a request gets once `length` bytes of the slice were read. A slice has no ETag and no Last-Modified, so
 * RFC 9110 §13.1 leaves two conditions with a meaning: `If-Match` with tags names no version there is (412), and
 * `If-None-Match: *` asks whether there is any (304).
 */
export function sliceAnswer(conditions: SliceConditions, length: number): SliceAnswer {
  const ifMatch = conditions['if-match'];
  if (ifMatch !== undefined && !isAnyVersion(ifMatch)) {
    const headers = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' };
    return { status: 412, headers, text: 'Precondition failed\n' };
  }
  const kept = { 'Cache-Control': SLICE_CACHE_CONTROL, 'X-Content-Type-Options': 'nosniff' };
  if (isAnyVersion(conditions['if-none-match'])) return { status: 304, headers: kept, text: '' };
  const headers = { ...kept, 'Content-Type': 'application/octet-stream', 'Content-Length': length };
  return { status: 200, headers, text: null };
}
