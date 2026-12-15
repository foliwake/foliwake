// A strict raw-deflate decoder (RFC 1951) for the members of an indexed file.
//
// Why not a library or the platform: a reader of format 2 must know where the deflate stream ends (no byte may
// follow it), must stop at a fixed output size, and must refuse code sets that zlib refuses. The decoder follows
// the rules of zlib's reference decoder "puff": over-subscribed codes are refused, an incomplete code is accepted
// only when it is one code of length 1, a distance never reaches before the output's start.
import { damaged } from './errors.js';

const MAX_BITS = 15;
const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** A decoding table: entry = symbol << 4 | code length; 0 = no code. Indexed by the next `bits` input bits. */
interface Huffman {
  table: Uint16Array;
  bits: number;
}

class BitReader {
  private buffer = 0;
  private count = 0;
  pos: number;

  constructor(
    private readonly input: Uint8Array,
    start: number,
    private readonly end: number,
  ) {
    this.pos = start;
  }

  /** Makes at least `n` (≤ 16) bits available when the input has them; returns how many are available. */
  fill(n: number): number {
    while (this.count < n && this.pos < this.end) {
      this.buffer |= this.input[this.pos]! << this.count;
      this.pos += 1;
      this.count += 8;
    }
    return this.count;
  }

  bits(n: number): number {
    if (n === 0) return 0;
    if (this.fill(n) < n) throw damaged('deflate stream: truncated');
    const value = this.buffer & ((1 << n) - 1);
    this.drop(n);
    return value;
  }

  peek(n: number): number {
    this.fill(n);
    return this.buffer & ((1 << n) - 1);
  }

  drop(n: number): void {
    if (n > this.count) throw damaged('deflate stream: truncated');
    this.buffer >>>= n;
    this.count -= n;
  }

  /** Drops the rest of the current byte and gives back whole buffered bytes; returns the byte position. */
  alignToByte(): number {
    this.drop(this.count & 7);
    this.pos -= this.count >> 3;
    this.buffer = 0;
    this.count = 0;
    return this.pos;
  }
}

function reverseBits(code: number, length: number): number {
  let out = 0;
  for (let i = 0; i < length; i += 1) out = (out << 1) | ((code >> i) & 1);
  return out;
}

function countLengths(lengths: ArrayLike<number>): number[] {
  const counts = new Array<number>(MAX_BITS + 1).fill(0);
  for (let i = 0; i < lengths.length; i += 1) counts[lengths[i]!]! += 1;
  return counts;
}

/** Refuses over-subscribed sets and incomplete ones other than a single code of length 1 (puff's rule). */
function checkCodeSet(counts: number[], symbols: number, requireComplete: boolean): void {
  let left = 1;
  for (let length = 1; length <= MAX_BITS; length += 1) {
    left = left * 2 - counts[length]!;
    if (left < 0) throw damaged('deflate stream: an over-subscribed code');
  }
  if (left === 0) return;
  if (requireComplete || symbols !== counts[0]! + counts[1]!) throw damaged('deflate stream: an incomplete code');
}

function buildHuffman(lengths: ArrayLike<number>, requireComplete = false): Huffman {
  const counts = countLengths(lengths);
  checkCodeSet(counts, lengths.length, requireComplete);
  let bits = 1;
  for (let length = 1; length <= MAX_BITS; length += 1) if (counts[length]! > 0) bits = length;
  const next = new Array<number>(MAX_BITS + 2).fill(0);
  for (let length = 1, code = 0; length <= MAX_BITS; length += 1) {
    code = (code + counts[length - 1]!) << 1;
    next[length] = code;
  }
  const table = new Uint16Array(1 << bits);
  for (let symbol = 0; symbol < lengths.length; symbol += 1) {
    const length = lengths[symbol]!;
    if (length === 0) continue;
    const reversed = reverseBits(next[length]!, length);
    next[length]! += 1;
    for (let index = reversed; index < table.length; index += 1 << length) table[index] = (symbol << 4) | length;
  }
  return { table, bits };
}

function decodeSymbol(reader: BitReader, code: Huffman): number {
  const entry = code.table[reader.peek(code.bits)]!;
  if (entry === 0) throw damaged('deflate stream: an invalid code');
  reader.drop(entry & 15);
  return entry >> 4;
}

const FIXED = buildFixedCodes();

function buildFixedCodes(): { lit: Huffman; dist: Huffman } {
  const lit = new Uint8Array(288);
  lit.fill(8, 0, 144);
  lit.fill(9, 144, 256);
  lit.fill(7, 256, 280);
  lit.fill(8, 280, 288);
  // 32 codes of 5 bits make the set complete; symbols 30 and 31 are refused when they are decoded.
  const dist = new Uint8Array(32).fill(5);
  return { lit: buildHuffman(lit), dist: buildHuffman(dist) };
}

