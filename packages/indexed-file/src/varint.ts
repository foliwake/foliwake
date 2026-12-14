// Unsigned LEB128 varints: shortest form, at most 8 bytes, at most 2^53 − 1 (spec §5.1).
import { MAX_VARINT_BYTES } from './constants.js';
import { damaged, invalidInput } from './errors.js';

const SEVEN_BITS = 128;

export function varintLength(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw invalidInput('a varint must be a safe non-negative integer');
  let length = 1;
  for (let rest = Math.floor(value / SEVEN_BITS); rest > 0; rest = Math.floor(rest / SEVEN_BITS)) length += 1;
  return length;
}

export function encodeVarint(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) throw invalidInput('a varint must be a safe non-negative integer');
  const out = new Uint8Array(varintLength(value));
  let rest = value;
  for (let i = 0; i < out.length; i += 1) {
    const low = rest % SEVEN_BITS;
    rest = Math.floor(rest / SEVEN_BITS);
    out[i] = rest > 0 ? low | SEVEN_BITS : low;
  }
  return out;
}

export interface VarintRead {
  value: number;
  next: number;
}

/** Reads one varint at `offset`; `where` names the place in a refusal. */
export function readVarint(bytes: Uint8Array, offset: number, where: string): VarintRead {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < MAX_VARINT_BYTES; i += 1) {
    const byte = bytes[offset + i];
    if (byte === undefined) throw damaged(`${where}: a varint runs past the end`);
    value += (byte & 0x7f) * scale;
    if ((byte & SEVEN_BITS) === 0) return finishVarint(value, byte, i, offset, where);
    scale *= SEVEN_BITS;
  }
  throw damaged(`${where}: a varint is longer than ${MAX_VARINT_BYTES} bytes`);
}

function finishVarint(value: number, last: number, index: number, offset: number, where: string): VarintRead {
  if (index > 0 && last === 0) throw damaged(`${where}: a varint is not in its shortest form`);
  if (!Number.isSafeInteger(value)) throw damaged(`${where}: a varint is above 2^53 - 1`);
  return { value, next: offset + index + 1 };
}
