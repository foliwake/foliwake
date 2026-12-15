// A bounded-memory external merge sort for `foliwake index build` (design §9.3): entries fill a buffer of at most
// `memoryBytes` (sort-buffer.ts), which is sorted and written as a run file; runs are merged, at most 64 at a
// time. The order is total (key, then primary key, then nothing: equal pairs are the caller's error), so the
// output does not depend on the input order or the memory budget. Run files live in a private work folder;
// nothing there is reused.
import { rm } from 'node:fs/promises';
import path from 'node:path';

import { compareBytes } from '@foliwake/indexed-file';

import { RunReader } from './run-reader.js';
import { writeRunFile } from './run-writer.js';
import { SortBuffer } from './sort-buffer.js';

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
  /** Run files by generation: a run of generation g merges 64 runs of generation g − 1. */
  private generations: string[][] = [];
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

  /** Writes the buffer as a run of generation 0. */
  private async spill(): Promise<void> {
    if (this.buffer.count === 0) return;
    const file = this.nextRunFile();
    await this.buffer.writeRun(file, this.buffer.order());
    this.buffer.clear();
    await this.addRun(0, file);
  }

  /**
   * Adds a run to its generation; 64 runs of one generation merge into one of the next. Every entry is rewritten
   * once per generation (logarithmic in the number of runs), and at most 63 runs wait in each generation.
   */
  private async addRun(generation: number, file: string): Promise<void> {
    const runs = (this.generations[generation] ??= []);
    runs.push(file);
    if (runs.length < FAN_IN) return;
    this.generations[generation] = [];
    this.stats.mergePasses += 1;
    const merged = this.nextRunFile();
    await writeMerged(merged, runs);
    await this.addRun(generation + 1, merged);
  }

  /** The runs left for the final merge: at most 64, the smaller generations merged first when there are more. */
  private async finalRuns(): Promise<string[]> {
    let pending = this.generations.flat();
    for (let g = 0; pending.length > FAN_IN; g += 1) {
      const runs = this.generations[g] ?? [];
      if (runs.length < 2) continue;
      this.generations[g] = [];
      this.stats.mergePasses += 1;
      const merged = this.nextRunFile();
      await writeMerged(merged, runs);
      (this.generations[g + 1] ??= []).push(merged);
      pending = this.generations.flat();
    }
    return pending;
  }

  /** All entries in order. Entries that fit the budget never touch the disk. */
  async *sorted(): AsyncGenerator<SortEntry> {
    if (this.generations.length === 0) {
      for (const i of this.buffer.order()) yield this.buffer.entry(i);
      this.buffer.clear();
      return;
    }
    await this.spill();
    this.buffer.clear(true);
    const runs = await this.finalRuns();
    if (runs.length > 1) this.stats.mergePasses += 1;
    yield* mergeRuns(runs);
  }
}

/** Merges `inputs` into one new run file, then removes them. */
async function writeMerged(file: string, inputs: string[]): Promise<void> {
  await writeRunFile(file, mergeRuns(inputs));
  await Promise.all(inputs.map((input) => rm(input, { force: true })));
}
