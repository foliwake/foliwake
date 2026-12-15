// The structure of an encoded key (spec §4): what a reader checks for every key of the index and of the blocks,
// and the writer for every key it is given. Problems name the rule, never the key.
import { componentWidth, type KeyComponent } from './meta.js';
import { textProblem } from './unicode.js';

const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const TWO_63 = 2n ** 63n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function uint64(bytes: Uint8Array, at: number): bigint {
  let value = 0n;
  for (let i = 0; i < 8; i += 1) value = (value << 8n) | BigInt(bytes[at + i]!);
  return value;
}

function textOf(bytes: Uint8Array): string | null {
  try {
    const text = DECODER.decode(bytes);
    return textProblem(text) === null ? text : null;
  } catch {
    return null;
  }
}

/** Why a fixed-width component at `at` is not valid, or null. */
function fixedProblem(component: KeyComponent, bytes: Uint8Array, at: number): string | null {
  if (component.type === 'u64' && uint64(bytes, at) > MAX_SAFE) return 'a u64 part above 2^53 - 1';
  if (component.type === 'i64') {
    const value = uint64(bytes, at) - TWO_63;
    if (value > MAX_SAFE || value < -MAX_SAFE) return 'an i64 part outside ±(2^53 - 1)';
  }
  if (component.type === 'geo' && uint64(bytes, at) & ((1n << BigInt(64 - component.bits)) - 1n)) {
    return 'a geo part with bits below its cell';
  }
  return null;
}

/** Reads an escaped string part at `at`; returns its end (after 0x00 0x01) or a problem. */
function stringPartEnd(bytes: Uint8Array, at: number): number | string {
  const text: number[] = [];
  for (let i = at; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) {
      text.push(bytes[i]!);
      continue;
    }
    const next = bytes[i + 1];
    if (next === 0x01) return textOf(Uint8Array.from(text)) === null ? 'a string part that is not text' : i + 2;
    if (next !== 0xff) return 'a string part with a bad escape';
    text.push(0);
    i += 1;
  }
  return 'a string part without its end';
}

function compositeProblem(key: readonly KeyComponent[], bytes: Uint8Array): string | null {
  let at = 0;
  for (const component of key) {
    if (component.type === 'string') {
      const end = stringPartEnd(bytes, at);
      if (typeof end === 'string') return end;
      at = end;
      continue;
    }
    const width = componentWidth(component);
    if (at + width > bytes.length) return 'a key shorter than its parts';
    const problem = fixedProblem(component, bytes, at);
    if (problem !== null) return problem;
    at += width;
  }
  return at === bytes.length ? null : 'bytes after the last key part';
}

/** Why `bytes` is not a key of the key spec `key`, or null. Lengths (1 to 1 024) are checked by the caller. */
export function encodedKeyProblem(key: readonly KeyComponent[], bytes: Uint8Array): string | null {
  if (key.length === 1 && key[0]!.type === 'string')
    return textOf(bytes) === null ? 'a string key that is not text' : null;
  return compositeProblem(key, bytes);
}
