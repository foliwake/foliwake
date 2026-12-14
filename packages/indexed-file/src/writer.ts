// The writer of profile fwix-writer/1 (spec §9): records in, in strictly rising key order; data blocks and
// leaf pages out, as they are closed. Memory stays bounded: one block, one leaf page and at most 256 KiB of index
// entries. The index goes in front of the data, so the caller writes, in this order: the head that `finish`
// returns, then the leaf pages (two levels only), then the data blocks.
import {
  FORMAT_NAME,
  HEADER_BYTES,
  MAX_KEY_BYTES,
  MAX_META_BYTES,
  MAX_RECORD_BYTES,
  MAX_ROOT_INFLATED,
  MIN_META_BYTES,
  OPEN_WINDOW,
  DEFAULT_BLOCK_SIZE,
  MIN_BLOCK_SIZE,
  MAX_BLOCK_SIZE,
} from './constants.js';
import { crc32 } from './crc32.js';
import { IndexedFileError, invalidInput } from './errors.js';
import { deepFreeze } from './freeze.js';
import { gzipMember } from './gzip.js';
import { encodeHeader, type Header } from './header.js';
import { encodeBlockEntry, encodeLeafEntry, encodePage } from './index-pages.js';
import { compareBytes } from './keys.js';
import { checkMeta, keyWidth, type Meta, metaBytes } from './meta.js';
import { encodedKeyProblem } from './key-check.js';
import { encodeRecord, type FileRecord, recordLength } from './records.js';
import { checkRowPayload } from './rows.js';
import { varintLength } from './varint.js';

export const WRITER_PROFILE = 'fwix-writer/1';

/** The meta a caller gives: everything but the format and the writer profile, which the writer sets. */
export type MetaInput = Omit<Meta, 'format' | 'writer'>;

export type Sink = (chunk: Uint8Array) => void | Promise<void>;

export interface WriterOptions {
  meta: MetaInput;
  blockSize?: number;
  /** Receives each compressed data block, in order; it owns the buffer (it may keep or transfer it). */
  onData: Sink;
  /**
   * Receives each compressed leaf page, in order, and owns it. Leaf pages are part of the file only when it has
   * two levels.
   */
  onLeaf: Sink;
}

export interface WriterResult {
  /** Header, meta and root index: the first bytes of the file. */
  head: Uint8Array;
  header: Header;
  meta: Meta;
}

/** Encoded entries of one index page being filled, with its inflated size (count varint included). */
class PageBuilder {
  entries: Uint8Array[] = [];
  bytes = 0;

  sizeWith(extra: number): number {
    return varintLength(this.entries.length + (extra > 0 ? 1 : 0)) + this.bytes + extra;
  }

  push(entry: Uint8Array): void {
    this.entries.push(entry);
    this.bytes += entry.length;
  }

  page(): Uint8Array {
    return encodePage(this.entries);
  }
}

interface OpenLeaf {
  page: PageBuilder;
  firstKey: Uint8Array;
  blocks: number;
  bytes: number;
}

function checkBlockSize(blockSize: number): number {
  const power = Number.isSafeInteger(blockSize) && blockSize > 0 && (blockSize & (blockSize - 1)) === 0;
  if (!power || blockSize < MIN_BLOCK_SIZE || blockSize > MAX_BLOCK_SIZE) {
    throw invalidInput('the block size must be a power of two from 4 KiB to 1 MiB');
  }
  return blockSize;
}

function checkedMeta(input: MetaInput): { meta: Meta; bytes: Uint8Array } {
  const meta = checkMeta({ ...input, format: FORMAT_NAME, writer: WRITER_PROFILE }, (m) => invalidInput(m));
  const bytes = metaBytes(meta);
  if (bytes.length < MIN_META_BYTES || bytes.length > MAX_META_BYTES) throw invalidInput('the meta is over 8 KiB');
  return { meta, bytes };
}

export class IndexedFileWriter {
  readonly #meta: Meta;
  private readonly metaBytes: Uint8Array;

  /** The checked meta (frozen; the writer keeps it in a private field, so it cannot be replaced either). */
  get meta(): Meta {
    return this.#meta;
  }
  private readonly keyWidth: number;
  private readonly blockSize: number;
  private readonly onData: Sink;
  private readonly onLeaf: Sink;

