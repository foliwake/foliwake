// The packed in-memory forms of a parsed shard. Lossless: unpacking gives back every member,
// byte for byte and in the same order. A lookup compares the whole member: hash and exact extension for media,
// digits and digit count for code ids.
import { CODE_MEMBER_PATTERN, MEDIA_MEMBER_PATTERN } from './format.js';

const HASH_BYTES = 32;
/** A code row: up to 64 digits packed left-aligned into 32 bytes (unused nibbles zero), then the digit count. */
export const CODE_ROW_BYTES = 33;

/** A media shard: sorted 32-byte hashes, one extension index per row and the shard's distinct extensions. */
export interface PackedMediaShard {
  readonly hashes: Uint8Array;
  readonly extensionIndex: Uint16Array;
  readonly extensions: readonly string[];
}

/** A code shard: one 33-byte row per id, in the order of the JSON strings. */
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
 * Hex digits into nibbles, left-aligned; an odd count leaves the last low nibble zero. Callers check the
 * member's pattern first: `Buffer.from(…, 'hex')` would stop silently at a character that is not hex.
 */
function packHex(hex: string, into: Uint8Array, offset: number): void {
  into.set(Buffer.from(hex.length % 2 === 0 ? hex : `${hex}0`, 'hex'), offset);
}

function unpackHex(from: Uint8Array, offset: number, digits: number): string {
  const bytes = Buffer.from(from.buffer, from.byteOffset + offset, Math.ceil(digits / 2));
  return bytes.toString('hex').slice(0, digits);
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
    packHex(member.slice(0, 64), hashes, row * HASH_BYTES);
    const extension = member.slice(65);
    if (!indexOf.has(extension)) indexOf.set(extension, extensions.push(extension) - 1);
    extensionIndex[row] = indexOf.get(extension)!;
  });
  if (extensions.length > 0xffff) throw new RangeError('eligibility: too many extensions in one shard');
  return { hashes, extensionIndex, extensions };
}

export function unpackMediaMembers(shard: PackedMediaShard): string[] {
  return Array.from(shard.extensionIndex, (index, row) => {
    return `${unpackHex(shard.hashes, row * HASH_BYTES, 64)}.${shard.extensions[index]}`;
  });
}

/** Compares the first `width` bytes of two rows (for a code row, the 33rd byte is its digit count). */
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
  packHex(fileName.slice(0, 64), key, 0);
  const extension = fileName.slice(65);
  const count = shard.extensionIndex.length;
  let row = lowerBound(shard.hashes, count, HASH_BYTES, key, HASH_BYTES);
  for (; row < count && compareRows(shard.hashes, row * HASH_BYTES, key, 0, HASH_BYTES) === 0; row += 1) {
    if (shard.extensions[shard.extensionIndex[row]!] === extension) return true;
  }
  return false;
}

/** One code id as its 33-byte row. Two ids are equal only if bytes and digit count are equal. */
export function packCodeId(id: string): Uint8Array {
  if (!CODE_MEMBER_PATTERN.test(id)) throw new TypeError(`eligibility: not a code release id: ${id}`);
  const digits = id.slice('cd_'.length);
  const row = new Uint8Array(CODE_ROW_BYTES);
  packHex(digits, row, 0);
  row[HASH_BYTES] = digits.length;
  return row;
}

export function unpackCodeId(row: Uint8Array, offset = 0): string {
  return `cd_${unpackHex(row, offset, row[offset + HASH_BYTES]!)}`;
}

/**
 * Packs code members (sorted, of the code shape). Row order equals string order: digits compare as nibbles,
 * and a shorter id that is a prefix of a longer one sorts first both as a string and by (zero-padded bytes,
 * digit count), so a binary search over rows agrees with the JSON order.
 */
export function packCodeMembers(members: readonly string[]): PackedCodeShard {
  checkSorted(members);
  const rows = new Uint8Array(members.length * CODE_ROW_BYTES);
  members.forEach((member, row) => rows.set(packCodeId(member), row * CODE_ROW_BYTES));
  return { rows };
}

export function unpackCodeMembers(shard: PackedCodeShard): string[] {
  const count = shard.rows.length / CODE_ROW_BYTES;
  return Array.from({ length: count }, (_, row) => unpackCodeId(shard.rows, row * CODE_ROW_BYTES));
}

/** True when the shard holds exactly this code release id (digits and digit count). */
export function packedCodeHas(shard: PackedCodeShard, id: string): boolean {
  if (!CODE_MEMBER_PATTERN.test(id)) return false;
  const key = packCodeId(id);
  const count = shard.rows.length / CODE_ROW_BYTES;
  const row = lowerBound(shard.rows, count, CODE_ROW_BYTES, key, CODE_ROW_BYTES);
  return row < count && compareRows(shard.rows, row * CODE_ROW_BYTES, key, 0, CODE_ROW_BYTES) === 0;
}
