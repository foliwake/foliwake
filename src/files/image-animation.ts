// The container of an image original, walked over its whole bytes before anything is decoded: whether it ends exactly
// where its structure ends, and whether it is an animation. Originals are still images only, because the decoder shows
// the frames of an animation unevenly (one frame of an APNG or an AVIF sequence, not always a damaged later frame of a
// GIF); and a decoder may accept a file cut short. One rule for every format: a container that does not end exactly
// at a valid structural end is damaged, whatever else it holds; only a whole container can be still or animated.
//
//   GIF    every block, to a trailer that is the last byte; more than one image is an animation
//   PNG    every chunk, its length and CRC, from IHDR to an empty IEND that is the last chunk; `acTL` is an APNG
//   WebP   the RIFF size is the file's, every chunk fits to the end, a `VP8X` is first, ten bytes, its reserved bits
//          0; its animation flag, `ANIM` or `ANMF` is an animation
//   AVIF   every top-level box to the end of the file, exactly one `ftyp` and it first, `meta` and `mdat` present,
//          sizes and 64-bit sizes checked; an image-sequence brand (`avis`, `msf1`) or a `moov` box (a track) is an
//          animation
//
// A JPEG is left to the decoder: it has no animation, and the strict decode refuses one cut short.
import { crc32 } from 'node:zlib';

import { boxHeaderAt, ftypBrands } from './iso-boxes.js';

/** What the walk found: a whole still image, a whole animation, or a container cut short or malformed. */
export type Frames = 'still' | 'animated' | 'damaged';

const ascii = (bytes: Uint8Array, from: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(from, from + length));

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** The verdict of a walk that reached the structural end: animated or still. */
const wholeAs = (isAnimated: boolean): Frames => (isAnimated ? 'animated' : 'still');

// ---------------------------------------------------------------- GIF

/** The end of a run of GIF sub-blocks starting at `at` (after its terminator); null when the file ends first. */
function afterSubBlocks(bytes: Uint8Array, at: number): number | null {
  let next = at;
  while (next < bytes.byteLength) {
    const size = bytes[next] as number;
    if (size === 0) return next + 1;
    next += 1 + size;
  }
  return null;
}

const colourTableBytes = (flags: number): number => (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);

/** The end of an image block (descriptor, local colour table, LZW code size, data); null when cut short. */
function afterImage(bytes: Uint8Array, at: number): number | null {
  if (at + 10 > bytes.byteLength) return null;
  const data = at + 10 + colourTableBytes(bytes[at + 9] as number) + 1; // after the LZW minimum code size
  return data > bytes.byteLength ? null : afterSubBlocks(bytes, data);
}

/** The end of the block at `at`, and whether it is an image; null when it is no block or is cut short. */
function gifBlockAt(bytes: Uint8Array, at: number): { next: number; isImage: boolean } | null {
  const introducer = bytes[at];
  if (introducer === 0x2c) return withNext(afterImage(bytes, at), true);
  if (introducer === 0x21) return withNext(afterSubBlocks(bytes, at + 2), false);
  return null;
}

const withNext = (next: number | null, isImage: boolean) => (next === null ? null : { next, isImage });

/** The frames of a GIF, walked from its screen descriptor to a trailer that is its last byte. */
export function gifFrames(bytes: Uint8Array): Frames {
  if (bytes.byteLength < 13) return 'damaged';
  let at = 13 + colourTableBytes(bytes[10] as number);
  let images = 0;
  while (at < bytes.byteLength) {
    if (bytes[at] === 0x3b) return at + 1 === bytes.byteLength && images > 0 ? wholeAs(images > 1) : 'damaged';
    const block = gifBlockAt(bytes, at);
    if (block === null) return 'damaged';
    if (block.isImage) images += 1;
    at = block.next;
  }
  return 'damaged'; // no trailer: cut short
}

// ---------------------------------------------------------------- PNG

const PNG_SIGNATURE_BYTES = 8;

/** The chunk at `at`: its type, data length and the offset after it; null when it does not fit or its CRC is wrong. */
function pngChunkAt(bytes: Uint8Array, at: number): { type: string; length: number; next: number } | null {
  if (at + 12 > bytes.byteLength) return null;
  const length = viewOf(bytes).getUint32(at);
  const next = at + 12 + length;
  if (length > 0x7fffffff || next > bytes.byteLength) return null;
  const crc = viewOf(bytes).getUint32(at + 8 + length);
  const isIntact = crc32(bytes.subarray(at + 4, at + 8 + length)) === crc;
  return isIntact ? { type: ascii(bytes, at + 4, 4), length, next } : null;
}

