// The in-memory part of the external sort: entries are copied into one growing byte arena, with five numbers per
// entry beside it, so the memory a buffer uses is close to what it counts (JavaScript objects per entry would
// cost several times their bytes). Sorting orders entry numbers; comparing reads the arena in place.
import type { SortEntry } from './external-sort.js';
import { writeRunFile } from './run-writer.js';

/**
 * What one entry costs besides its bytes: five numbers in arrays and one in the sort order, 8 bytes each, twice
 * over for the slack of growing arrays and for the sort's work space.
 */
const PER_ENTRY = 96;
const FIRST_ARENA = 1_048_576;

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

  /**
   * True when `entry` still fits the budget: its bytes, what is already held and the cost of every entry's numbers
   * (a buffer always takes its first entry). The arena never grows past the budget left after those numbers.
   */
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

  /** Grows the arena by doubling, within the budget left for bytes (a lone oversized entry gets its own size). */
  private reserve(bytes: number): void {
    if (this.used + bytes <= this.arena.length) return;
    let size = Math.max(this.arena.length, FIRST_ARENA);
    while (size < this.used + bytes) size *= 2;
    const room = this.capacity - (this.count + 1) * PER_ENTRY;
    size = Math.max(this.used + bytes, Math.min(size, room));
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
    const entries = (function* (buffer: SortBuffer) {
      for (const i of order) yield buffer.entry(i);
    })(this);
    await writeRunFile(file, entries);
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