  private block: Uint8Array[] = [];
  private blockBytes = 0;
  private blockFirstKey: Uint8Array | null = null;
  private lastKey: Uint8Array | null = null;
  private recordCount = 0;
  private blockCount = 0;
  private dataBytes = 0;
  private longestKey = 0;
  /** All block entries while they still fit one root page; null once they cannot. */
  private single: PageBuilder | null = new PageBuilder();
  private leaf: OpenLeaf | null = null;
  private readonly root = new PageBuilder();
  private leafCount = 0;
  private leafBytes = 0;
  private finished = false;
  private busy = false;
  private failed = false;

  constructor(options: WriterOptions) {
    const { meta, bytes } = checkedMeta(options.meta);
    this.#meta = deepFreeze(meta);
    this.metaBytes = bytes;
    this.keyWidth = keyWidth(meta.key);
    this.blockSize = checkBlockSize(options.blockSize ?? DEFAULT_BLOCK_SIZE);
    this.onData = options.onData;
    this.onLeaf = options.onLeaf;
  }

  /**
   * Adds one record. Keys must rise strictly and follow the key spec; a row payload must be a canonical row of
   * the meta whose key is `key`; a record is at most 1 MiB. The writer keeps its own copy of the key.
   */
  async add(key: Uint8Array, payload: Uint8Array): Promise<void> {
    return this.exclusive(() => this.addRecord(key, payload));
  }

