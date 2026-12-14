// The in-memory part of the external sort: entries are copied into one growing byte arena, with five numbers per
// entry beside it, so the memory a buffer uses is close to what it counts (JavaScript objects per entry would
// cost several times their bytes). Sorting orders entry numbers; comparing reads the arena in place.
import { open } from 'node:fs/promises';

import { encodeVarint } from '@foliwake/indexed-file';

import type { SortEntry } from './external-sort.js';
import { writeAll } from './write-all.js';

/** What one entry costs besides its bytes: five numbers in arrays and one in the sort order. */
const PER_ENTRY = 48;
const FIRST_ARENA = 1_048_576;
const WRITE_CHUNK = 1_048_576;

export class SortBuffer {
  private arena = new Uint8Array(0);
  private used = 0;
  private readonly starts: number[] = [];
  private readonly keyLengths: number[] = [];
  private readonly primaryLengths: number[] = [];
  private readonly rowLengths: number[] = [];
  private readonly ordinals: number[] = [];

  constructor(private readonly capacity: number) {}

  get count(): number {
    return this.starts.length;
  }

  /** True when `entry` still fits the budget (a buffer always takes its first entry). */
  fits(entry: SortEntry): boolean {
    const bytes = entry.key.length + entry.primaryKey.length + entry.row.length;
    return this.count === 0 || this.used + bytes + (this.count + 1) * PER_ENTRY <= this.capacity;
  }

  add(entry: SortEntry): void {
    const bytes = entry.key.length + entry.primaryKey.length + entry.row.length;
    this.reserve(bytes);
    this.starts.push(this.used);
    for (const part of [entry.key, entry.primaryKey, entry.row]) {
      this.arena.set(part, this.used);
      this.used += part.length;
    }
    this.keyLengths.push(entry.key.length);
    this.primaryLengths.push(entry.primaryKey.length);
    this.rowLengths.push(entry.row.length);
    this.ordinals.push(entry.ordinal);
  }

  /** Grows the arena by doubling, never past the budget (a single entry larger than the budget gets its size). */
  private reserve(bytes: number): void {
    if (this.used + bytes <= this.arena.length) return;
    let size = Math.max(this.arena.length, FIRST_ARENA);
    while (size < this.used + bytes) size *= 2;
    size = Math.max(this.used + bytes, Math.min(size, this.capacity));
    const grown = new Uint8Array(size);
    grown.set(this.arena.subarray(0, this.used));
    this.arena = grown;
  }

  /** Compares `length` bytes at `a` with `lengthB` bytes at `b`, as plain byte strings. */
  private compareRange(a: number, lengthA: number, b: number, lengthB: number): number {
    const arena = this.arena;
    const n = Math.min(lengthA, lengthB);
    for (let i = 0; i < n; i += 1) {
      const d = arena[a + i]! - arena[b + i]!;
      if (d !== 0) return d;
    }
    return lengthA - lengthB;
  }

  private compare = (i: number, j: number): number => {
    const [a, b] = [this.starts[i]!, this.starts[j]!];
    const [ka, kb] = [this.keyLengths[i]!, this.keyLengths[j]!];
    const byKey = this.compareRange(a, ka, b, kb);
    if (byKey !== 0) return byKey;
    return this.compareRange(a + ka, this.primaryLengths[i]!, b + kb, this.primaryLengths[j]!);
  };

  /** Entry numbers in sorted order: key, then primary key. */
  order(): number[] {
    return Array.from({ length: this.count }, (_, i) => i).sort(this.compare);
  }

  /** The entry `i`, as copies (nothing points into the arena, which is reused). */
  entry(i: number): SortEntry {
    const start = this.starts[i]!;
    const keyEnd = start + this.keyLengths[i]!;
    const primaryEnd = keyEnd + this.primaryLengths[i]!;
    return {
      key: this.arena.slice(start, keyEnd),
      primaryKey: this.arena.slice(keyEnd, primaryEnd),
      row: this.arena.slice(primaryEnd, primaryEnd + this.rowLengths[i]!),
      ordinal: this.ordinals[i]!,
    };
  }

  /** Writes the entries in `order` as one run file (the format the run reader takes). */
  async writeRun(file: string, order: number[]): Promise<void> {
    const handle = await open(file, 'wx', 0o600);
    try {
      let parts: Uint8Array[] = [];
      let size = 0;
      for (const i of order) {
        for (const part of encodeEntry(this.entry(i))) {
          parts.push(part);
          size += part.length;
        }
        if (size < WRITE_CHUNK) continue;
        await writeAll(handle, Buffer.concat(parts));
        [parts, size] = [[], 0];
      }
      if (parts.length > 0) await writeAll(handle, Buffer.concat(parts));
    } finally {
      await handle.close();
    }
  }

  /** Empties the buffer; `release` also gives its arena back (before a merge, which needs no buffer). */
  clear(release = false): void {
    this.used = 0;
    if (release) this.arena = new Uint8Array(0);
    for (const list of [this.starts, this.keyLengths, this.primaryLengths, this.rowLengths, this.ordinals]) {
      list.length = 0;
    }
  }
}

/** The run-file form of an entry: key, primary key and row, each after its varint length, then the ordinal. */
export function encodeEntry(entry: SortEntry): Uint8Array[] {
  const { key, primaryKey, row } = entry;
  const lengths = [key, primaryKey, row].map((part) => encodeVarint(part.length));
  return [lengths[0]!, key, lengths[1]!, primaryKey, lengths[2]!, row, encodeVarint(entry.ordinal)];
}
