// A least-recently-used map bounded by total size: the origin's in-memory caches of immutable records
// and bodies must fit a small runtime (a Worker has 128 MB). Eviction only costs another store read.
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
