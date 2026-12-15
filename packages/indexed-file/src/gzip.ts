// gzip members of format 2 (spec §5.2): a fixed 10-byte header, one raw deflate stream, CRC-32 and size.
// The writer compresses with one pinned pure-JavaScript deflate (fflate, writer profile fwix-writer/1), so the
// same bytes come out on every platform. The reader checks every byte itself.
import { deflateSync } from 'fflate';

import { GZIP_HEADER, GZIP_HEADER_BYTES, GZIP_TRAILER_BYTES, gzipBound, MIN_MEMBER_BYTES } from './constants.js';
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

const STORED_BLOCK = 65_535;

/**
 * Raw deflate of `bytes` in stored blocks of 65 535 bytes, the last one shorter (one empty block for no bytes).
 * The profile's fallback when fflate's output would pass the format's cap (incompressible data).
 */
export function storedDeflate(bytes: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(bytes.length / STORED_BLOCK));
  const out = new Uint8Array(bytes.length + 5 * blocks);
  let at = 0;
  for (let i = 0; i < blocks; i += 1) {
    const start = i * STORED_BLOCK;
    const length = Math.min(STORED_BLOCK, bytes.length - start);
    out[at] = i === blocks - 1 ? 1 : 0;
    out[at + 1] = length & 0xff;
    out[at + 2] = length >>> 8;
    out[at + 3] = ~length & 0xff;
    out[at + 4] = (~length >>> 8) & 0xff;
    out.set(bytes.subarray(start, start + length), at + 5);
    at += 5 + length;
  }
  return out;
}

function deflateWithinBound(bytes: Uint8Array): Uint8Array {
  const deflated = deflateSync(bytes, { level: DEFLATE_LEVEL, mem: DEFLATE_MEMORY });
  const fits = GZIP_HEADER_BYTES + deflated.length + GZIP_TRAILER_BYTES <= gzipBound(bytes.length);
  return fits ? deflated : storedDeflate(bytes);
}

/**
 * One gzip member of `bytes`, byte for byte the same on every platform, never larger than `gzipBound` of its
 * length: fflate's output, or stored blocks when that would be larger.
 */
export function gzipMember(bytes: Uint8Array): Uint8Array {
  const deflated = deflateWithinBound(bytes);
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
  if (member.length > gzipBound(size)) throw damaged(`${where}: a gzip member larger than the bound of its size`);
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
