// Lookups and scans over a range source (spec §8). Network code belongs to the caller: a source only reads
// byte ranges. Every page and block is checked when it is read; a record's payload when it is returned. A scan
// never reads a leaf page or a block whose first key is at or past its end.
import { MAX_KEY_BYTES } from './constants.js';
import type { Header } from './header.js';
import { type BlockEntry, childInterval } from './index-pages.js';
import { type Interval, WHOLE } from './interval.js';
import { compareBytes } from './keys.js';
import type { Meta } from './meta.js';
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

/** Leaf pages kept parsed: at most this many, and at most this many retained bytes (estimated, below). */
const LEAF_CACHE_PAGES = 64;
const LEAF_CACHE_BYTES = 8 * 1_048_576;
/** What one parsed entry keeps besides the page bytes: its objects and key view (a generous estimate). */
const ENTRY_OVERHEAD = 192;

/** The index of the last key ≤ `key`, or −1. */
function lastAtOrBelow(keys: readonly Uint8Array[], key: Uint8Array): number {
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

/** A list of children whose first keys are known: the root's blocks, or the blocks of one leaf page. */
interface Children {
  blocks: Placed<BlockEntry>[];
  keys: Uint8Array[];
  interval: Interval;
  label: string;
}

interface BlockRef {
  block: Placed<BlockEntry>;
  interval: Interval;
  where: string;
}

function refOf(children: Children, index: number): BlockRef {
  return {
    block: children.blocks[index]!,
    interval: childInterval(children.keys, index, children.interval),
    where: `block ${index}${children.label}`,
  };
}

function atOrPast(key: Uint8Array, end: Uint8Array | undefined): boolean {
  return end !== undefined && compareBytes(key, end) >= 0;
}

class LeafCache {
  private readonly pages = new Map<number, { children: Children; bytes: number }>();
  private bytes = 0;

  get(index: number): Children | undefined {
    const hit = this.pages.get(index);
    if (hit === undefined) return undefined;
    this.pages.delete(index);
    this.pages.set(index, hit);
    return hit.children;
  }

  /** Keeps a page unless it alone would pass the budget (a dense page is then read again when it is needed). */
  put(index: number, children: Children, bytes: number): void {
    if (bytes > LEAF_CACHE_BYTES) return;
    const replaced = this.pages.get(index);
    if (replaced !== undefined) this.bytes -= replaced.bytes;
    this.pages.set(index, { children, bytes });
    this.bytes += bytes;
    while (this.pages.size > LEAF_CACHE_PAGES || this.bytes > LEAF_CACHE_BYTES) {
      const [oldest, entry] = this.pages.entries().next().value!;
      this.pages.delete(oldest);
      this.bytes -= entry.bytes;
    }
  }
}

export class IndexedFile {
  private readonly leafCache = new LeafCache();
  /** Leaf pages being read: callers that need the same page share one read. */
  private readonly leafReads = new Map<number, Promise<Children>>();
  private readonly rootKeys: Uint8Array[];

  private constructor(private readonly opened: OpenedFile) {
    const children = opened.header.levels === 1 ? opened.blocks : opened.leaves;
    this.rootKeys = children.map((child) => child.entry.key);
  }

  /** Opens a file with one read of at most 65 536 bytes; header, meta and root index are checked. */
  static async open(source: RangeSource, options: OpenOptions = {}): Promise<IndexedFile> {
    return new IndexedFile(await openFile(source, options));
  }

  /** The checked header (frozen). */
  get header(): Readonly<Header> {
    return this.opened.header;
  }

  /** The checked meta (frozen). */
  get meta(): Readonly<Meta> {
    return this.opened.meta;
  }

  /** The record with exactly `key`, or null. */
  async get(query: Uint8Array): Promise<FoundRecord | null> {
    if (query.length < 1 || query.length > MAX_KEY_BYTES) return null;
    // A copy: the caller may reuse its buffer while the lookup waits for reads.
    const key = new Uint8Array(query);
    const children = await this.childrenFor(key);
    const index = children === null ? -1 : lastAtOrBelow(children.keys, key);
    if (children === null || index < 0) return null;
    const ref = refOf(children, index);
    const records = await readBlock(this.opened, ref.block, ref.interval, ref.where);
    const record = records.find((r) => compareBytes(r.key, key) === 0);
    return record === undefined ? null : this.found(record, ref.where);
  }

  /** Records with `from` ≤ key < `to`, in key order; stops when the caller stops or at `limit`. */
  scan(options: ScanOptions = {}): AsyncGenerator<FoundRecord> {
    // Copies of the bounds, taken when the scan is made: the caller may reuse its buffers.
    // A bound longer than any key compares like its first 1 025 bytes, so no more is copied.
    const copy = (bound: Uint8Array | undefined) =>
      bound === undefined ? undefined : new Uint8Array(bound.subarray(0, MAX_KEY_BYTES + 1));
    return this.scanRange(copy(options.from), copy(options.to), options.limit);
  }

  private async *scanRange(from: Uint8Array | undefined, to: Uint8Array | undefined, limit: number | undefined) {
    let left = limit ?? Number.POSITIVE_INFINITY;
    if (left <= 0 || (from !== undefined && atOrPast(from, to))) return;
    for await (const ref of this.blocksFrom(from, to)) {
      for (const record of await readBlock(this.opened, ref.block, ref.interval, ref.where)) {
        if (from !== undefined && compareBytes(record.key, from) < 0) continue;
        if (atOrPast(record.key, to)) return;
        yield this.found(record, ref.where);
        left -= 1;
        if (left <= 0) return;
      }
    }
  }

  private found(record: FileRecord, where: string): FoundRecord {
    const meta = this.opened.meta;
    const rows = meta.payload === 'bytes' ? null : checkRowPayload(meta, record.key, record.payload, where);
    // Copies: a returned record never shares memory with the block or with other records.
    return { key: new Uint8Array(record.key), payload: new Uint8Array(record.payload), rows };
  }

  private rootChildren(): Children {
    return { blocks: this.opened.blocks, keys: this.rootKeys, interval: WHOLE, label: '' };
  }

  private async leaf(index: number): Promise<Children> {
    const cached = this.leafCache.get(index);
    if (cached !== undefined) return cached;
    const pending = this.leafReads.get(index);
    if (pending !== undefined) return pending;
    const read = this.readLeafChildren(index).finally(() => this.leafReads.delete(index));
    this.leafReads.set(index, read);
    return read;
  }

  private async readLeafChildren(index: number): Promise<Children> {
    const interval = childInterval(this.rootKeys, index, WHOLE);
    const { blocks, inflatedBytes } = await readLeaf(this.opened, index, interval);
    const children = { blocks, keys: blocks.map((b) => b.entry.key), interval, label: ` of leaf page ${index}` };
    this.leafCache.put(index, children, inflatedBytes + blocks.length * ENTRY_OVERHEAD);
    return children;
  }

  /** The blocks among which `key` would be: the root's, or those of its leaf page; null when it is before all. */
  private async childrenFor(key: Uint8Array): Promise<Children | null> {
    if (this.opened.header.levels === 1) return this.rootChildren();
    const leaf = lastAtOrBelow(this.rootKeys, key);
    return leaf < 0 ? null : this.leaf(leaf);
  }

  private async *blocksFrom(from: Uint8Array | undefined, to: Uint8Array | undefined): AsyncGenerator<BlockRef> {
    const start = Math.max(0, from === undefined ? 0 : lastAtOrBelow(this.rootKeys, from));
    if (this.opened.header.levels === 1) {
      yield* this.blocksOf(this.rootChildren(), start, to);
      return;
    }
    for (let i = start; i < this.rootKeys.length && !atOrPast(this.rootKeys[i]!, to); i += 1) {
      const children = await this.leaf(i);
      const first = i === start && from !== undefined ? Math.max(0, lastAtOrBelow(children.keys, from)) : 0;
      yield* this.blocksOf(children, first, to);
    }
  }

  private *blocksOf(children: Children, first: number, to: Uint8Array | undefined): Generator<BlockRef> {
    for (let j = first; j < children.keys.length && !atOrPast(children.keys[j]!, to); j += 1) {
      yield refOf(children, j);
    }
  }
}

export async function openIndexedFile(source: RangeSource, options: OpenOptions = {}): Promise<IndexedFile> {
  return IndexedFile.open(source, options);
}
