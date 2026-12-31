// Release records, and values made from them, kept in memory by name and bounded by the bytes they hold, as every
// cache of release records is (record-memory.ts of the versioned repository). Callers that miss together share one
// build (share-read.ts there).
import { type BoundedMap, createRecordCache, memoryOfValue } from '@foliwake/origin/bounded-map';
import { type ReadsUnderWay, shareRead } from '@foliwake/versioned-repository/foliwake-records';

export class KeptValues<V = unknown> {
  readonly #kept: BoundedMap<Promise<V>>;
  /** Being built: a value is counted, and kept, when it is there. */
  readonly #building: ReadsUnderWay = new Map();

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
    const known = this.#kept.get(name);
    if (known) return known as Promise<T>;
    return shareRead(this.#building, name, build, (value) => {
      this.#kept.set(name, Promise.resolve(value), memoryOfValue([value, alsoHolds]));
    });
  }

  /** The next caller builds the value again. */
  forget(name: string): void {
    this.#kept.delete(name);
    this.#building.delete(name);
  }
}