/** The frames of a PNG: every chunk from IHDR to an empty IEND that ends the file; `acTL` makes it an APNG. */
export function pngFrames(bytes: Uint8Array): Frames {
  let isAnimated = false;
  for (let at = PNG_SIGNATURE_BYTES; ;) {
    const chunk = pngChunkAt(bytes, at);
    if (chunk === null) return 'damaged';
    if (at === PNG_SIGNATURE_BYTES && chunk.type !== 'IHDR') return 'damaged';
    if (chunk.type === 'acTL') isAnimated = true;
    if (chunk.type !== 'IEND') {
      at = chunk.next;
      continue;
    }
    return chunk.length === 0 && chunk.next === bytes.byteLength ? wholeAs(isAnimated) : 'damaged';
  }
}

// ---------------------------------------------------------------- WebP

const FIRST_CHUNK = 12;
const VP8X_BYTES = 10;
/** The bits of the first VP8X byte that are reserved, and must be 0: the two highest and the lowest. */
const VP8X_RESERVED_BITS = 0xc1;
const VP8X_ANIMATION = 0x02;

/** Whether a `VP8X` chunk is well formed: the first chunk, ten bytes, its reserved bits and bytes all 0. */
function isValidVp8x(bytes: Uint8Array, at: number, size: number): boolean {
  if (at !== FIRST_CHUNK || size !== VP8X_BYTES) return false;
  const flags = bytes[at + 8] as number;
  return (flags & VP8X_RESERVED_BITS) === 0 && bytes[at + 9] === 0 && bytes[at + 10] === 0 && bytes[at + 11] === 0;
}

/** What one WebP chunk says: it is malformed, it marks an animation, or neither. */
function webpChunkVerdict(bytes: Uint8Array, at: number, size: number): 'damaged' | 'animated' | null {
  const type = ascii(bytes, at, 4);
  if (type === 'ANIM' || type === 'ANMF') return 'animated';
  if (type !== 'VP8X') return null;
  if (!isValidVp8x(bytes, at, size)) return 'damaged';
  return ((bytes[at + 8] as number) & VP8X_ANIMATION) !== 0 ? 'animated' : null;
}

/** The frames of a WebP: its RIFF size is the file's, and its chunks, each padded to an even size, fill it exactly. */
export function webpFrames(bytes: Uint8Array): Frames {
  const view = viewOf(bytes);
  if (bytes.byteLength < 20 || view.getUint32(4, true) !== bytes.byteLength - 8) return 'damaged';
  let isAnimated = false;
  for (let at = FIRST_CHUNK; at < bytes.byteLength;) {
    if (at + 8 > bytes.byteLength) return 'damaged';
    const size = view.getUint32(at + 4, true);
    const next = at + 8 + size + (size % 2);
    if (next > bytes.byteLength) return 'damaged';
    const verdict = webpChunkVerdict(bytes, at, size);
    if (verdict === 'damaged') return 'damaged';
    if (verdict === 'animated') isAnimated = true;
    at = next;
  }
  return wholeAs(isAnimated);
}

// ---------------------------------------------------------------- AVIF

const SEQUENCE_BRANDS = new Set(['avis', 'msf1']);

/** The boxes every AVIF holds: its items (`meta`) and their data (`mdat`); without either it is cut short. */
const REQUIRED_BOXES = ['meta', 'mdat'];

/** Whether the first box is a well-formed `ftyp`, and whether its brands name an image sequence; null when not. */
function fileTypeOf(bytes: Uint8Array): { isSequence: boolean } | null {
  const header = boxHeaderAt(bytes, 0);
  const brands = header && ftypBrands(bytes, 0, header);
  return brands ? { isSequence: brands.some((brand) => SEQUENCE_BRANDS.has(brand)) } : null;
}

/** The frames of an AVIF: a well-formed `ftyp` first, then boxes that fill the file and hold `meta` and `mdat`. */
export function avifFrames(bytes: Uint8Array): Frames {
  const fileType = fileTypeOf(bytes);
  if (fileType === null) return 'damaged';
  let isAnimated = fileType.isSequence;
  const seen = new Set<string>();
  for (let at = 0; at < bytes.byteLength;) {
    const header = boxHeaderAt(bytes, at);
    if (header === null) return 'damaged';
    if (header.type === 'ftyp' && at !== 0) return 'damaged'; // one file type box, and only first
    seen.add(header.type);
    if (header.type === 'moov') isAnimated = true;
    at += header.size;
  }
  return REQUIRED_BOXES.every((type) => seen.has(type)) ? wholeAs(isAnimated) : 'damaged';
}

const WALKS: Readonly<Record<string, (bytes: Uint8Array) => Frames>> = Object.freeze({
  '.gif': gifFrames,
  '.webp': webpFrames,
  '.avif': avifFrames,
  '.png': pngFrames,
});

/** The frames of an image original with this canonical extension; a JPEG is always still. */
export function framesOf(ext: string, bytes: Uint8Array): Frames {
  return WALKS[ext]?.(bytes) ?? 'still';
}
