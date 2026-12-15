// The packed in-memory forms of a parsed shard. Lossless: unpacking gives back every member,
// byte for byte and in the same order. A lookup compares the whole member: hash and exact extension for media,
// all 32 bytes for code ids.
import { CODE_MEMBER_PATTERN, MEDIA_MEMBER_PATTERN, RELEASE_ID_HEX_DIGITS } from './format.js';

const HASH_HEX_DIGITS = 64;
const HASH_BYTES = HASH_HEX_DIGITS / 2;
/** A code row: the 64 hex digits of a code release id, as 32 bytes. */
export const CODE_ROW_BYTES = RELEASE_ID_HEX_DIGITS / 2;

/** A media shard: sorted 32-byte hashes, one extension index per row and the shard's distinct extensions. */
export interface PackedMediaShard {
  readonly hashes: Uint8Array;
  readonly extensionIndex: Uint16Array;
  readonly extensions: readonly string[];
}

/** A code shard: one 32-byte row per id, in the order of the JSON strings. */
export interface PackedCodeShard {
  readonly rows: Uint8Array;
}

/** Bytes a packed shard holds, for a memory budget (the arrays, plus the extension strings at 2 bytes a char). */
export function packedByteLength(shard: PackedMediaShard | PackedCodeShard): number {
  if ('rows' in shard) return shard.rows.byteLength;
  const table = shard.extensions.reduce((sum, extension) => sum + 2 * extension.length, 0);
  return shard.hashes.byteLength + shard.extensionIndex.byteLength + table;
}

/**
 * 64 hex digits into 32 bytes. Callers check the member's pattern first:
 * `Buffer.from(…, 'hex')` would stop silently at a character that is not hex.
 */
function packHex(hex: string, into: Uint8Array, offset: number): void {
  into.set(Buffer.from(hex, 'hex'), offset);
}

/** Refuses an offset whose 32 bytes are not all inside the view (not merely inside its backing buffer). */
function checkRowInView(from: Uint8Array, offset: number): void {
  const inView = Number.isSafeInteger(offset) && offset >= 0 && offset + HASH_BYTES <= from.byteLength;
  if (!inView) throw new RangeError(`eligibility: no 32-byte row at offset ${offset} of ${from.byteLength} bytes`);
}

/** The 64 hex digits of the 32 bytes at `offset` of the view. */
function unpackHex(from: Uint8Array, offset: number): string {
  checkRowInView(from, offset);
  const row = from.subarray(offset, offset + HASH_BYTES);
  return Buffer.from(row.buffer, row.byteOffset, row.byteLength).toString('hex');
}

/** The searches below rely on the format's order: members strictly increasing, as `parseShard` returns them. */
function checkSorted(members: readonly string[]): void {
  for (let i = 1; i < members.length; i += 1) {
    if (!(members[i - 1]! < members[i]!)) throw new TypeError('eligibility: members must be sorted and unique');
  }
}

/** Packs media members (sorted, of the media shape: what `parseShard` returns). */
export function packMediaMembers(members: readonly string[]): PackedMediaShard {
  checkSorted(members);
  const hashes = new Uint8Array(members.length * HASH_BYTES);
  const extensionIndex = new Uint16Array(members.length);
  const extensions: string[] = [];
  const indexOf = new Map<string, number>();
  members.forEach((member, row) => {
    if (!MEDIA_MEMBER_PATTERN.test(member)) throw new TypeError(`eligibility: not a media member: ${member}`);
    packHex(member.slice(0, HASH_HEX_DIGITS), hashes, row * HASH_BYTES);
    const extension = member.slice(HASH_HEX_DIGITS + 1);
    if (!indexOf.has(extension)) indexOf.set(extension, extensions.push(extension) - 1);
    extensionIndex[row] = indexOf.get(extension)!;
  });
  if (extensions.length > 0xffff) throw new RangeError('eligibility: too many extensions in one shard');
  return { hashes, extensionIndex, extensions };
}