function readCodeLengths(reader: BitReader, total: number, lengthCode: Huffman): Uint8Array {
  const lengths = new Uint8Array(total);
  let i = 0;
  while (i < total) {
    const symbol = decodeSymbol(reader, lengthCode);
    if (symbol < 16) {
      lengths[i++] = symbol;
      continue;
    }
    const [value, repeat] = repeatOf(reader, symbol, i === 0 ? null : lengths[i - 1]!);
    if (i + repeat > total) throw damaged('deflate stream: code lengths overflow');
    lengths.fill(value, i, i + repeat);
    i += repeat;
  }
  return lengths;
}

function repeatOf(reader: BitReader, symbol: number, previous: number | null): [number, number] {
  if (symbol === 16) {
    if (previous === null) throw damaged('deflate stream: a repeat with no previous length');
    return [previous, 3 + reader.bits(2)];
  }
  return symbol === 17 ? [0, 3 + reader.bits(3)] : [0, 11 + reader.bits(7)];
}

function readDynamicCodes(reader: BitReader): { lit: Huffman; dist: Huffman } {
  const nlen = reader.bits(5) + 257;
  const ndist = reader.bits(5) + 1;
  const ncode = reader.bits(4) + 4;
  if (nlen > 286 || ndist > 30) throw damaged('deflate stream: too many length or distance codes');
  const codeLengths = new Uint8Array(19);
  for (let i = 0; i < ncode; i += 1) codeLengths[CODE_LENGTH_ORDER[i]!] = reader.bits(3);
  const lengthCode = buildHuffman(codeLengths, true);
  const lengths = readCodeLengths(reader, nlen + ndist, lengthCode);
  if (lengths[256] === 0) throw damaged('deflate stream: no end-of-block code');
  return { lit: buildHuffman(lengths.subarray(0, nlen)), dist: buildHuffman(lengths.subarray(nlen)) };
}

class Output {
  pos = 0;
  constructor(readonly bytes: Uint8Array) {}

  room(n: number): void {
    if (this.pos + n > this.bytes.length) throw damaged('deflate stream: inflates past its stated size');
  }
}

function copyStored(reader: BitReader, input: Uint8Array, end: number, out: Output): void {
  reader.alignToByte();
  const length = reader.bits(16);
  const complement = reader.bits(16);
  if ((length ^ 0xffff) !== complement) throw damaged('deflate stream: a stored block length does not match');
  const start = reader.alignToByte();
  if (start + length > end) throw damaged('deflate stream: truncated');
  out.room(length);
  out.bytes.set(input.subarray(start, start + length), out.pos);
  out.pos += length;
  reader.pos = start + length;
}

function copyMatch(reader: BitReader, symbol: number, dist: Huffman, out: Output): void {
  const lengthIndex = symbol - 257;
  if (lengthIndex >= 29) throw damaged('deflate stream: an invalid length code');
  const length = LENGTH_BASE[lengthIndex]! + reader.bits(LENGTH_EXTRA[lengthIndex]!);
  const distSymbol = decodeSymbol(reader, dist);
  if (distSymbol >= 30) throw damaged('deflate stream: an invalid distance code');
  const distance = DIST_BASE[distSymbol]! + reader.bits(DIST_EXTRA[distSymbol]!);
  if (distance > out.pos) throw damaged('deflate stream: a distance before the start');
  out.room(length);
  const bytes = out.bytes;
  for (let i = 0; i < length; i += 1) bytes[out.pos + i] = bytes[out.pos + i - distance]!;
  out.pos += length;
}

function decodeBlock(reader: BitReader, codes: { lit: Huffman; dist: Huffman }, out: Output): void {
  for (;;) {
    const symbol = decodeSymbol(reader, codes.lit);
    if (symbol < 256) {
      out.room(1);
      out.bytes[out.pos++] = symbol;
    } else if (symbol === 256) {
      return;
    } else {
      copyMatch(reader, symbol, codes.dist, out);
    }
  }
}

/**
 * Inflates `input[start, end)` as one raw deflate stream that must end exactly at `end` and produce exactly
 * `size` bytes. The caller has already checked `size` against its cap, so no more is ever allocated.
 */
export function inflateRawExact(input: Uint8Array, start: number, end: number, size: number): Uint8Array {
  const reader = new BitReader(input, start, end);
  const out = new Output(new Uint8Array(size));
  let last = 0;
  while (last === 0) {
    last = reader.bits(1);
    const type = reader.bits(2);
    if (type === 0) copyStored(reader, input, end, out);
    else if (type === 1) decodeBlock(reader, FIXED, out);
    else if (type === 2) decodeBlock(reader, readDynamicCodes(reader), out);
    else throw damaged('deflate stream: an invalid block type');
  }
  if (reader.alignToByte() !== end) throw damaged('deflate stream: bytes follow its end');
  if (out.pos !== size) throw damaged('deflate stream: inflates to fewer bytes than stated');
  return out.bytes;
}
