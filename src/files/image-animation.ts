// Whether an image original is animated, read from its container and never from a decode: originals are still images
// only, because the decoder shows the frames of an animation unevenly (one frame of an APNG or an AVIF sequence, not
// always a damaged later frame of a GIF). Each format is walked over its whole bytes:
//
//   GIF    every block, to the trailer: more than one image is an animation; a file cut short is damaged
//   WebP   an animation flag in `VP8X`, or an `ANIM` or `ANMF` chunk
//   AVIF   an image-sequence brand (`avis`, `msf1`) anywhere in `ftyp`, or a top-level `moov` (a track)
//   PNG    an `acTL` chunk before the first image data (APNG)
//
// A JPEG has no animation.

/** What the walk found: a still image, an animation, or a container cut short or malformed. */
export type Frames = 'still' | 'animated' | 'damaged';

const ascii = (bytes: Uint8Array, from: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(from, from + length));

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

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

/** The frames of a GIF, walked from its screen descriptor to its trailer. */
export function gifFrames(bytes: Uint8Array): Frames {
  if (bytes.byteLength < 13) return 'damaged';
  let at = 13 + colourTableBytes(bytes[10] as number);
  let images = 0;
  while (at < bytes.byteLength) {
    const introducer = bytes[at];
    if (introducer === 0x3b) return images === 1 ? 'still' : images > 1 ? 'animated' : 'damaged';
    const next =
      introducer === 0x2c ? afterImage(bytes, at) : introducer === 0x21 ? afterSubBlocks(bytes, at + 2) : null;
    if (introducer === 0x2c) images += 1;
    if (images > 1) return 'animated';
    if (next === null) return 'damaged';
    at = next;
  }
  return 'damaged'; // no trailer: cut short
}

/** The frames of a WebP, by its chunks after the RIFF header. */
export function webpFrames(bytes: Uint8Array): Frames {
  const view = viewOf(bytes);
  for (let at = 12; at + 8 <= bytes.byteLength;) {
    const type = ascii(bytes, at, 4);
    if (type === 'ANIM' || type === 'ANMF') return 'animated';
    if (type === 'VP8X' && ((bytes[at + 8] ?? 0) & 0x02) !== 0) return 'animated';
    const size = view.getUint32(at + 4, true);
    at += 8 + size + (size % 2); // chunks are padded to an even size
  }
  return 'still';
}

const SEQUENCE_BRANDS = new Set(['avis', 'msf1']);

/** The brands of a file type box: the major brand, then every compatible one. */
function brandsOfBox(bytes: Uint8Array, at: number, size: number): string[] {
  const brands = [ascii(bytes, at + 8, 4)];
  for (let brand = at + 16; brand + 4 <= at + size; brand += 4) brands.push(ascii(bytes, brand, 4));
  return brands;
}

/** The size of the box at `at`: 1 says a 64-bit size follows, 0 that it runs to the end of the file. */
function boxSize(bytes: Uint8Array, at: number): number {
  const view = viewOf(bytes);
  const size = view.getUint32(at);
  if (size === 0) return bytes.byteLength - at;
  if (size !== 1) return size;
  return at + 16 <= bytes.byteLength ? Number(view.getBigUint64(at + 8)) : 0;
}

/** The frames of an AVIF, by its top-level boxes. */
export function avifFrames(bytes: Uint8Array): Frames {
  for (let at = 0; at + 8 <= bytes.byteLength;) {
    const size = boxSize(bytes, at);
    const type = ascii(bytes, at + 4, 4);
    if (size < 8 || at + size > bytes.byteLength) return 'damaged';
    if (type === 'moov') return 'animated';
    if (type === 'ftyp' && brandsOfBox(bytes, at, size).some((brand) => SEQUENCE_BRANDS.has(brand))) return 'animated';
    at += size;
  }
  return 'still';
}

const PNG_SIGNATURE_BYTES = 8;

/** The frames of a PNG: an `acTL` chunk before the first image data makes it an APNG. */
export function pngFrames(bytes: Uint8Array): Frames {
  const view = viewOf(bytes);
  for (let at = PNG_SIGNATURE_BYTES; at + 8 <= bytes.byteLength;) {
    const type = ascii(bytes, at + 4, 4);
    if (type === 'acTL') return 'animated';
    if (type === 'IDAT' || type === 'IEND') return 'still';
    at += 12 + view.getUint32(at); // length, type, data, CRC
  }
  return 'damaged';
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
