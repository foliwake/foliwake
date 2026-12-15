// A bounded reader over one inflated page or block. Every read checks that the bytes are there.
import { damaged } from './errors.js';
import { encodedKeyProblem } from './key-check.js';
import type { KeyComponent } from './meta.js';
import { readVarint } from './varint.js';

/** What every key of a file must be: its width (0 = variable), the header's longest key, the meta's key spec. */
export interface KeyShape {
  keyWidth: number;
  longestKey: number;
  spec: readonly KeyComponent[];
}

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

  /** A key: its length first when keys are variable (`keyWidth` 0), then its bytes, checked against the spec. */
  key(shape: KeyShape): Uint8Array {
    const length = shape.keyWidth === 0 ? this.varint() : shape.keyWidth;
    if (length < 1 || length > shape.longestKey) {
      throw damaged(`${this.where}: a key length outside 1..${shape.longestKey}`);
    }
    const key = this.take(length);
    const problem = encodedKeyProblem(shape.spec, key);
    if (problem !== null) throw damaged(`${this.where}: ${problem}`);
    return key;
  }

  end(): void {
    if (!this.done) throw damaged(`${this.where}: bytes are left over`);
  }
}
