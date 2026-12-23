// The boxes of an ISO base media file (AVIF), as the signature check (image-signature.ts) and the container walk
// (image-animation.ts) both read them: one parser, so they agree on every header. A box header is a 32-bit size and
// a type; a size of 1 means a 64-bit size follows (a 16-byte header), 0 that the box runs to the end of the file.

export interface BoxHeader {
  type: string;
  /** The whole box, its header included. */
  size: number;
  /** 8, or 16 with a 64-bit size. */
  headerBytes: number;
}

const ascii = (bytes: Uint8Array, from: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(from, from + length));

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/**
 * The header of the box at `at` of a file of `fileBytes` bytes (`bytes` may be its first bytes only); null when the
 * header is cut short or its size is under the header's or past the end of the file.
 */
export function boxHeaderAt(bytes: Uint8Array, at: number, fileBytes: number = bytes.byteLength): BoxHeader | null {
  if (at + 8 > bytes.byteLength) return null;
  const view = viewOf(bytes);
  const type = ascii(bytes, at + 4, 4);
  const small = view.getUint32(at);
  if (small === 0) return { type, size: fileBytes - at, headerBytes: 8 };
  if (small !== 1) return small >= 8 && small <= fileBytes - at ? { type, size: small, headerBytes: 8 } : null;
  if (at + 16 > bytes.byteLength) return null;
  const large = view.getBigUint64(at + 8);
  const fits = large >= 16n && large <= BigInt(fileBytes - at);
  return fits ? { type, size: Number(large), headerBytes: 16 } : null;
}

/**
 * The brands of a file type box at `at`: its major brand, then each compatible one held in `bytes`. Null when the box
 * has no room for the major brand and minor version, or its compatible brands are not whole 4-byte brands.
 */
export function ftypBrands(bytes: Uint8Array, at: number, header: BoxHeader): string[] | null {
  const payload = header.size - header.headerBytes;
  if (header.type !== 'ftyp' || payload < 8 || (payload - 8) % 4 !== 0) return null;
  const start = at + header.headerBytes;
  if (start + 8 > bytes.byteLength) return null;
  const brands = [ascii(bytes, start, 4)];
  const end = Math.min(at + header.size, bytes.byteLength);
  for (let brand = start + 8; brand + 4 <= end; brand += 4) brands.push(ascii(bytes, brand, 4));
  return brands;
}
