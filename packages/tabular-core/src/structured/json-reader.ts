// Strict reading of a model or collection file (docs/contracts/structured-content.md §2, §3). Unknown members, wrong
// types and missing parts are refused with their JSON path (`$.fields[2].pattern`). A message names the rule and
// the path, never a value of a row.
import { canonicalJson } from '@foliwake/indexed-file';

import { TabularError } from '../errors.js';
import { JsonNumber, JsonTextProblem, parseJsonKeepingNumbers, scanJsonText } from '../json-text.js';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** Bytes of one model or collection file. */
export const CONFIG_FILE_BYTES = 65_536;

/** A shape refusal of a model or collection file. */
export function invalid(path: string, message: string): TabularError {
  return new TabularError('COLLECTION_CONFIG_INVALID', `${path}: ${message}`, path);
}

/** A refusal of §5.3 of the contract: a non-public field where only public ones may be read. */
export function notPublic(path: string, message: string): TabularError {
  return new TabularError('COLLECTION_NOT_PUBLIC', `${path}: ${message}`, path);
}

/** Runs `read` and names `file` in front of any path refusal it throws. */
export function inFile<T>(file: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof TabularError) || error.path === null) throw error;
    throw new TabularError(error.code, `${file} ${error.message}`, error.path);
  }
}

export function member(path: string, name: string): string {
  return `${path}.${name}`;
}

export function item(path: string, index: number): string {
  return `${path}[${index}]`;
}

export function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function has(object: JsonObject, name: string): boolean {
  return Object.hasOwn(object, name);
}

/** An object whose members are all among `required` and `optional`, with every required one present. */
export function objectAt(value: Json | undefined, path: string, required: string[], optional: string[]): JsonObject {
  if (!isObject(value)) throw invalid(path, 'must be an object');
  for (const name of Object.keys(value)) {
    if (!required.includes(name) && !optional.includes(name))
      throw invalid(member(path, name), 'is not a known member');
  }
  for (const name of required) if (!has(value, name)) throw invalid(member(path, name), 'is missing');
  return value;
}

export function listAt(value: Json | undefined, path: string, min: number, max: number): Json[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw invalid(path, `must be a list of ${min} to ${max}`);
  }
  return value;
}

export function matchAt(value: Json | undefined, path: string, pattern: RegExp, rule: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid(path, `must be ${rule}`);
  return value;
}

export function boolAt(value: Json | undefined, path: string): boolean {
  if (typeof value !== 'boolean') throw invalid(path, 'must be true or false');
  return value;
}

/** An optional boolean member; absent is false. */
export function flagAt(object: JsonObject, name: string, path: string): boolean {
  return has(object, name) ? boolAt(object[name], member(path, name)) : false;
}

export function intAt(value: Json | undefined, path: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalid(path, `must be a whole number from ${min} to ${max}`);
  }
  return value;
}

/** Text that canonical JSON can hold: NFC, well-formed, every code point assigned (indexed-file.md §6.1). */
export function canonicalText(value: string, path: string): string {
  try {
    canonicalJson(value);
  } catch {
    throw invalid(path, 'must be text in NFC of assigned Unicode characters');
  }
  return value;
}

/** Text of 1 to `max` code points without control characters (U+0000–U+001F, U+007F–U+009F), in canonical form. */
export function textAt(value: Json | undefined, path: string, max: number): string {
  const length = typeof value === 'string' ? [...value].length : 0;
  if (typeof value !== 'string' || length === 0 || length > max || /[\u0000-\u001f\u007f-\u009f]/.test(value)) {
    throw invalid(path, `must be text of 1 to ${max} characters without control characters`);
  }
  return canonicalText(value, path);
}

export function uniqueAt(names: string[], path: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) throw invalid(path, `"${name}" appears twice`);
    seen.add(name);
  }
}

/**
 * Numbers as written: an integer stays one; anything else (a fraction, an exponent) becomes NaN, which every
 * numeric member refuses, so no count is ever rounded into a valid one.
 */
function wholeNumbers(value: unknown): Json {
  // "-0" is refused too: canonical JSON has no negative zero.
  if (value instanceof JsonNumber) return /^(0|-?[1-9][0-9]{0,15})$/.test(value.source) ? Number(value.source) : NaN;
  if (Array.isArray(value)) return value.map(wholeNumbers);
  if (value === null || typeof value !== 'object') return value as Json;
  // Prototype-free: a "__proto__" member is an ordinary (unknown) member, never an inherited one.
  const out = Object.create(null) as Record<string, Json>;
  for (const [name, inner] of Object.entries(value)) out[name] = wholeNumbers(inner);
  return out;
}

/** The file as JSON: at most 64 KiB, and a member name twice in one object is refused, not replaced. */
export function parseConfigJson(text: string): Json {
  if (Buffer.byteLength(text, 'utf8') > CONFIG_FILE_BYTES) throw invalid('$', 'is over 64 KiB');
  try {
    scanJsonText(text, { maxDepth: 16 });
    return wholeNumbers(parseJsonKeepingNumbers(text));
  } catch (error) {
    if (error instanceof JsonTextProblem) throw invalid('$', error.message);
    throw invalid('$', 'is not JSON');
  }
}
