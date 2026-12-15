// The in-memory part of the external sort, inside one byte budget: entry bytes go into one arena, and each entry's
// lengths, position, row number and place in the sort order into typed arrays (28 bytes an entry). Everything the
// buffer allocates (arena and arrays, at their full capacity) stays within the budget; while one of them grows, the
// old and the new copy exist for a moment, and the sort itself works on a temporary copy of the order (8 bytes an
// entry). Sorting orders entry numbers in place; comparing reads the arena.
import type { SortEntry } from './external-sort.js';
import { writeRunFile } from './run-writer.js';

/** Bytes of the typed arrays per entry: start, three lengths, sort order (4 each) and row number (8). */
const PER_ENTRY = 28;
const FIRST_ARENA = 65_536;
const FIRST_ENTRIES = 1024;
/** Arena offsets are 32-bit. */
const MAX_ARENA = 0xffff_ffff;

class Columns {
  starts: Uint32Array;
  keyLengths: Uint32Array;
  primaryLengths: Uint32Array;
  rowLengths: Uint32Array;
  ordinals: Float64Array;
  order: Uint32Array;

  constructor(readonly capacity: number) {
    this.starts = new Uint32Array(capacity);
    this.keyLengths = new Uint32Array(capacity);
    this.primaryLengths = new Uint32Array(capacity);
    this.rowLengths = new Uint32Array(capacity);
    this.ordinals = new Float64Array(capacity);
    this.order = new Uint32Array(capacity);
  }

  /** The same columns with room for `capacity` entries, the first `count` copied. */
  grown(capacity: number, count: number): Columns {
    const next = new Columns(capacity);
    next.starts.set(this.starts.subarray(0, count));
    next.keyLengths.set(this.keyLengths.subarray(0, count));
    next.primaryLengths.set(this.primaryLengths.subarray(0, count));
    next.rowLengths.set(this.rowLengths.subarray(0, count));
    next.ordinals.set(this.ordinals.subarray(0, count));
    return next;
  }
}

export class SortBuffer {
  private arena = new Uint8Array(0);
  private used = 0;
  private columns = new Columns(0);
  count = 0;
  /** How many times the arena or the entry arrays were reallocated (a test bounds the copying with it). */
  growths = 0;

  constructor(private readonly capacity: number) {}

  private allocated(arena: number, entries: number): number {
    return arena + entries * PER_ENTRY;
  }

  /**
   * The arena size and entry capacity after taking `bytes` more, or null when the buffer must spill first. Each
   * grows by doubling; when doubling would pass the budget it grows once to all the budget leaves it, and after
   * that the buffer spills: no structure is copied more than a logarithmic number of times. Arena offsets stay
   * below 4 GiB (they are 32-bit).
   */
  private growth(bytes: number): { arena: number; entries: number } | null {
    const needArena = this.used + bytes;
    const needEntries = this.count + 1;
    let arena = this.arena.length;
    let entries = this.columns.capacity;
    if (needEntries > entries) {
      entries = Math.max(needEntries, 2 * Math.max(entries, FIRST_ENTRIES / 2));
      if (this.allocated(arena, entries) > this.capacity) entries = Math.floor((this.capacity - arena) / PER_ENTRY);
      if (entries < needEntries) return null;
    }
    if (needArena > arena) {
      const room = Math.min(this.capacity - entries * PER_ENTRY, MAX_ARENA);
      arena = Math.min(Math.max(needArena, 2 * Math.max(arena, FIRST_ARENA)), room);
      if (arena < needArena) return null;
    }
    return { arena, entries };
  }

  /** True when `entry` fits the budget with everything allocated so far (a buffer always takes its first entry). */
  fits(entry: SortEntry): boolean {
    return this.count === 0 || this.growth(entry.key.length + entry.primaryKey.length + entry.row.length) !== null;
  }

  add(entry: SortEntry): void {
    const bytes = entry.key.length + entry.primaryKey.length + entry.row.length;
    // A lone entry larger than the budget still gets a buffer of its own size.
    const size = this.growth(bytes) ?? { arena: this.used + bytes, entries: this.count + 1 };
    if (size.arena > this.arena.length) this.growArena(size.arena);
    if (size.entries > this.columns.capacity) {
      this.columns = this.columns.grown(size.entries, this.count);
      this.growths += 1;
    }
    const i = this.count;
    this.columns.starts[i] = this.used;
    for (const part of [entry.key, entry.primaryKey, entry.row]) {
      this.arena.set(part, this.used);
      this.used += part.length;
    }
    this.columns.keyLengths[i] = entry.key.length;
    this.columns.primaryLengths[i] = entry.primaryKey.length;
    this.columns.rowLengths[i] = entry.row.length;
    this.columns.ordinals[i] = entry.ordinal;
    this.count += 1;
  }

  private growArena(size: number): void {
    this.growths += 1;
    const grown = new Uint8Array(size);
    grown.set(this.arena.subarray(0, this.used));
    this.arena = grown;
  }

  /** Compares `lengthA` bytes at `a` with `lengthB` bytes at `b`, as plain byte strings. */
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
    const c = this.columns;
    const [a, b] = [c.starts[i]!, c.starts[j]!];
    const [ka, kb] = [c.keyLengths[i]!, c.keyLengths[j]!];
    const byKey = this.compareRange(a, ka, b, kb);
    if (byKey !== 0) return byKey;
    return this.compareRange(a + ka, c.primaryLengths[i]!, b + kb, c.primaryLengths[j]!);
  };

  /** Entry numbers in sorted order (key, then primary key), in the budgeted order array. */
  order(): Uint32Array {
    const order = this.columns.order.subarray(0, this.count);
    for (let i = 0; i < this.count; i += 1) order[i] = i;
    return order.sort(this.compare);
  }

  /** The entry `i`, as copies (nothing points into the arena, which is reused). */
  entry(i: number): SortEntry {
    const c = this.columns;
    const start = c.starts[i]!;
    const keyEnd = start + c.keyLengths[i]!;
    const primaryEnd = keyEnd + c.primaryLengths[i]!;
    return {
      key: this.arena.slice(start, keyEnd),
      primaryKey: this.arena.slice(keyEnd, primaryEnd),
      row: this.arena.slice(primaryEnd, primaryEnd + c.rowLengths[i]!),
      ordinal: c.ordinals[i]!,
    };
  }

  /** Writes the entries in `order` as one run file (the format the run reader takes). */
  async writeRun(file: string, order: Uint32Array): Promise<void> {
    const entries = (function* (buffer: SortBuffer) {
      for (const i of order) yield buffer.entry(i);
    })(this);
    await writeRunFile(file, entries);
  }

  /** Empties the buffer; `release` also gives its memory back (before a merge, which needs no buffer). */
  clear(release = false): void {
    this.used = 0;
    this.count = 0;
    if (release) {
      this.arena = new Uint8Array(0);
      this.columns = new Columns(0);
    }
  }
}
