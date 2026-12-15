// Opening a file (spec §8.1, steps 1 to 4): one read of at most 64 KiB, then the header, the meta
// and the whole root index are checked. Shared by the lookup reader, the whole check and the head check.
import { parseCanonicalJson } from './canonical-json.js';
import { gzipBound, HEADER_BYTES, MAX_BLOCK_INFLATED, MAX_ROOT_INFLATED, OPEN_WINDOW } from './constants.js';
import { crc32 } from './crc32.js';
import { damaged, IndexedFileError, invalidInput } from './errors.js';
import { deepFreeze } from './freeze.js';
import { gunzipMember } from './gzip.js';
import { decodeHeader, type Header } from './header.js';
import { type BlockEntry, type LeafEntry, parseBlockPage, parseRootOfLeaves } from './index-pages.js';
import { WHOLE } from './interval.js';
import { checkMeta, keyWidth, type Meta } from './meta.js';
import { type FileRecord, type KeyShape, parseBlock } from './records.js';
import type { Interval } from './interval.js';

/** Random access to the bytes of one file. `read` must give exactly `length` bytes or fail. */
export interface RangeSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface OpenOptions {
  /** Tags the caller understands; another tag is INCOMPATIBLE_TAG. Omitted: any tag. */
  accept?: readonly string[];
}

/** A child of the root with its absolute offset. */
export interface Placed<T> {
  entry: T;
  offset: number;
}

/** What the first bytes of a file say: its header, its meta and its root index. */
export interface OpenedHead {
  header: Header;
  meta: Meta;
  shape: KeyShape;
  /** One level: the data blocks. */
  blocks: Placed<BlockEntry>[];
  /** Two levels: the leaf pages, each with the offset of its first block in `dataOffsets`. */
  leaves: Placed<LeafEntry>[];
  leafDataOffsets: number[];
}

export interface OpenedFile extends OpenedHead {
  source: RangeSource;
}

const META_DEPTH = 4;

export async function readExact(source: RangeSource, offset: number, length: number, where: string) {
  const bytes = await source.read(offset, length);
  if (bytes.length !== length) throw damaged(`${where}: read ${bytes.length} bytes, asked for ${length}`);
  return bytes;
}

function checkSourceSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0) throw new IndexedFileError('NOT_FWIX', 'the source has no valid size');
  if (size < HEADER_BYTES) throw new IndexedFileError('NOT_FWIX', 'shorter than a header');
}

function readMeta(head: Uint8Array, header: Header, accept: readonly string[] | undefined): Meta {
  const bytes = head.subarray(HEADER_BYTES, HEADER_BYTES + header.metaBytes);
  if (crc32(bytes) !== header.metaCrc) throw damaged('meta: CRC-32 mismatch');
  const meta = checkMeta(parseCanonicalJson(bytes, 'meta', META_DEPTH), (m) => damaged(m));
  if (keyWidth(meta.key) !== header.keyWidth) throw damaged('header: key width does not match the meta');
  if (accept !== undefined && !accept.includes(meta.tag)) {
    throw new IndexedFileError('INCOMPATIBLE_TAG', 'the file has a tag this reader does not accept');
  }
  return meta;
}

function place<T extends { size: number }>(entries: T[], start: number): Placed<T>[] {
  let offset = start;
  return entries.map((entry) => {
    const placed = { entry, offset };
    offset += entry.size;
    return placed;
  });
}

function placeLeaves(opened: OpenedHead, entries: LeafEntry[], leafStart: number, dataStart: number): void {
  opened.leaves = place(entries, leafStart);
  let offset = dataStart;
  opened.leafDataOffsets = entries.map((entry) => {
    const start = offset;
    offset += entry.bytes;
    return start;
  });
}

function readRoot(opened: OpenedHead, head: Uint8Array): void {
  const { header, shape } = opened;
  const start = HEADER_BYTES + header.metaBytes;
  const root = gunzipMember(head.subarray(start, start + header.rootBytes), MAX_ROOT_INFLATED, 'root index');
  const leafStart = start + header.rootBytes;
  const dataStart = leafStart + header.leafBytes;
  if (header.levels === 1) {
    const totals = { count: header.blockCount, bytes: header.dataBytes };
    opened.blocks = place(parseBlockPage(root, shape, WHOLE, totals, 'root index'), dataStart);
    return;
  }
  const totals = {
    leafCount: header.leafCount,
    leafBytes: header.leafBytes,
    blockCount: header.blockCount,
    dataBytes: header.dataBytes,
  };
  const leaves = parseRootOfLeaves(root, shape, totals, gzipBound(header.blockSize), 'root index');
  placeLeaves(opened, leaves, leafStart, dataStart);
}

/** Checks the first bytes of a file of `size` bytes: the header, the meta and the root index. */
function parseHead(head: Uint8Array, size: number, options: OpenOptions): OpenedHead {
  const header = decodeHeader(head);
  if (header.fileSize !== size) throw damaged(`header: file size ${header.fileSize}, the source has ${size}`);
  const meta = deepFreeze(readMeta(head, header, options.accept));
  deepFreeze(header);
  const shape = { keyWidth: header.keyWidth, longestKey: header.longestKey, spec: meta.key };
  const opened: OpenedHead = { header, meta, shape, blocks: [], leaves: [], leafDataOffsets: [] };
  readRoot(opened, head);
  return opened;
}

/** Reads and checks the head of a file: one read of at most 65 536 bytes. */
export async function openFile(source: RangeSource, options: OpenOptions = {}): Promise<OpenedFile> {
  checkSourceSize(source.size);
  const head = await readExact(source, 0, Math.min(OPEN_WINDOW, source.size), 'open');
  return { source, ...parseHead(head, source.size, options) };
}

/**
 * The head check of a file of `size` bytes, over its first `min(65 536, size)` bytes: the header, the meta and the
 * whole root index. It says nothing about the leaf pages and the blocks; only `verifyIndexedFile` checks those.
 */
export function checkIndexedHead(head: Uint8Array, size: number, options: OpenOptions = {}) {
  checkSourceSize(size);
  if (head.length !== Math.min(OPEN_WINDOW, size)) throw invalidInput('the head is the first 65 536 bytes');
  const { header, meta } = parseHead(head, size, options);
  return { header, meta };
}

export interface LeafRead {
  blocks: Placed<BlockEntry>[];
  /** The inflated size of the page, for a cache that is bounded by bytes. */
  inflatedBytes: number;
}

/** Reads, inflates and parses the leaf page at `index` of a two-level file. */
export async function readLeaf(opened: OpenedFile, index: number, interval: Interval): Promise<LeafRead> {
  const { entry, offset } = opened.leaves[index]!;
  const where = `leaf page ${index}`;
  const member = await readExact(opened.source, offset, entry.size, where);
  const page = gunzipMember(member, opened.header.blockSize, where);
  const totals = { count: entry.blocks, bytes: entry.bytes };
  const blocks = place(parseBlockPage(page, opened.shape, interval, totals, where), opened.leafDataOffsets[index]!);
  return { blocks, inflatedBytes: page.length };
}

/** Reads, inflates and parses one data block; `where` names it in refusals. */
export async function readBlock(opened: OpenedFile, block: Placed<BlockEntry>, interval: Interval, where: string) {
  const member = await readExact(opened.source, block.offset, block.entry.size, where);
  const inflated = gunzipMember(member, MAX_BLOCK_INFLATED, where);
  return parseBlock(inflated, opened.shape, interval, where) satisfies FileRecord[];
}
