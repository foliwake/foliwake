// Lookups and scans over a range source (spec §8). Network code belongs to the caller: a source only reads
// byte ranges. Every page and block is checked when it is read; a record's payload when it is returned.
import { childInterval, type BlockEntry } from './index-pages.js';
import { type Interval, WHOLE } from './interval.js';
import { compareBytes } from './keys.js';
import type { Meta } from './meta.js';
import type { Header } from './header.js';
import {
  type OpenedFile,
  openFile,
  type OpenOptions,
  type Placed,
  type RangeSource,
  readBlock,
  readLeaf,
} from './open.js';
import type { FileRecord } from './records.js';
import { checkRowPayload, type Row } from './rows.js';

export interface FoundRecord extends FileRecord {
  /** The checked rows of a row payload (one, or the rows of a group); null for `bytes`. */
  rows: Row[] | null;
}

export interface ScanOptions {
  /** First key, inclusive. */
  from?: Uint8Array;
  /** End key, exclusive. */
  to?: Uint8Array;
  limit?: number;
}

const LEAF_CACHE = 64;

/** The index of the last key ≤ `key`, or −1. */
function lastAtOrBelow(keys: Uint8Array[], key: Uint8Array): number {
  let low = 0;
  let high = keys.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (compareBytes(keys[middle]!, key) <= 0) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

interface BlockRef {
  block: Placed<BlockEntry>;
  interval: Interval;
  where: string;
}

export class IndexedFile {
  private readonly leafCache = new Map<number, Placed<BlockEntry>[]>();
  private readonly rootKeys: Uint8Array[];

  private constructor(private readonly opened: OpenedFile) {
    const children = opened.header.levels === 1 ? opened.blocks : opened.leaves;
    this.rootKeys = children.map((child) => child.entry.key);
  }

  /** Opens a file with one read of at most 65 536 bytes; header, meta and root index are checked. */
  static async open(source: RangeSource, options: OpenOptions = {}): Promise<IndexedFile> {
    return new IndexedFile(await openFile(source, options));
  }

  get header(): Header {
    return this.opened.header;
  }

  get meta(): Meta {
    return this.opened.meta;
  }

  /** The record with exactly `key`, or null. */
  async get(key: Uint8Array): Promise<FoundRecord | null> {
    const ref = await this.blockFor(key);
    if (ref === null) return null;
    const records = await readBlock(this.opened, ref.block, ref.interval, ref.where);
    const record = records.find((r) => compareBytes(r.key, key) === 0);
    return record === undefined ? null : this.found(record, ref.where);
  }

  /** Records with `from` ≤ key < `to`, in key order; stops when the caller stops or at `limit`. */
  async *scan(options: ScanOptions = {}): AsyncGenerator<FoundRecord> {
    let left = options.limit ?? Number.POSITIVE_INFINITY;
    if (left <= 0) return;
    for await (const ref of this.blocksFrom(options.from)) {
      for (const record of await readBlock(this.opened, ref.block, ref.interval, ref.where)) {
        if (options.from !== undefined && compareBytes(record.key, options.from) < 0) continue;
        if (options.to !== undefined && compareBytes(record.key, options.to) >= 0) return;
        yield this.found(record, ref.where);
        left -= 1;
        if (left <= 0) return;
      }
    }
  }

  private found(record: FileRecord, where: string): FoundRecord {
    const meta = this.opened.meta;
    const rows = meta.payload === 'bytes' ? null : checkRowPayload(meta, record.key, record.payload, where);
    return { ...record, rows };
  }

  private async leaf(index: number): Promise<Placed<BlockEntry>[]> {
    const cached = this.leafCache.get(index);
    if (cached !== undefined) {
      this.leafCache.delete(index);
      this.leafCache.set(index, cached);
      return cached;
    }
    const blocks = await readLeaf(this.opened, index, childInterval(this.rootKeys, index, WHOLE));
    if (this.leafCache.size >= LEAF_CACHE) this.leafCache.delete(this.leafCache.keys().next().value!);
    this.leafCache.set(index, blocks);
    return blocks;
  }

  private async blocksOfLeaf(index: number): Promise<BlockRef[]> {
    const blocks = await this.leaf(index);
    const keys = blocks.map((b) => b.entry.key);
    const leafInterval = childInterval(this.rootKeys, index, WHOLE);
    return blocks.map((block, j) => ({
      block,
      interval: childInterval(keys, j, leafInterval),
      where: `block ${j} of leaf page ${index}`,
    }));
  }

  private rootBlockRef(index: number): BlockRef {
    return {
      block: this.opened.blocks[index]!,
      interval: childInterval(this.rootKeys, index, WHOLE),
      where: `block ${index}`,
    };
  }

  private async blockFor(key: Uint8Array): Promise<BlockRef | null> {
    const index = lastAtOrBelow(this.rootKeys, key);
    if (index < 0) return null;
    if (this.opened.header.levels === 1) return this.rootBlockRef(index);
    const refs = await this.blocksOfLeaf(index);
    const inLeaf = lastAtOrBelow(
      refs.map((r) => r.block.entry.key),
      key,
    );
    return refs[inLeaf] ?? null;
  }

  private async *blocksFrom(from: Uint8Array | undefined): AsyncGenerator<BlockRef> {
    const start = Math.max(0, from === undefined ? 0 : lastAtOrBelow(this.rootKeys, from));
    for (let i = start; i < this.rootKeys.length; i += 1) {
      if (this.opened.header.levels === 1) {
        yield this.rootBlockRef(i);
        continue;
      }
      const refs = await this.blocksOfLeaf(i);
      const first =
        i === start && from !== undefined
          ? lastAtOrBelow(
              refs.map((r) => r.block.entry.key),
              from,
            )
          : 0;
      yield* refs.slice(Math.max(0, first));
    }
  }
}

export async function openIndexedFile(source: RangeSource, options: OpenOptions = {}): Promise<IndexedFile> {
  return IndexedFile.open(source, options);
}
