// The key interval of a page or block (spec §7.2): from its first key, inclusive, to the next entry's first
// key, exclusive; the last child inherits its parent's end; the root has no end.
import { damaged } from './errors.js';
import { compareBytes, equalBytes } from './keys.js';

export interface Interval {
  /** The first key the parent lists; null only for the root. */
  low: Uint8Array | null;
  /** Exclusive end; null = no end. */
  high: Uint8Array | null;
}

export const WHOLE: Interval = { low: null, high: null };

/** Checks keys that must rise strictly, start at the interval's first key and stay inside it. */
export class KeyOrder {
  private previous: Uint8Array | null = null;

  constructor(
    private readonly interval: Interval,
    private readonly where: string,
  ) {}

  next(key: Uint8Array): void {
    const { low, high } = this.interval;
    if (this.previous === null && low !== null && !equalBytes(key, low)) {
      throw damaged(`${this.where}: the first key is not the key its parent lists`);
    }
    if (this.previous !== null && compareBytes(this.previous, key) >= 0)
      throw damaged(`${this.where}: keys do not rise`);
    if (high !== null && compareBytes(key, high) >= 0) throw damaged(`${this.where}: a key is outside its interval`);
    this.previous = key;
  }
}