/** Rows of a packed media shard: exactly one 32-byte hash per extension index, or a damaged shard. */
function mediaRowCount(shard: PackedMediaShard): number {
  const count = shard.extensionIndex.length;
  if (shard.hashes.byteLength !== count * HASH_BYTES) {
    throw new RangeError(`eligibility: ${shard.hashes.byteLength} hash bytes for ${count} media rows`);
  }
  return count;
}

export function unpackMediaMembers(shard: PackedMediaShard): string[] {
  mediaRowCount(shard);
  return Array.from(shard.extensionIndex, (index, row) => {
    return `${unpackHex(shard.hashes, row * HASH_BYTES)}.${shard.extensions[index]}`;
  });
}

/** Compares the first `width` bytes of two rows. */
function compareRows(a: Uint8Array, aOffset: number, b: Uint8Array, bOffset: number, width: number): number {
  for (let i = 0; i < width; i += 1) {
    const diff = a[aOffset + i]! - b[bOffset + i]!;
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The first row whose key is not below `key` (binary search over `count` rows of `stride` bytes). */
function lowerBound(rows: Uint8Array, count: number, stride: number, key: Uint8Array, width: number): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (compareRows(rows, middle * stride, key, 0, width) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** True when the shard holds exactly this file name: the hash and the extension string, compared whole. */
export function packedMediaHas(shard: PackedMediaShard, fileName: string): boolean {
  if (!MEDIA_MEMBER_PATTERN.test(fileName)) return false;
  const key = new Uint8Array(HASH_BYTES);
  packHex(fileName.slice(0, HASH_HEX_DIGITS), key, 0);
  const extension = fileName.slice(HASH_HEX_DIGITS + 1);
  const count = mediaRowCount(shard);
  let row = lowerBound(shard.hashes, count, HASH_BYTES, key, HASH_BYTES);
  for (; row < count && compareRows(shard.hashes, row * HASH_BYTES, key, 0, HASH_BYTES) === 0; row += 1) {
    if (shard.extensions[shard.extensionIndex[row]!] === extension) return true;
  }
  return false;
}

/** One code id as its 32-byte row. */
export function packCodeId(id: string): Uint8Array {
  if (!CODE_MEMBER_PATTERN.test(id)) throw new TypeError(`eligibility: not a code release id: ${id}`);
  const row = new Uint8Array(CODE_ROW_BYTES);
  packHex(id.slice('cd_'.length), row, 0);
  return row;
}

export function unpackCodeId(row: Uint8Array, offset = 0): string {
  return `cd_${unpackHex(row, offset)}`;
}

/**
 * Packs code members (sorted, of the code shape). Row order equals string order: every id has 64 lowercase
 * hex digits, which compare as nibbles, so a binary search over rows agrees with the JSON order.
 */
export function packCodeMembers(members: readonly string[]): PackedCodeShard {
  checkSorted(members);
  const rows = new Uint8Array(members.length * CODE_ROW_BYTES);
  members.forEach((member, row) => rows.set(packCodeId(member), row * CODE_ROW_BYTES));
  return { rows };
}

/** Rows of a packed code shard; a length that is not whole rows is a damaged shard, never truncated. */
function codeRowCount(rows: Uint8Array): number {
  if (rows.byteLength % CODE_ROW_BYTES !== 0) {
    throw new RangeError(`eligibility: ${rows.byteLength} bytes are not whole ${CODE_ROW_BYTES}-byte code rows`);
  }
  return rows.byteLength / CODE_ROW_BYTES;
}

export function unpackCodeMembers(shard: PackedCodeShard): string[] {
  const count = codeRowCount(shard.rows);
  return Array.from({ length: count }, (_, row) => unpackCodeId(shard.rows, row * CODE_ROW_BYTES));
}

/** True when the shard holds exactly this code release id. */
export function packedCodeHas(shard: PackedCodeShard, id: string): boolean {
  if (!CODE_MEMBER_PATTERN.test(id)) return false;
  const key = packCodeId(id);
  const count = codeRowCount(shard.rows);
  const row = lowerBound(shard.rows, count, CODE_ROW_BYTES, key, CODE_ROW_BYTES);
  return row < count && compareRows(shard.rows, row * CODE_ROW_BYTES, key, 0, CODE_ROW_BYTES) === 0;
}
