// The first check of an image original: its first bytes are the signature of the type its extension names, so the
// type is the content's and never the name's. The decode of the whole image follows on a check thread
// (image-decode.ts); this check only refuses early, before a thread is asked.
import type { ByteReader } from './byte-reader.js';
import type { FileCheck } from './kinds.js';

/** The bytes the signature check reads: an AVIF file type box lists its brands within them. */
export const IMAGE_HEAD_BYTES = 64;

const ascii = (bytes: Uint8Array, from: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(from, from + length));

const startsWith = (bytes: Uint8Array, signature: readonly number[]): boolean =>
  signature.every((byte, i) => bytes[i] === byte);

const isJpeg = (head: Uint8Array) => startsWith(head, [0xff, 0xd8, 0xff]);
const isPng = (head: Uint8Array) => startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isGif = (head: Uint8Array) => ['GIF87a', 'GIF89a'].includes(ascii(head, 0, 6));
const isWebp = (head: Uint8Array) => ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WEBP';

/** The brands of an ISO file type box at the start (`ftyp`): the major brand, then the compatible ones it holds. */
function brandsOf(head: Uint8Array): string[] {
  if (ascii(head, 4, 4) !== 'ftyp') return [];
  const boxBytes = Math.min(new DataView(head.buffer, head.byteOffset, 4).getUint32(0), head.byteLength);
  const brands = [ascii(head, 8, 4)];
  for (let at = 16; at + 4 <= boxBytes; at += 4) brands.push(ascii(head, at, 4));
  return brands;
}

const isAvif = (head: Uint8Array) => head.byteLength >= 12 && brandsOf(head).some((brand) => /^avi[fs]$/.test(brand));

/** The signature test and the name of each type, by the canonical extension. */
const SIGNATURES: Readonly<Record<string, { test: (head: Uint8Array) => boolean; name: string; a: string }>> =
  Object.freeze({
    '.jpg': { test: isJpeg, name: 'JPEG', a: 'a' },
    '.png': { test: isPng, name: 'PNG', a: 'a' },
    '.gif': { test: isGif, name: 'GIF', a: 'a' },
    '.webp': { test: isWebp, name: 'WebP', a: 'a' },
    '.avif': { test: isAvif, name: 'AVIF', a: 'an' },
  });

/** The name of the image type of a canonical extension: `PNG`. */
export const imageTypeName = (ext: string): string => SIGNATURES[ext]?.name ?? ext;

/** Why an image is refused as damaged or of another type than its extension says. */
export function notThisImage(ext: string, label: string, why = 'its bytes are of another type'): FileCheck {
  const name = imageTypeName(ext);
  const message = `${label} is not ${SIGNATURES[ext]?.a ?? 'a'} ${name} image: ${why}.`;
  const fix = `Export the image again as ${name}, or give the file the extension of its real type.`;
  return { ok: false, code: 'CONTENT_DATA_INVALID', message, fix };
}

/** The signature check of a format with this canonical extension. */
export function signatureCheck(ext: string): (read: ByteReader, label: string) => FileCheck {
  const signature = SIGNATURES[ext];
  if (!signature) throw new Error(`${ext} has no image signature`);
  return (read, label) => (signature.test(read.read(0, IMAGE_HEAD_BYTES)) ? { ok: true } : notThisImage(ext, label));
}

const PNG_SIGNATURE_BYTES = 8;

/** Whether a PNG is animated (APNG): an `acTL` chunk comes before its first image data. */
export function isAnimatedPng(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = PNG_SIGNATURE_BYTES; at + 8 <= bytes.byteLength;) {
    const type = ascii(bytes, at + 4, 4);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    at += 12 + view.getUint32(at); // length, type, data, CRC
  }
  return false;
}
