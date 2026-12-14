// A bounded-memory external merge sort for `foliwake index build` (design §9.3): entries fill a buffer of at most
// `memoryBytes` (sort-buffer.ts), which is sorted and written as a run file; runs are merged, at most 64 at a
// time. The order is total (key, then primary key, then nothing: equal pairs are the caller's error), so the
// output does not depend on the input order or the memory budget. Run files live in a private work folder;
// nothing there is reused.
import { open, rm } from 'node:fs/promises';
import path from 'node:path';

import { compareBytes } from '@foliwake/indexed-file';

import { RUN_READ_CHUNK, RunReader } from './run-reader.js';
import { encodeEntry, SortBuffer } from './sort-buffer.js';
import { writeAll } from './write-all.js';

export interface SortEntry {
  key: Uint8Array;
  /** Encoded primary key of a group's row; empty when the file has no groups. */
  primaryKey: Uint8Array;
  /** The canonical row. */
  row: Uint8Array;
  /** The 1-based row number in the input (for messages; never a value). */
  ordinal: number;
}

const FAN_IN = 64;
/** Bytes a merge collects before it writes them. */
const WRITE_CHUNK = RUN_READ_CHUNK;

export function compareEntries(a: SortEntry, b: SortEntry): number {
  return compareBytes(a.key, b.key) || compareBytes(a.primaryKey, b.primaryKey);
}

/** A binary heap of run heads, smallest entry first. */
class Heap {
  private items: { entry: SortEntry; run: RunReader }[] = [];

  get size(): number {
    return this.items.length;
  }

  push(item: { entry: SortEntry; run: RunReader }): void {
    const items = this.items;
    items.push(item);
    for (let i = items.length - 1; i > 0;) {
      const parent = (i - 1) >> 1;
      if (compareEntries(items[parent]!.entry, items[i]!.entry) <= 0) break;
      [items[parent], items[i]] = [items[i]!, items[parent]!];
      i = parent;
    }
  }

  pop(): { entry: SortEntry; run: RunReader } {
    const items = this.items;
    const top = items[0]!;
    const last = items.pop()!;
    if (items.length > 0) {
      items[0] = last;
      this.sinkDown();
    }
    return top;
  }

  private sinkDown(): void {
    const items = this.items;
    for (let i = 0; ;) {
      const [left, right] = [2 * i + 1, 2 * i + 2];
      let smallest = i;
      if (left < items.length && compareEntries(items[left]!.entry, items[smallest]!.entry) < 0) smallest = left;
      if (right < items.length && compareEntries(items[right]!.entry, items[smallest]!.entry) < 0) smallest = right;
      if (smallest === i) return;
      [items[smallest], items[i]] = [items[i]!, items[smallest]!];
      i = smallest;
    }
  }
}

async function openRuns(files: string[]): Promise<RunReader[]> {
  const runs: RunReader[] = [];
  try {
    for (const file of files) runs.push(await RunReader.open(file));
    return runs;
  } catch (error) {
    await Promise.allSettled(runs.map((run) => run.close()));
    throw error;
  }
}

async function* mergeRuns(files: string[]): AsyncGenerator<SortEntry> {
  const runs = await openRuns(files);
  try {
    const heap = new Heap();
    for (const run of runs) {
      const entry = await run.next();
      if (entry !== null) heap.push({ entry, run });
    }
    while (heap.size > 0) {
      const { entry, run } = heap.pop();
      yield entry;
      const next = await run.next();
      if (next !== null) heap.push({ entry: next, run });
    }
  } finally {
    await Promise.allSettled(runs.map((run) => run.close()));
  }
}

export interface SortStats {
  entries: number;
  runs: number;
  mergePasses: number;
}

export class ExternalSorter {
  private readonly buffer: SortBuffer;
  private runs: string[] = [];
  private runCount = 0;
  readonly stats: SortStats = { entries: 0, runs: 0, mergePasses: 0 };

  constructor(
    private readonly workDir: string,
    memoryBytes: number,
  ) {
    this.buffer = new SortBuffer(memoryBytes);
  }

  async add(entry: SortEntry): Promise<void> {
    if (!this.buffer.fits(entry)) await this.spill();
    this.buffer.add(entry);
    this.stats.entries += 1;
  }

  private nextRunFile(): string {
    this.runCount += 1;
    this.stats.runs += 1;
    return path.join(this.workDir, `run-${this.runCount}.bin`);
  }

  private async spill(): Promise<void> {
    if (this.buffer.count === 0) return;
    const file = this.nextRunFile();
    await this.buffer.writeRun(file, this.buffer.order());
    this.runs.push(file);
    this.buffer.clear();
  }

  /** Merges groups of at most 64 runs into new runs until 64 or fewer are left. */
  private async reduceRuns(): Promise<void> {
    while (this.runs.length > FAN_IN) {
      this.stats.mergePasses += 1;
      const next: string[] = [];
      for (let i = 0; i < this.runs.length; i += FAN_IN) {
        const file = this.nextRunFile();
        const inputs = this.runs.slice(i, i + FAN_IN);
        await writeMerged(file, inputs);
        await Promise.all(inputs.map((input) => rm(input, { force: true })));
        next.push(file);
      }
      this.runs = next;
    }
  }

  /** All entries in order. Entries that fit the budget never touch the disk. */
  async *sorted(): AsyncGenerator<SortEntry> {
    if (this.runs.length === 0) {
      for (const i of this.buffer.order()) yield this.buffer.entry(i);
      this.buffer.clear();
      return;
    }
    await this.spill();
    this.buffer.clear(true);
    await this.reduceRuns();
    if (this.runs.length > 1) this.stats.mergePasses += 1;
    yield* mergeRuns(this.runs);
  }
}

async function writeMerged(file: string, inputs: string[]): Promise<void> {
  const entries: SortEntry[] = [];
  const handle = await open(file, 'wx', 0o600);
  try {
    let size = 0;
    for await (const entry of mergeRuns(inputs)) {
      entries.push(entry);
      size += entry.key.length + entry.primaryKey.length + entry.row.length;
      if (size >= WRITE_CHUNK) {
        await writeAll(handle, Buffer.concat(entries.flatMap(encodeEntry)));
        entries.length = 0;
        size = 0;
      }
    }
    if (entries.length > 0) await writeAll(handle, Buffer.concat(entries.flatMap(encodeEntry)));
  } finally {
    await handle.close();
  }
}
