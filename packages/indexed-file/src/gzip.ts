// gzip members of format 2 (spec §5.2): a fixed 10-byte header, one raw deflate stream, CRC-32 and size.
// The writer compresses with one pinned pure-JavaScript deflate (fflate, writer profile fwix-writer/1), so the
// same bytes come out on every platform. The reader checks every byte itself.
import { deflateSync } from 'fflate';

import { GZIP_HEADER, GZIP_HEADER_BYTES, GZIP_TRAILER_BYTES, MIN_MEMBER_BYTES } from './constants.js';
import { crc32 } from './crc32.js';
import { damaged } from './errors.js';
import { inflateRawExact } from './inflate.js';

/** The deflate settings of writer profile fwix-writer/1. A change of either is a new profile. */
export const DEFLATE_LEVEL = 6;
export const DEFLATE_MEMORY = 8;

function writeUint32LE(out: Uint8Array, offset: number, value: number): void {
  out[offset] = value & 0xff;
  out[offset + 1] = (value >>> 8) & 0xff;
  out[offset + 2] = (value >>> 16) & 0xff;
  out[offset + 3] = (value >>> 24) & 0xff;
}

export function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0;
}

/** One gzip member of `bytes`, byte for byte the same on every platform. */
export function gzipMember(bytes: Uint8Array): Uint8Array {
  const deflated = deflateSync(bytes, { level: DEFLATE_LEVEL, mem: DEFLATE_MEMORY });
  const out = new Uint8Array(GZIP_HEADER_BYTES + deflated.length + GZIP_TRAILER_BYTES);
  out.set(GZIP_HEADER, 0);
  out.set(deflated, GZIP_HEADER_BYTES);
  const trailer = GZIP_HEADER_BYTES + deflated.length;
  writeUint32LE(out, trailer, crc32(bytes));
  writeUint32LE(out, trailer + 4, bytes.length);
  return out;
}

function checkHeader(member: Uint8Array, where: string): void {
  for (let i = 0; i < GZIP_HEADER_BYTES; i += 1) {
    if (member[i] !== GZIP_HEADER[i]) throw damaged(`${where}: the gzip header is not the one format 2 allows`);
  }
}

/**
 * Inflates one whole member. `cap` is the most bytes it may inflate to; the stated size is checked against it
 * before anything is allocated. Refuses another header, a second member, trailing bytes, a wrong CRC or size.
 */
export function gunzipMember(member: Uint8Array, cap: number, where: string): Uint8Array {
  if (member.length < MIN_MEMBER_BYTES) throw damaged(`${where}: a gzip member is shorter than 20 bytes`);
  checkHeader(member, where);
  const trailer = member.length - GZIP_TRAILER_BYTES;
  const size = readUint32LE(member, trailer + 4);
  if (size > cap) throw damaged(`${where}: inflates to ${size} bytes, more than its cap of ${cap}`);
  const inflated = inflateMember(member, trailer, size, where);
  if (crc32(inflated) !== readUint32LE(member, trailer)) throw damaged(`${where}: the gzip CRC-32 does not match`);
  return inflated;
}

function inflateMember(member: Uint8Array, trailer: number, size: number, where: string): Uint8Array {
  try {
    return inflateRawExact(member, GZIP_HEADER_BYTES, trailer, size);
  } catch (error) {
    if (error instanceof Error) error.message = `${where}: ${error.message}`;
    throw error;
  }
}