  /**
   * Runs one call at a time: a call made while another is still running is refused, and after any failure the
   * writer refuses everything, so a file never mixes the state of two calls.
   */
  private async exclusive<T>(run: () => Promise<T>): Promise<T> {
    if (this.failed) throw invalidInput('the writer failed earlier');
    if (this.busy) throw invalidInput('a writer call is still running: await each call before the next');
    this.busy = true;
    try {
      return await run();
    } catch (error) {
      this.failed = true;
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private async addRecord(key: Uint8Array, payload: Uint8Array): Promise<void> {
    if (this.finished) throw invalidInput('the writer is finished');
    if (key.length < 1 || key.length > MAX_KEY_BYTES) throw invalidInput('a key has 1 to 1 024 bytes');
    const length = recordLength(key.length, payload.length, this.keyWidth);
    if (length > MAX_RECORD_BYTES) throw invalidInput('a record is larger than 1 MiB');
    // A copy, also of a Node Buffer (whose slice() is a view of the same memory).
    const owned = new Uint8Array(key);
    this.checkKey(owned);
    this.checkPayload(owned, payload);
    const record = encodeRecord({ key: owned, payload }, this.keyWidth);
    if (this.block.length > 0 && this.blockBytes + record.length > this.blockSize) await this.closeBlock();
    if (this.block.length === 0) this.blockFirstKey = owned;
    this.block.push(record);
    this.blockBytes += record.length;
    this.recordCount += 1;
    this.longestKey = Math.max(this.longestKey, owned.length);
    this.lastKey = owned;
  }

  private checkKey(key: Uint8Array): void {
    if (this.keyWidth > 0 && key.length !== this.keyWidth) throw invalidInput(`a key has ${this.keyWidth} bytes`);
    const problem = encodedKeyProblem(this.#meta.key, key);
    if (problem !== null) throw invalidInput(`a key that does not follow the key spec: ${problem}`);
    if (this.lastKey !== null) {
      const order = compareBytes(this.lastKey, key);
      if (order === 0) throw invalidInput('two records have the same key');
      if (order > 0) throw invalidInput('records are not in key order');
    }
  }

  /** Row payloads are checked as a reader checks them, so the writer never writes a file its reader refuses. */
  private checkPayload(key: Uint8Array, payload: Uint8Array): void {
    if (this.#meta.payload === 'bytes') return;
    try {
      checkRowPayload(this.#meta, key, payload, 'payload');
    } catch (error) {
      if (error instanceof IndexedFileError) throw invalidInput(error.message);
      throw error;
    }
  }

  private async closeBlock(): Promise<void> {
    const raw = new Uint8Array(this.blockBytes);
    let offset = 0;
    for (const record of this.block) {
      raw.set(record, offset);
      offset += record.length;
    }
    const member = gzipMember(raw);
    // The sink owns the member from here (it may transfer its buffer): its size is taken first.
    const size = member.length;
    await this.onData(member);
    const key = this.blockFirstKey!;
    this.block = [];
    this.blockBytes = 0;
    this.blockCount += 1;
    this.dataBytes += size;
    await this.addBlockEntry(key, size);
  }

  private async addBlockEntry(key: Uint8Array, size: number): Promise<void> {
    const entry = encodeBlockEntry({ key, size }, this.keyWidth);
    if (this.single !== null) {
      this.single.push(entry);
      if (this.single.sizeWith(0) > MAX_ROOT_INFLATED) this.single = null;
    }
    if (this.leaf !== null && this.leaf.page.sizeWith(entry.length) > this.blockSize) await this.closeLeaf();
    this.leaf ??= { page: new PageBuilder(), firstKey: key, blocks: 0, bytes: 0 };
    this.leaf.page.push(entry);
    this.leaf.blocks += 1;
    this.leaf.bytes += size;
  }

  private async closeLeaf(): Promise<void> {
    const leaf = this.leaf!;
    const member = gzipMember(leaf.page.page());
    const size = member.length;
    await this.onLeaf(member);
    this.leaf = null;
    this.leafCount += 1;
    this.leafBytes += size;
    const entry = { key: leaf.firstKey, size, blocks: leaf.blocks, bytes: leaf.bytes };
    this.root.push(encodeLeafEntry(entry, this.keyWidth));
    if (this.single === null && this.root.sizeWith(0) > MAX_ROOT_INFLATED) throw tooManyLeaves();
  }

  /** Closes the last block and leaf page and returns the head of the file. */
  async finish(): Promise<WriterResult> {
    return this.exclusive(() => this.finishFile());
  }

  private async finishFile(): Promise<WriterResult> {
    if (this.finished) throw invalidInput('the writer is finished');
    this.finished = true;
    if (this.block.length > 0) await this.closeBlock();
    if (this.leaf !== null) await this.closeLeaf();
    const oneLevel = this.oneLevelRoot();
    const root = oneLevel ?? this.twoLevelRoot();
    const header = this.header(oneLevel === null ? 2 : 1, root.length);
    const head = new Uint8Array(HEADER_BYTES + this.metaBytes.length + root.length);
    head.set(encodeHeader(header), 0);
    head.set(this.metaBytes, HEADER_BYTES);
    head.set(root, HEADER_BYTES + this.metaBytes.length);
    return { head, header, meta: this.#meta };
  }

  private fitsWindow(root: Uint8Array): boolean {
    return HEADER_BYTES + this.metaBytes.length + root.length <= OPEN_WINDOW;
  }

  /** The one-level root when all block entries fit one page of 256 KiB that fits the opening window. */
  private oneLevelRoot(): Uint8Array | null {
    if (this.single === null) return null;
    const root = gzipMember(this.single.page());
    return this.fitsWindow(root) ? root : null;
  }

  private twoLevelRoot(): Uint8Array {
    if (this.root.sizeWith(0) > MAX_ROOT_INFLATED) throw tooManyLeaves();
    const root = gzipMember(this.root.page());
    if (!this.fitsWindow(root)) throw tooManyLeaves();
    return root;
  }

  private header(levels: 1 | 2, rootBytes: number): Header {
    const leafBytes = levels === 2 ? this.leafBytes : 0;
    return {
      keyWidth: this.keyWidth,
      levels,
      blockSize: this.blockSize,
      metaBytes: this.metaBytes.length,
      rootBytes,
      leafBytes,
      dataBytes: this.dataBytes,
      recordCount: this.recordCount,
      blockCount: this.blockCount,
      leafCount: levels === 2 ? this.leafCount : 0,
      longestKey: this.longestKey,
      fileSize: HEADER_BYTES + this.metaBytes.length + rootBytes + leafBytes + this.dataBytes,
      metaCrc: crc32(this.metaBytes),
    };
  }
}

function tooManyLeaves(): Error {
  return invalidInput('the root index does not fit the 64 KiB opening window: use a larger block size');
}

export type RecordSource = Iterable<FileRecord> | AsyncIterable<FileRecord>;

/** Writes a whole file in memory (small files, tests). Records must be in strictly rising key order. */
export async function writeIndexedFile(meta: MetaInput, records: RecordSource, blockSize?: number) {
  const data: Uint8Array[] = [];
  const leaves: Uint8Array[] = [];
  const writer = new IndexedFileWriter({
    meta,
    ...(blockSize === undefined ? {} : { blockSize }),
    onData: (chunk) => void data.push(chunk),
    onLeaf: (chunk) => void leaves.push(chunk),
  });
  for await (const record of records) await writer.add(record.key, record.payload);
  const result = await writer.finish();
  const parts = [result.head, ...(result.header.levels === 2 ? leaves : []), ...data];
  const out = new Uint8Array(result.header.fileSize);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
