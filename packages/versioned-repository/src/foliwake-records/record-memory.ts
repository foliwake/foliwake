// A least-recently-used map bounded by total size: the in-memory caches of immutable records and bodies must fit a
// small runtime (a Worker has 128 MB), and on a server the largest site must not decide how much memory it takes.
// Eviction only costs another store read. Below it: how every cache of release records counts what it holds.
export class BoundedMap<V> {
  private readonly entries = new Map<string, { value: V; size: number }>();
  private total = 0;

  constructor(
    private readonly limit: number,
    private readonly sizeOf: (value: V) => number,
  ) {}

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.total -= entry.size;
  }

  /** `size`: for a value whose size is known better than sizeOf can tell from it. */
  set(key: string, value: V, size: number = this.sizeOf(value)): void {
    const previous = this.entries.get(key);
    if (previous) {
      this.total -= previous.size;
      this.entries.delete(key);
    }
    if (size > this.limit) return;
    for (const [oldest, entry] of this.entries) {
      if (this.total + size <= this.limit) break;
      this.entries.delete(oldest);
      this.total -= entry.size;
    }
    this.entries.set(key, { value, size });
    this.total += size;
  }
}

// ---- release records in memory: one rule for every cache of them

/**
 * Memory one byte of JSON holds once parsed: 1.6 to 1.73, measured on content release records of 1,000 to
 * 200,000 entries (test/origin-limits/record-memory-probe.mjs). Reading one holds more until the parse
 * ends, about 4.4 times its size, because its bytes and its text are alive too.
 */
export const HEAP_BYTES_PER_RECORD_BYTE = 1.75;

/**
 * What a cache of release records holds in a server, for each site or listener that has one. A site of 50 pages keeps
 * some 2,000 records in it, and one whose release is as large as a release may be (12 MiB) its last three.
 */
export const RECORD_CACHE_BYTES = 64 * 1024 * 1024;

/** The memory a parsed record of `recordBytes` bytes of JSON holds. */
export const memoryOfRecord = (recordBytes: number): number => recordBytes * HEAP_BYTES_PER_RECORD_BYTE;

function partsOf(value: object): Iterable<unknown> {
  if (value instanceof Map) return [...value.keys(), ...value.values()];
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return value;
  return Object.entries(value).flat();
}

/** Punctuation around a member of an object or a list; a number or a word takes about as much. */
const JSON_MEMBER_BYTES = 4;

/**
 * The same for a value made from records, whose JSON nobody has: about the bytes it would take, by the same rule. What
 * the value holds twice counts once. It walks the whole value, so it is for what is made once and kept. What a function
 * holds cannot be seen: it counts as nothing.
 */
export function memoryOfValue(value: unknown): number {
  const seen = new Set<object>();
  const waiting: unknown[] = [value];
  let bytes = 0;
  while (waiting.length > 0) {
    const next = waiting.pop();
    bytes += JSON_MEMBER_BYTES;
    if (typeof next === 'string') bytes += next.length;
    if (typeof next !== 'object' || next === null || seen.has(next)) continue;
    seen.add(next);
    if (ArrayBuffer.isView(next)) bytes += next.byteLength;
    else for (const part of partsOf(next)) waiting.push(part);
  }
  return memoryOfRecord(bytes);
}

/** A cache of release records and of what is made from them; `set` takes the size when the caller knows it. */
export const createRecordCache = <V = unknown>(limit: number = RECORD_CACHE_BYTES): BoundedMap<V> =>
  new BoundedMap<V>(limit, memoryOfValue);
