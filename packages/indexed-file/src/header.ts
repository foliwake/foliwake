// The 96-byte header (spec §2): fields, CRC-32, and the arithmetic a reader checks before it allocates.
import {
  COMPRESSION_GZIP,
  FORMAT_VERSION,
  gzipBound,
  HEADER_BYTES,
  MAGIC,
  MAX_BLOCK_INFLATED,
  MAX_BLOCK_MEMBER,
  MAX_BLOCK_SIZE,
  MAX_KEY_BYTES,
  MAX_KEY_WIDTH,
  MAX_META_BYTES,
  MIN_BLOCK_SIZE,
  MIN_MEMBER_BYTES,
  MIN_META_BYTES,
  OPEN_WINDOW,
} from './constants.js';
import { crc32 } from './crc32.js';
import { damaged, IndexedFileError } from './errors.js';

export interface Header {
  keyWidth: number;
  levels: 1 | 2;
  blockSize: number;
  metaBytes: number;
  rootBytes: number;
  leafBytes: number;
  dataBytes: number;
  recordCount: number;
  blockCount: number;
  leafCount: number;
  longestKey: number;
  fileSize: number;
  metaCrc: number;
}

const FIELD = {
  version: 8,
  headerBytes: 10,
  compression: 12,
  keyWidth: 14,
  levels: 16,
  flags: 18,
  blockSize: 20,
  metaBytes: 24,
  rootBytes: 28,
  leafBytes: 32,
  dataBytes: 40,
  recordCount: 48,
  blockCount: 56,
  leafCount: 64,
  longestKey: 68,
  fileSize: 72,
  metaCrc: 80,
  reserved: 84,
  headerCrc: 92,
} as const;

const TWO_32 = 2 ** 32;
const MAX_HIGH_WORD = 0x1fffff;

class HeaderView {
  constructor(readonly bytes: Uint8Array) {}

  u16(offset: number): number {
    return this.bytes[offset]! | (this.bytes[offset + 1]! << 8);
  }

  u32(offset: number): number {
    const b = this.bytes;
    return (b[offset]! | (b[offset + 1]! << 8) | (b[offset + 2]! << 16) | (b[offset + 3]! << 24)) >>> 0;
  }

  /** An 8-byte field; above 2^53 − 1 it is refused (spec §2.3). */
  u64(offset: number, name: string): number {
    const high = this.u32(offset + 4);
    if (high > MAX_HIGH_WORD) throw damaged(`header: ${name} is above 2^53 - 1`);
    return high * TWO_32 + this.u32(offset);
  }
}

class HeaderWriter {
  readonly bytes = new Uint8Array(HEADER_BYTES);

  u16(offset: number, value: number): void {
    this.bytes[offset] = value & 0xff;
    this.bytes[offset + 1] = (value >>> 8) & 0xff;
  }

  u32(offset: number, value: number): void {
    this.u16(offset, value & 0xffff);
    this.u16(offset + 2, (value >>> 16) & 0xffff);
  }

  u64(offset: number, value: number): void {
    this.u32(offset, value % TWO_32);
    this.u32(offset + 4, Math.floor(value / TWO_32));
  }
}

export function encodeHeader(h: Header): Uint8Array {
  const w = new HeaderWriter();
  for (let i = 0; i < MAGIC.length; i += 1) w.bytes[i] = MAGIC.charCodeAt(i);
  w.u16(FIELD.version, FORMAT_VERSION);
  w.u16(FIELD.headerBytes, HEADER_BYTES);
  w.u16(FIELD.compression, COMPRESSION_GZIP);
  w.u16(FIELD.keyWidth, h.keyWidth);
  w.u16(FIELD.levels, h.levels);
  w.u32(FIELD.blockSize, h.blockSize);
  w.u32(FIELD.metaBytes, h.metaBytes);
  w.u32(FIELD.rootBytes, h.rootBytes);
  w.u64(FIELD.leafBytes, h.leafBytes);
  w.u64(FIELD.dataBytes, h.dataBytes);
  w.u64(FIELD.recordCount, h.recordCount);
  w.u64(FIELD.blockCount, h.blockCount);
  w.u32(FIELD.leafCount, h.leafCount);
  w.u32(FIELD.longestKey, h.longestKey);
  w.u64(FIELD.fileSize, h.fileSize);
  w.u32(FIELD.metaCrc, h.metaCrc);
  w.u32(FIELD.headerCrc, crc32(w.bytes, 0, FIELD.headerCrc));
  return w.bytes;
}

function checkFixedFields(view: HeaderView): void {
  const magic = String.fromCharCode(...view.bytes.subarray(0, MAGIC.length));
  if (magic !== MAGIC) throw new IndexedFileError('NOT_FWIX', 'not an indexed file (magic)');
  const version = view.u16(FIELD.version);
  if (version !== FORMAT_VERSION) throw new IndexedFileError('UNSUPPORTED_VERSION', `format version ${version}`);
  if (view.u16(FIELD.headerBytes) !== HEADER_BYTES) throw damaged('header: header bytes must be 96');
  if (view.u16(FIELD.compression) !== COMPRESSION_GZIP) throw damaged('header: compression must be 1 (gzip)');
  if (view.u16(FIELD.flags) !== 0) throw damaged('header: flags must be 0');
  for (let i = FIELD.reserved; i < FIELD.headerCrc; i += 1) {
    if (view.bytes[i] !== 0) throw damaged('header: reserved bytes must be 0');
  }
  if (view.u32(FIELD.headerCrc) !== crc32(view.bytes, 0, FIELD.headerCrc)) throw damaged('header: CRC-32 mismatch');
}

