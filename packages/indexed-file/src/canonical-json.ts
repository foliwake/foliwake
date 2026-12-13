// Canonical JSON of format 2 (spec §6.1): RFC 8785 (JCS) with stricter strings and numbers.
//
// - Strings and object keys are well-formed Unicode in NFC.
// - A number is finite and not -0; it is written as ECMAScript writes it, so it reads back to itself.
// - Object keys are sorted by UTF-16 code units; a key appears once.
// A parser checks canonical form by writing what it parsed again and comparing: that also refuses duplicate
// keys, white space, other number spellings and escapes.
import { damaged, invalidInput } from './errors.js';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ENCODER = new TextEncoder();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Why a string is not allowed in canonical JSON, or null. */
export function stringProblem(text: string): string | null {
  if (!text.isWellFormed()) return 'a string with a lone surrogate';
  if (text.normalize('NFC') !== text) return 'a string that is not in NFC';
  return null;
}

function writeString(text: string): string {
  const problem = stringProblem(text);
  if (problem !== null) throw invalidInput(`canonical JSON: ${problem}`);
  return JSON.stringify(text);
}

function writeNumber(value: number): string {
  if (!Number.isFinite(value)) throw invalidInput('canonical JSON: a number that is not finite');
  if (Object.is(value, -0)) throw invalidInput('canonical JSON: -0');
  return JSON.stringify(value);
}

function writeArray(items: unknown[], depth: number, maxDepth: number): string {
  checkDepth(depth, maxDepth);
  return `[${items.map((item) => writeValue(item, depth, maxDepth)).join(',')}]`;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function writeObject(object: Record<string, unknown>, depth: number, maxDepth: number): string {
  checkDepth(depth, maxDepth);
  const keys = Object.keys(object).sort(compareCodeUnits);
  const parts = keys.map((key) => `${writeString(key)}:${writeValue(object[key], depth, maxDepth)}`);
  return `{${parts.join(',')}}`;
}

function checkDepth(depth: number, maxDepth: number): void {
  if (depth > maxDepth) throw invalidInput(`canonical JSON: nested deeper than ${maxDepth}`);
}

/** `depth` counts the arrays and objects that hold `value`. */
function writeValue(value: unknown, depth: number, maxDepth: number): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return writeNumber(value);
  if (typeof value === 'string') return writeString(value);
  if (Array.isArray(value)) return writeArray(value, depth + 1, maxDepth);
  if (isPlainObject(value)) return writeObject(value, depth + 1, maxDepth);
  throw invalidInput(`canonical JSON: a value of type ${typeof value}`);
}

/** The canonical text of `value`. Refuses what canonical JSON cannot hold; never rounds or drops. */
export function canonicalJson(value: unknown, maxDepth = 64): string {
  return writeValue(value, 0, maxDepth);
}

export function canonicalJsonBytes(value: unknown, maxDepth = 64): Uint8Array {
  return ENCODER.encode(canonicalJson(value, maxDepth));
}

/** The nesting depth of JSON text, counted without parsing (so a hostile depth never reaches a parser). */
function nestingDepth(text: string, limit: number): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i += 1;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) {
      depth += 1;
      if (depth > deepest) deepest = depth;
      if (deepest > limit) return deepest;
    } else if (c === 0x5d || c === 0x7d) depth -= 1;
  }
  return deepest;
}

function decodeUtf8(bytes: Uint8Array, where: string): string {
  try {
    return DECODER.decode(bytes);
  } catch {
    throw damaged(`${where}: not UTF-8`);
  }
}

function parseText(text: string, where: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // The parser's own message quotes the input, which is row data: it is never passed on.
    throw damaged(`${where}: not JSON`);
  }
}

function rewrite(value: unknown, where: string, maxDepth: number): string {
  try {
    return canonicalJson(value, maxDepth);
  } catch (error) {
    if (error instanceof Error) throw damaged(`${where}: ${error.message}`);
    throw error;
  }
}

/** Parses bytes that must be canonical JSON, at most `maxDepth` deep. */
export function parseCanonicalJson(bytes: Uint8Array, where: string, maxDepth: number): JsonValue {
  const text = decodeUtf8(bytes, where);
  if (nestingDepth(text, maxDepth) > maxDepth) throw damaged(`${where}: nested deeper than ${maxDepth}`);
  const value = parseText(text, where);
  if (rewrite(value, where, maxDepth) !== text) throw damaged(`${where}: not canonical JSON`);
  return value as JsonValue;
}
