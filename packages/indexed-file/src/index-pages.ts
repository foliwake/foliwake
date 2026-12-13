// Index pages (spec §7): an entry count, then entries in key order. A page stores sizes, never offsets: a
// child's offset is the running sum of the sizes before it, so spans can neither overlap nor leave a gap.
import { MAX_BLOCK_MEMBER, MIN_MEMBER_BYTES } from './constants.js';
import { Cursor } from './cursor.js';
import { damaged } from './errors.js';
import { type Interval, KeyOrder } from './interval.js';
import type { KeyShape } from './records.js';
import { encodeVarint } from './varint.js';

/** An entry whose child is a data block (a leaf page, or the root of one level). */
export interface BlockEntry {
  key: Uint8Array;
  size: number;
}

/** An entry of the root of two levels: a leaf page and what lies under it. */
export interface LeafEntry {
  key: Uint8Array;
  size: number;
  blocks: number;
  bytes: number;
}

export interface PageTotals {
  count: number;
  bytes: number;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function keyField(key: Uint8Array, keyWidth: number): Uint8Array[] {
  return keyWidth === 0 ? [encodeVarint(key.length), key] : [key];
}

export function encodeBlockEntry(entry: BlockEntry, keyWidth: number): Uint8Array {
  return concat([...keyField(entry.key, keyWidth), encodeVarint(entry.size)]);
}

export function encodeLeafEntry(entry: LeafEntry, keyWidth: number): Uint8Array {
  const sizes = [entry.size, entry.blocks, entry.bytes].map(encodeVarint);
  return concat([...keyField(entry.key, keyWidth), ...sizes]);
}

/** A page: the varint entry count, then the encoded entries. */
export function encodePage(entries: Uint8Array[]): Uint8Array {
  return concat([encodeVarint(entries.length), ...entries]);
}

function checkSize(size: number, max: number, where: string): number {
  if (size < MIN_MEMBER_BYTES || size > max)
    throw damaged(`${where}: a child size outside ${MIN_MEMBER_BYTES}..${max}`);
  return size;
}

function checkTotals(found: PageTotals, expected: PageTotals, where: string): void {
  if (found.count !== expected.count)
    throw damaged(`${where}: ${found.count} entries, its parent says ${expected.count}`);
  if (found.bytes !== expected.bytes)
    throw damaged(`${where}: child sizes sum to ${found.bytes}, not ${expected.bytes}`);
}

/**
 * A page whose children are data blocks. `expected` is what the parent (or the header, for the root) says:
 * the entry count and the sum of the sizes.
 */
export function parseBlockPage(
  page: Uint8Array,
  shape: KeyShape,
  interval: Interval,
  expected: PageTotals,
  where: string,
): BlockEntry[] {
  const cursor = new Cursor(page, where);
  const count = cursor.varint();
  if (count !== expected.count) throw damaged(`${where}: ${count} entries, expected ${expected.count}`);
  const order = new KeyOrder(interval, where);
  const entries: BlockEntry[] = [];
  let bytes = 0;
  for (let i = 0; i < count; i += 1) {
    const key = cursor.key(shape.keyWidth, shape.longestKey);
    const size = checkSize(cursor.varint(), MAX_BLOCK_MEMBER, where);
    order.next(key);
    bytes += size;
    entries.push({ key, size });
  }
  cursor.end();
  checkTotals({ count, bytes }, expected, where);
  return entries;
}

export interface RootTotals {
  leafCount: number;
  leafBytes: number;
  blockCount: number;
  dataBytes: number;
}

function readLeafEntry(cursor: Cursor, shape: KeyShape, maxLeaf: number): LeafEntry {
  const key = cursor.key(shape.keyWidth, shape.longestKey);
  const size = checkSize(cursor.varint(), maxLeaf, cursor.where);
  const blocks = cursor.varint();
  const bytes = cursor.varint();
  if (blocks < 1) throw damaged(`${cursor.where}: a leaf with no blocks`);
  if (bytes < MIN_MEMBER_BYTES * blocks || bytes > MAX_BLOCK_MEMBER * blocks) {
    throw damaged(`${cursor.where}: block bytes under a leaf outside their bounds`);
  }
  return { key, size, blocks, bytes };
}

/** The root of two levels: leaf sizes sum to the leaf bytes, block counts and block bytes to the header's. */
export function parseRootOfLeaves(
  page: Uint8Array,
  shape: KeyShape,
  totals: RootTotals,
  maxLeaf: number,
  where: string,
): LeafEntry[] {
  const cursor = new Cursor(page, where);
  const count = cursor.varint();
  if (count !== totals.leafCount) throw damaged(`${where}: ${count} entries, the header says ${totals.leafCount}`);
  const order = new KeyOrder({ low: null, high: null }, where);
  const entries: LeafEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const entry = readLeafEntry(cursor, shape, maxLeaf);
    order.next(entry.key);
    entries.push(entry);
  }
  cursor.end();
  const sum = (pick: (e: LeafEntry) => number) => entries.reduce((n, e) => n + pick(e), 0);
  checkTotals({ count, bytes: sum((e) => e.size) }, { count, bytes: totals.leafBytes }, `${where} (leaves)`);
  checkTotals({ count, bytes: sum((e) => e.blocks) }, { count, bytes: totals.blockCount }, `${where} (block count)`);
  checkTotals({ count, bytes: sum((e) => e.bytes) }, { count, bytes: totals.dataBytes }, `${where} (block bytes)`);
  return entries;
}

/** The interval of child `i` of a page with `keys`, inside the page's own interval. */
export function childInterval(keys: Uint8Array[], i: number, parent: Interval): Interval {
  return { low: keys[i]!, high: i + 1 < keys.length ? keys[i + 1]! : parent.high };
}
