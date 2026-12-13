// A bounded reader over one inflated page or block. Every read checks that the bytes are there.
import { damaged } from './errors.js';
import { readVarint } from './varint.js';

export class Cursor {
  pos = 0;

  constructor(
    readonly bytes: Uint8Array,
    readonly where: string,
  ) {}

  get done(): boolean {
    return this.pos === this.bytes.length;
  }

  varint(): number {
    const { value, next } = readVarint(this.bytes, this.pos, this.where);
    this.pos = next;
    return value;
  }

  take(length: number): Uint8Array {
    if (this.pos + length > this.bytes.length) throw damaged(`${this.where}: runs past its end`);
    const out = this.bytes.subarray(this.pos, this.pos + length);
    this.pos += length;
    return out;
  }

  /** A key: its length first when keys are variable (`keyWidth` 0), then its bytes. */
  key(keyWidth: number, longestKey: number): Uint8Array {
    const length = keyWidth === 0 ? this.varint() : keyWidth;
    if (length < 1 || length > longestKey) throw damaged(`${this.where}: a key length outside 1..${longestKey}`);
    return this.take(length);
  }

  end(): void {
    if (!this.done) throw damaged(`${this.where}: bytes are left over`);
  }
}
