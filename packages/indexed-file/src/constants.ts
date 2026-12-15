// Fixed numbers of format 2 (spec §2 and §10; the spec is docs/contracts/indexed-file.md). Every reader check
// and every writer rule uses these.

export const MAGIC = 'FWIXFILE';
export const FORMAT_VERSION = 2;
export const FORMAT_NAME = 'fwix/2';
export const HEADER_BYTES = 96;
export const COMPRESSION_GZIP = 1;

/** The first request of a reader: header, meta and root index always fit in it. */
export const OPEN_WINDOW = 65_536;

export const MIN_BLOCK_SIZE = 4_096;
export const MAX_BLOCK_SIZE = 1_048_576;
export const DEFAULT_BLOCK_SIZE = 16_384;

/** A data block inflates to at most this many bytes, whatever the block size (one record may be this large). */
export const MAX_BLOCK_INFLATED = 1_048_576;
export const MAX_RECORD_BYTES = 1_048_576;
export const MAX_ROOT_INFLATED = 262_144;

export const MIN_META_BYTES = 2;
export const MAX_META_BYTES = 8_192;
export const MAX_KEY_BYTES = 1_024;
export const MAX_KEY_COMPONENTS = 8;
export const MAX_KEY_WIDTH = 64;

/** The smallest gzip member: 10 header bytes, 2 bytes of deflate, 8 trailer bytes. */
export const MIN_MEMBER_BYTES = 20;
export const GZIP_HEADER = Uint8Array.of(0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff);
export const GZIP_HEADER_BYTES = 10;
export const GZIP_TRAILER_BYTES = 8;

/** Varints: unsigned LEB128, shortest form, at most 8 bytes, at most 2^53 − 1. */
export const MAX_VARINT_BYTES = 8;

/** Nesting depth of a row payload: the group array, the row object, then 16 levels of a `json` value. */
export const MAX_PAYLOAD_DEPTH = 18;

/**
 * The acceptance cap for a gzip member of `n` inflated bytes: the size of `n` bytes in stored deflate blocks
 * plus gzip framing. It is a bound this format sets, not a property of every valid deflate stream.
 */
export function gzipBound(n: number): number {
  return n + 5 * (Math.floor(n / 65_535) + 1) + GZIP_HEADER_BYTES + GZIP_TRAILER_BYTES;
}

/** The largest compressed data block a reader ever requests: 1 048 679 bytes. */
export const MAX_BLOCK_MEMBER = gzipBound(MAX_BLOCK_INFLATED);
