// Values made from release records, kept in memory by name and bounded by the bytes they hold, as every cache of
// release records is (@foliwake/origin/bounded-map). Callers that miss together share one build.
import { type BoundedMap, createRecordCache, memoryOfValue } from '@foliwake/origin/bounded-map';

export class KeptValues {
  readonly #kept: BoundedMap<Promise<unknown>>;
  /** Being built: a value is counted, and kept, when it is there. */
  readonly #building = new Map<string, Promise<unknown>>();

  /** `limit`: bytes of memory; absent: what a cache of release records holds. */
  constructor(limit?: number) {
    this.#kept = createRecordCache(limit);
  }

  /**
   * The value kept for `name`, or the one `build` gives. A build that fails is not kept, nor is a value too large to
   * fit: it is answered, and built again next time.
   */
  valueOf<T>(name: string, build: () => Promise<T>): Promise<T> {
    const known = this.#kept.get(name) ?? this.#building.get(name);
    if (known) return known as Promise<T>;
    const value = build();
    this.#building.set(name, value);
    this.#keepWhenBuilt(name, value);
    return value;
  }

  /** The next caller builds the value again. */
  forget(name: string): void {
    this.#kept.delete(name);
    this.#building.delete(name);
  }

  #keepWhenBuilt(name: string, value: Promise<unknown>): void {
    // False when it was forgotten, or built again, meanwhile.
    const isCurrent = () => this.#building.get(name) === value && this.#building.delete(name);
    const keep = (built: unknown) => {
      if (isCurrent()) this.#kept.set(name, value, memoryOfValue(built));
    };
    value.then(keep, isCurrent);
  }
}