function readFields(view: HeaderView): Header {
  const levels = view.u16(FIELD.levels);
  if (levels !== 1 && levels !== 2) throw damaged('header: index levels must be 1 or 2');
  return {
    keyWidth: view.u16(FIELD.keyWidth),
    levels,
    blockSize: view.u32(FIELD.blockSize),
    metaBytes: view.u32(FIELD.metaBytes),
    rootBytes: view.u32(FIELD.rootBytes),
    leafBytes: view.u64(FIELD.leafBytes, 'leaf bytes'),
    dataBytes: view.u64(FIELD.dataBytes, 'data bytes'),
    recordCount: view.u64(FIELD.recordCount, 'record count'),
    blockCount: view.u64(FIELD.blockCount, 'block count'),
    leafCount: view.u32(FIELD.leafCount),
    longestKey: view.u32(FIELD.longestKey),
    fileSize: view.u64(FIELD.fileSize, 'file size'),
    metaCrc: view.u32(FIELD.metaCrc),
  };
}

/** Parses and checks the 96 header bytes: fixed fields, CRC, then the arithmetic of spec §2.3. */
export function decodeHeader(bytes: Uint8Array): Header {
  if (bytes.length < HEADER_BYTES) throw new IndexedFileError('NOT_FWIX', 'shorter than a header');
  const view = new HeaderView(bytes.subarray(0, HEADER_BYTES));
  checkFixedFields(view);
  const header = readFields(view);
  checkArithmetic(header);
  return header;
}

function mustHold(condition: boolean, rule: string): void {
  if (!condition) throw damaged(`header: ${rule}`);
}

function isPowerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0;
}

function checkSizes(h: Header): void {
  mustHold(h.keyWidth <= MAX_KEY_WIDTH, `key width is at most ${MAX_KEY_WIDTH}`);
  mustHold(isPowerOfTwo(h.blockSize) && h.blockSize >= MIN_BLOCK_SIZE && h.blockSize <= MAX_BLOCK_SIZE, 'block size');
  mustHold(h.metaBytes >= MIN_META_BYTES && h.metaBytes <= MAX_META_BYTES, 'meta bytes from 2 to 8 192');
  mustHold(h.rootBytes >= MIN_MEMBER_BYTES, 'root bytes at least 20');
  mustHold(HEADER_BYTES + h.metaBytes + h.rootBytes <= OPEN_WINDOW, 'header, meta and root fit 65 536 bytes');
  mustHold(h.longestKey <= MAX_KEY_BYTES, `longest key at most ${MAX_KEY_BYTES}`);
  mustHold(h.keyWidth === 0 || h.longestKey === 0 || h.longestKey === h.keyWidth, 'longest key equals the key width');
  const sum = HEADER_BYTES + h.metaBytes + h.rootBytes + h.leafBytes + h.dataBytes;
  mustHold(Number.isSafeInteger(sum) && sum === h.fileSize, 'file size is the sum of its sections');
}

function checkCounts(h: Header): void {
  mustHold(20 * h.blockCount <= h.dataBytes, 'data bytes hold at least 20 per block');
  mustHold(h.dataBytes <= h.blockCount * MAX_BLOCK_MEMBER, 'data bytes at most the bound per block');
  mustHold(h.blockCount <= h.recordCount, 'block count at most the record count');
  mustHold(h.recordCount <= h.blockCount * (MAX_BLOCK_INFLATED / 2), 'record count fits the blocks');
  mustHold(20 * h.leafCount <= h.leafBytes, 'leaf bytes hold at least 20 per leaf');
  mustHold(h.leafBytes <= h.leafCount * gzipBound(h.blockSize), 'leaf bytes at most the bound per leaf');
  mustHold(h.leafCount <= h.blockCount, 'leaf count at most the block count');
}

function checkShape(h: Header): void {
  if (h.levels === 1) mustHold(h.leafBytes === 0 && h.leafCount === 0, 'one level has no leaf pages');
  else mustHold(h.leafCount >= 1, 'two levels have leaf pages');
  if (h.recordCount === 0) {
    const empty = h.blockCount === 0 && h.dataBytes === 0 && h.longestKey === 0 && h.levels === 1;
    mustHold(empty, 'an empty file has zero blocks, data bytes and longest key, and one level');
  } else {
    mustHold(h.blockCount > 0 && h.dataBytes > 0 && h.longestKey > 0, 'a file with records has blocks and keys');
  }
}

/** The arithmetic of spec §2.3, in integers, before anything is requested or allocated. */
export function checkArithmetic(h: Header): void {
  checkSizes(h);
  checkCounts(h);
  checkShape(h);
}

export const HEADER_FIELDS = FIELD;
