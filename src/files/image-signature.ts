// The first check of an image original: its first bytes are the signature of the type its extension names, so the
// type is the content's and never the name's. The decode of the whole image follows on a check thread
// (image-decode.ts); this check only refuses early, before a thread is asked.
import type { ByteReader } from './byte-reader.js';
import { boxHeaderAt, ftypBrands } from './iso-boxes.js';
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

/** Whether the first box is a well-formed file type box naming AVIF (`avif`, or `avis` for a sequence). */
function isAvif(head: Uint8Array, fileBytes: number): boolean {
  const header = boxHeaderAt(head, 0, fileBytes);
  const brands = header && ftypBrands(head, 0, header);
  return brands?.some((brand) => /^avi[fs]$/.test(brand)) ?? false;
}

/** The signature test and the name of each type, by the canonical extension. */
type SignatureTest = (head: Uint8Array, fileBytes: number) => boolean;

const SIGNATURES: Readonly<Record<string, { test: SignatureTest; name: string; a: string }>> = Object.freeze({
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
  return (read, label) =>
    signature.test(read.read(0, IMAGE_HEAD_BYTES), read.size) ? { ok: true } : notThisImage(ext, label);
}
