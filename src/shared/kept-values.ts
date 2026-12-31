// Release records, and values made from them, kept in memory by name and bounded by the bytes they hold, as every
// cache of release records is (record-memory.ts of the versioned repository). Callers that miss together share one
// build, so a record many ask for at once is read and parsed once.
import { type BoundedMap, createRecordCache, memoryOfValue } from '@foliwake/origin/bounded-map';

export class KeptValues<V = unknown> {
  readonly #kept: BoundedMap<Promise<V>>;
  /** Being built: a value is counted, and kept, when it is there. */
  readonly #building = new Map<string, Promise<V>>();

  /** `limit`: bytes of memory; absent: what a cache of release records holds. */
  constructor(limit?: number) {
    this.#kept = createRecordCache(limit);
  }

  /**
   * The value kept for `name`, or the one `build` gives. A build that fails is not kept, nor is a value too large to
   * fit: it is answered, and built again next time.
   *
   * What a function in the value holds cannot be seen. Keep data instead, or name it in `alsoHolds`.
   */
  valueOf<T extends V>(name: string, build: () => Promise<T>, alsoHolds?: unknown): Promise<T> {
    const known = this.#kept.get(name) ?? this.#building.get(name);
    if (known) return known as Promise<T>;
    const value = build();
    this.#building.set(name, value);
    this.#keepWhenBuilt(name, value, alsoHolds);
    return value;
  }

  /** The next caller builds the value again. */
  forget(name: string): void {
    this.#kept.delete(name);
    this.#building.delete(name);
  }

  #keepWhenBuilt(name: string, value: Promise<V>, alsoHolds: unknown): void {
    // False when it was forgotten, or built again, meanwhile.
    const isCurrent = () => this.#building.get(name) === value && this.#building.delete(name);
    const keep = (built: V) => {
      if (isCurrent()) this.#kept.set(name, value, memoryOfValue([built, alsoHolds]));
    };
    value.then(keep, isCurrent);
  }
}
