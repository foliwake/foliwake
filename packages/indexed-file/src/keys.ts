// Keys (spec §4): byte strings of 1 to 1 024 bytes, unique, sorted by plain byte comparison.
import { MAX_KEY_BYTES } from './constants.js';
import { invalidInput } from './errors.js';
import { geoKeyBytes, uint64Bytes } from './geo.js';
import { checkKeySpec, type KeyComponent } from './meta.js';
import { textProblem } from './unicode.js';

const ENCODER = new TextEncoder();
const HEX64 = /^[0-9a-f]{16}$/;
const TWO_63 = 2n ** 63n;

/** A geo key part: the point; strings are decimal text as stored in a row. */
export interface GeoPoint {
  lat: number | string;
  lng: number | string;
}

export type KeyValue = string | number | Uint8Array | GeoPoint;

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return compareBytes(a, b) === 0;
}

/**
 * Input longer than this cannot normalize into a key: NFC composes a character from at most four code points
 * (Greek with three marks), so eight times the key size leaves a wide margin.
 */
const MAX_STRING_INPUT = 8 * MAX_KEY_BYTES;

function stringBytes(value: KeyValue, where: string): Uint8Array {
  if (typeof value !== 'string' || !value.isWellFormed()) throw invalidInput(`${where}: a string key needs text`);
  if (value.length > MAX_STRING_INPUT) throw invalidInput(`${where}: a key is longer than ${MAX_KEY_BYTES} bytes`);
  const text = value.normalize('NFC');
  // Every UTF-16 code unit of the normalized text is at least one UTF-8 byte: a longer text is not encoded.
  if (text.length > MAX_KEY_BYTES) throw invalidInput(`${where}: a key is longer than ${MAX_KEY_BYTES} bytes`);
  if (textProblem(text) !== null) throw invalidInput(`${where}: a string key with an unassigned code point`);
  return ENCODER.encode(text);
}

function safeInteger(value: KeyValue, min: number, max: number, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidInput(`${where}: an integer key is out of its range`);
  }
  return value;
}

function u32Bytes(value: number): Uint8Array {
  return Uint8Array.of(value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function hash64Bytes(value: KeyValue, where: string): Uint8Array {
  if (typeof value !== 'string' || !HEX64.test(value)) throw invalidInput(`${where}: a hash64 key is 16 hex digits`);
  return uint64Bytes(BigInt(`0x${value}`));
}

function fixedBytes(value: KeyValue, width: number, where: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== width) throw invalidInput(`${where}: needs ${width} bytes`);
  return value;
}

function coordinate(value: number | string, where: string): number {
  if (typeof value === 'number') return value;
  if (!/^-?[0-9]{1,40}(\.[0-9]{1,40})?$/.test(value)) throw invalidInput(`${where}: a coordinate is not decimal`);
  return Number(value);
}

function geoBytes(value: KeyValue, bits: number, where: string): Uint8Array {
  if (typeof value !== 'object' || value instanceof Uint8Array) throw invalidInput(`${where}: a geo key needs a point`);
  return geoKeyBytes(coordinate(value.lat, where), coordinate(value.lng, where), bits);
}

/** The bytes of one component, before composite escaping. */
export function componentBytes(component: KeyComponent, value: KeyValue, where: string): Uint8Array {
  switch (component.type) {
    case 'string':
      return stringBytes(value, where);
    case 'hash64':
      return hash64Bytes(value, where);
    case 'u64':
      return uint64Bytes(BigInt(safeInteger(value, 0, Number.MAX_SAFE_INTEGER, where)));
    case 'i64':
      return uint64Bytes(BigInt(safeInteger(value, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, where)) + TWO_63);
    case 'u32':
      return u32Bytes(safeInteger(value, 0, 0xffffffff, where));
    case 'bytes':
      return fixedBytes(value, component.width, where);
    case 'geo':
      return geoBytes(value, component.bits, where);
  }
}

/** A string part of a composite key: 0x00 is written 0x00 0xFF, and the part ends with 0x00 0x01. */
function escapeStringPart(bytes: Uint8Array): number[] {
  const out: number[] = [];
  for (const byte of bytes) {
    out.push(byte);
    if (byte === 0) out.push(0xff);
  }
  out.push(0x00, 0x01);
  return out;
}

function joinParts(parts: (Uint8Array | number[])[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** The encoded length of a string part of a composite key: its bytes, one more per 0x00, and the end mark. */
function escapedLength(bytes: Uint8Array): number {
  let zeros = 0;
  for (const byte of bytes) if (byte === 0) zeros += 1;
  return bytes.length + zeros + 2;
}

/** The key of `values` (one per component, in order). Refuses an empty key and one over 1 024 bytes. */
export function encodeKey(spec: readonly KeyComponent[], values: readonly KeyValue[]): Uint8Array {
  const key = checkKeySpec(spec, (message) => invalidInput(message));
  if (values.length !== key.length) throw invalidInput(`a key needs ${key.length} values, got ${values.length}`);
  const parts: (Uint8Array | number[])[] = [];
  let length = 0;
  key.forEach((component, i) => {
    const bytes = componentBytes(component, values[i]!, `key component "${component.name}"`);
    const escaped = key.length > 1 && component.type === 'string';
    length += escaped ? escapedLength(bytes) : bytes.length;
    if (length > MAX_KEY_BYTES) throw invalidInput(`a key is longer than ${MAX_KEY_BYTES} bytes`);
    parts.push(escaped ? escapeStringPart(bytes) : bytes);
  });
  if (length === 0) throw invalidInput('a key is empty');
  return joinParts(parts);
}
