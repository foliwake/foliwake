// The whole check (spec §8.2): one pass over every page and block in index order, in bounded memory (one
// leaf page and one block at a time). It adds to the lookup checks: every payload, the record count and the
// longest key of the header.
import { damaged } from './errors.js';
import type { Header } from './header.js';
import { childInterval, type BlockEntry } from './index-pages.js';
import { type Interval, WHOLE } from './interval.js';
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
import { checkRowPayload } from './rows.js';

export interface VerifyReport {
  header: Header;
  meta: Meta;
  records: number;
  blocks: number;
  leaves: number;
}

export interface VerifyOptions extends OpenOptions {
  /**
   * Called after each block with the blocks checked so far and the bytes of their records (keys and payloads, as
   * inflated). What it throws ends the check, so a caller can bound the work a small, highly compressed file makes.
   */
  onProgress?: (blocksChecked: number, recordBytes: number) => void;
}

class Tally {
  records = 0;
  blocks = 0;
  recordBytes = 0;
  longestKey = 0;

  add(records: readonly FileRecord[]): void {
    for (const { key, payload } of records) {
      this.longestKey = Math.max(this.longestKey, key.length);
      this.recordBytes += key.length + payload.length;
    }
    this.records += records.length;
    this.blocks += 1;
  }
}

async function checkBlocks(
  opened: OpenedFile,
  blocks: Placed<BlockEntry>[],
  parent: Interval,
  label: string,
  tally: Tally,
  options: VerifyOptions,
): Promise<void> {
  const keys = blocks.map((b) => b.entry.key);
  for (let i = 0; i < blocks.length; i += 1) {
    const where = `block ${i}${label}`;
    const records = await readBlock(opened, blocks[i]!, childInterval(keys, i, parent), where);
    for (const record of records) {
      if (opened.meta.payload !== 'bytes') checkRowPayload(opened.meta, record.key, record.payload, where);
    }
    tally.add(records);
    options.onProgress?.(tally.blocks, tally.recordBytes);
  }
}

async function checkLeaves(opened: OpenedFile, tally: Tally, options: VerifyOptions): Promise<void> {
  const rootKeys = opened.leaves.map((leaf) => leaf.entry.key);
  for (let i = 0; i < opened.leaves.length; i += 1) {
    const interval = childInterval(rootKeys, i, WHOLE);
    const { blocks } = await readLeaf(opened, i, interval);
    await checkBlocks(opened, blocks, interval, ` of leaf page ${i}`, tally, options);
  }
}

/** Checks a whole file; resolves with its counts or rejects with the first rule it breaks. */
export async function verifyIndexedFile(source: RangeSource, options: VerifyOptions = {}): Promise<VerifyReport> {
  const opened = await openFile(source, options);
  const tally = new Tally();
  if (opened.header.levels === 1) await checkBlocks(opened, opened.blocks, WHOLE, '', tally, options);
  else await checkLeaves(opened, tally, options);
  const { header } = opened;
  if (tally.records !== header.recordCount)
    throw damaged(`${tally.records} records, the header says ${header.recordCount}`);
  if (tally.longestKey !== header.longestKey) throw damaged('the longest key differs from the header');
  return { header, meta: opened.meta, records: tally.records, blocks: tally.blocks, leaves: opened.leaves.length };
}
