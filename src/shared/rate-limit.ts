// Fixed-window counters per key, in memory: enough for one listener. Several
// instances need a shared store.
export class RateLimit {
  readonly #windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts one hit; false when the key is over its limit in this window. */
  hit(key: string): boolean {
    const now = this.now();
    const current = this.#windows.get(key);
    if (!current || now - current.start >= this.windowMs) {
      if (this.#windows.size > 10_000) this.#sweep(now);
      this.#windows.set(key, { start: now, count: 1 });
      return true;
    }
    current.count += 1;
    return current.count <= this.limit;
  }

  /** Whether the key is over its limit, without counting. */
  blocked(key: string): boolean {
    const current = this.#windows.get(key);
    return current != null && this.now() - current.start < this.windowMs && current.count >= this.limit;
  }

  #sweep(now: number): void {
    for (const [key, window] of this.#windows) if (now - window.start >= this.windowMs) this.#windows.delete(key);
  }
}
