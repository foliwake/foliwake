// The container of an image original, walked over its whole bytes before anything is decoded: whether it ends exactly
// where its structure ends, and whether it is an animation. Originals are still images only, because the decoder shows
// the frames of an animation unevenly (one frame of an APNG or an AVIF sequence, not always a damaged later frame of a
// GIF); and a decoder may accept a file cut short. One rule for every format: a container that does not end exactly
// at a valid structural end is damaged, whatever else it holds; only a whole container can be still or animated.
//
//   GIF    every block, to a trailer that is the last byte; more than one image is an animation
//   PNG    every chunk, its length and CRC, from IHDR to an IEND that is the last chunk; `acTL` is an APNG
//   WebP   the RIFF size is the file's, and every chunk fits to the end; a `VP8X` animation flag, `ANIM` or `ANMF`
//   AVIF   every top-level box to the end of the file, `ftyp` first, `meta` and `mdat` present, sizes and 64-bit
//          sizes checked; an image-sequence brand (`avis`, `msf1`) or a `moov` box (a track) is an animation
//
// A JPEG is left to the decoder: it has no animation, and the strict decode refuses one cut short.
import { crc32 } from 'node:zlib';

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

/** The chunk at `at`: its type and the offset after it; null when it does not fit or its CRC is wrong. */
function pngChunkAt(bytes: Uint8Array, at: number): { type: string; next: number } | null {
  if (at + 12 > bytes.byteLength) return null;
  const length = viewOf(bytes).getUint32(at);
  const next = at + 12 + length;
  if (length > 0x7fffffff || next > bytes.byteLength) return null;
  const crc = viewOf(bytes).getUint32(at + 8 + length);
  return crc32(bytes.subarray(at + 4, at + 8 + length)) === crc ? { type: ascii(bytes, at + 4, 4), next } : null;
}

/** The frames of a PNG: every chunk from IHDR to an IEND that ends the file; an `acTL` chunk makes it an APNG. */
export function pngFrames(bytes: Uint8Array): Frames {
  let isAnimated = false;
  for (let at = PNG_SIGNATURE_BYTES; ;) {
    const chunk = pngChunkAt(bytes, at);
    if (chunk === null) return 'damaged';
    if (at === PNG_SIGNATURE_BYTES && chunk.type !== 'IHDR') return 'damaged';
    if (chunk.type === 'acTL') isAnimated = true;
    if (chunk.type === 'IEND') return chunk.next === bytes.byteLength ? wholeAs(isAnimated) : 'damaged';
    at = chunk.next;
  }
}

// ---------------------------------------------------------------- WebP

const isWebpAnimation = (bytes: Uint8Array, at: number, type: string): boolean =>
  type === 'ANIM' || type === 'ANMF' || (type === 'VP8X' && ((bytes[at + 8] ?? 0) & 0x02) !== 0);

/** The frames of a WebP: its RIFF size is the file's, and its chunks, each padded to an even size, fill it exactly. */
export function webpFrames(bytes: Uint8Array): Frames {
  const view = viewOf(bytes);
  if (bytes.byteLength < 20 || view.getUint32(4, true) !== bytes.byteLength - 8) return 'damaged';
  let isAnimated = false;
  let at = 12;
  while (at < bytes.byteLength) {
    if (at + 8 > bytes.byteLength) return 'damaged';
    const size = view.getUint32(at + 4, true);
    const next = at + 8 + size + (size % 2);
    if (next > bytes.byteLength) return 'damaged';
    if (isWebpAnimation(bytes, at, ascii(bytes, at, 4))) isAnimated = true;
    at = next;
  }
  return wholeAs(isAnimated);
}

// ---------------------------------------------------------------- AVIF

const SEQUENCE_BRANDS = new Set(['avis', 'msf1']);

/** The size of the top-level box at `at`, its 64-bit size or one running to the end included; null when malformed. */
function boxSizeAt(bytes: Uint8Array, at: number): number | null {
  const view = viewOf(bytes);
  if (at + 8 > bytes.byteLength) return null;
  const size = view.getUint32(at);
  if (size === 0) return bytes.byteLength - at;
  if (size !== 1) return size >= 8 ? size : null;
  if (at + 16 > bytes.byteLength) return null;
  const large = view.getBigUint64(at + 8);
  return large >= 16n && large <= BigInt(bytes.byteLength - at) ? Number(large) : null;
}

/** The brands of a file type box: the major brand, then every compatible one. */
function brandsOfBox(bytes: Uint8Array, at: number, size: number): string[] {
  const brands = [ascii(bytes, at + 8, 4)];
  for (let brand = at + 16; brand + 4 <= at + size; brand += 4) brands.push(ascii(bytes, brand, 4));
  return brands;
}

function isAvifAnimation(bytes: Uint8Array, at: number, size: number): boolean {
  const type = ascii(bytes, at + 4, 4);
  if (type === 'moov') return true;
  return type === 'ftyp' && brandsOfBox(bytes, at, size).some((brand) => SEQUENCE_BRANDS.has(brand));
}

/** The boxes every AVIF holds: its items (`meta`) and their data (`mdat`); without either it is cut short. */
const REQUIRED_BOXES = ['meta', 'mdat'];

/** The frames of an AVIF: its top-level boxes, `ftyp` first, fill the file exactly and hold `meta` and `mdat`. */
export function avifFrames(bytes: Uint8Array): Frames {
  let isAnimated = false;
  const seen = new Set<string>();
  for (let at = 0; at < bytes.byteLength;) {
    const size = boxSizeAt(bytes, at);
    if (size === null || at + size > bytes.byteLength) return 'damaged';
    if (at === 0 && (ascii(bytes, 4, 4) !== 'ftyp' || size < 16)) return 'damaged';
    seen.add(ascii(bytes, at + 4, 4));
    if (isAvifAnimation(bytes, at, size)) isAnimated = true;
    at += size;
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
