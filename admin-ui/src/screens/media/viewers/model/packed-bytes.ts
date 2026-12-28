// Bytes read one after another, up to an end: packed data that asks for more is damaged, and nothing reads on for ever.
import { damaged } from './problem';

export class PackedBytes {
  readonly #bytes: Uint8Array;
  readonly #end: number;
  #at: number;

  /** From `from` up to, and without, `end`. */
  constructor(bytes: Uint8Array, from: number, end: number) {
    if (from > end || end > bytes.length) throw damaged();
    this.#bytes = bytes;
    this.#at = from;
    this.#end = end;
  }

  next(): number {
    if (this.#at >= this.#end) throw damaged();
    return this.#bytes[this.#at++]!;
  }

  take(length: number): Uint8Array {
    const from = this.#at;
    if (from + length > this.#end) throw damaged();
    this.#at += length;
    return this.#bytes.subarray(from, from + length);
  }

  /** A number of 32 bits in groups of seven, the lowest first: of the fifth group only four bits are left. */
  nextNumber(): number {
    let number = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.next();
      if (shift === 28 && byte > 0x0f) throw damaged();
      number |= (byte & 0x7f) << shift;
      if (byte < 0x80) return number >>> 0;
    }
    throw damaged();
  }

  expectEnd(): void {
    if (this.#at !== this.#end) throw damaged();
  }
}

/** The signed number behind an unsigned one: 0, -1, 1, -2, 2 … */
export const unzigzag = (value: number): number => (value >>> 1) ^ -(value & 1);
