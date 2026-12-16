// Typed columns (design §2.2): a source value becomes the normalized value of its column, or a row error. A value
// that does not parse is never made empty, and a number is never rounded: JSON numbers arrive as written
// (JsonNumber). Messages name the column and the rule, never the value.
import { canonicalJson, isDate, isDatetime, isDecimal, type JsonValue } from '@foliwake/indexed-file';

import type { DatasetColumn } from './dataset.js';
import { exactNumber, JsonNumber, JsonTextProblem, parseJsonKeepingNumbers, scanJsonText } from './json-text.js';
import { LIMITS } from './limits.js';

/** A value as the input gave it: CSV text (absent or empty is missing), or a JSON value (absent is missing). */
export type SourceValue = { kind: 'csv'; text: string | undefined } | { kind: 'json'; value: unknown };

/** A rule a value broke; the projector adds the row ordinal and the column name. */
export class ValueProblem extends Error {}

/** A column that needs a value has none in this row. */
export class MissingValue extends ValueProblem {
  constructor() {
    super('a required value is missing');
  }
}

const INTEGER = /^-?(0|[1-9][0-9]*)$/;

function problem(rule: string): ValueProblem {
  return new ValueProblem(rule);
}

function isMissing(source: SourceValue): boolean {
  if (source.kind === 'csv') return source.text === undefined || source.text === '';
  return source.value === undefined || source.value === null;
}

function text(source: SourceValue, rule: string): string {
  const value = source.kind === 'csv' ? source.text : source.value;
  if (typeof value !== 'string') throw problem(rule);
  return value;
}

/** The written form of a number source: CSV text, or the JSON number's text. */
function numberText(source: SourceValue, rule: string): string {
  if (source.kind === 'json' && source.value instanceof JsonNumber) return source.value.source;
  return text(source, rule);
}

function toInt(source: SourceValue): number {
  if (source.kind === 'json' && !(source.value instanceof JsonNumber)) throw problem('not an integer');
  const raw = numberText(source, 'not an integer');
  const value = Number(raw);
  if (!INTEGER.test(raw) || !Number.isSafeInteger(value)) throw problem('not a safe integer as written');
  return value === 0 ? 0 : value;
}

/** A decimal is text (design §2.2), in CSV and in JSON alike: a JSON number is refused, its digits are not text. */
function toDecimal(source: SourceValue): string {
  const raw = text(source, 'not decimal text');
  if (!isDecimal(raw)) throw problem('not a decimal (digits, an optional sign and fraction, as written)');
  return raw;
}

function toBool(source: SourceValue): boolean {
  if (source.kind === 'json') {
    if (typeof source.value !== 'boolean') throw problem('not a boolean');
    return source.value;
  }
  const raw = source.text;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw problem('not a boolean (true, false, 1, 0)');
}

function toChecked(source: SourceValue, check: (t: string) => boolean, rule: string): string {
  const raw = text(source, rule);
  if (!check(raw)) throw problem(rule);
  return raw;
}

/** Text in NFC that a file can hold: well-formed, every code point assigned in Unicode 15.1 (spec §6.1). */
function toText(source: SourceValue): string {
  const value = text(source, 'not text').normalize('NFC');
  try {
    canonicalJson(value);
  } catch {
    throw problem('text a file cannot hold (a lone surrogate or a code point not assigned in Unicode 15.1)');
  }
  return value;
}

/** JSON text of a CSV cell: depth, duplicate members and syntax checked; numbers kept as written. */
function parseCell(raw: string): unknown {
  if (jsonDepth(raw) > LIMITS.jsonDepth) throw problem(`json nested deeper than ${LIMITS.jsonDepth}`);
  try {
    scanJsonText(raw, { maxDepth: LIMITS.jsonDepth });
    return parseJsonKeepingNumbers(raw);
  } catch (error) {
    if (error instanceof JsonTextProblem) throw problem(error.message);
    throw problem('not JSON');
  }
}

/** Nesting depth of JSON text, counted without parsing. */
export function jsonDepth(raw: string): number {
  let depth = 0;
  let deepest = 0;
  let inString = false;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i += 1;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) deepest = Math.max(deepest, ++depth);
    else if ((c === 0x5d || c === 0x7d) && --depth < 0) return Number.POSITIVE_INFINITY;
  }
  return deepest;
}

/** A JSON object of the input (not a list, not a number kept as written). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof JsonNumber);
}

function isScalar(value: unknown): boolean {
  return value === null || value instanceof JsonNumber || ['string', 'boolean'].includes(typeof value);
}

/** The JSON value as plain data: numbers exact as written or refused, objects without prototypes. */
function plain(value: unknown): JsonValue {
  if (value instanceof JsonNumber) {
    const exact = exactNumber(value.source);
    if (exact === null) throw problem('a number a double does not hold exactly as written (or -0)');
    return exact;
  }
  if (Array.isArray(value)) return value.map(plain);
  if (!isObject(value)) return value as JsonValue;
  const out = Object.create(null) as Record<string, JsonValue>;
  for (const key of Object.keys(value)) out[key] = plain(value[key]);
  return out;
}

export function decodeSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function lookup(value: unknown, segments: string[]): { found: boolean; value: unknown } {
  let node = value;
  for (const segment of segments) {
    if (!isObject(node) || !Object.hasOwn(node, segment)) return { found: false, value: undefined };
    node = node[segment];
  }
  return { found: true, value: node };
}

/** Sets a path in a projection built from prototype-free objects, so no member name reaches a prototype. */
function setPath(target: Record<string, unknown>, segments: string[], value: unknown): void {
  let node = target;
  for (const segment of segments.slice(0, -1)) {
    if (!Object.hasOwn(node, segment)) node[segment] = Object.create(null) as Record<string, unknown>;
    node = node[segment] as Record<string, unknown>;
  }
  node[segments[segments.length - 1]!] = value;
}

/**
 * P3: only the listed JSON pointers are kept, and each must lead to a scalar: an object or a list there would
 * publish members nobody listed (also ones upstream adds later). The rest of the value is never read further.
 */
function project(value: unknown, paths: string[]): unknown {
  const out = Object.create(null) as Record<string, unknown>;
  for (const pointer of paths) {
    const segments = pointer.split('/').slice(1).map(decodeSegment);
    const hit = lookup(value, segments);
    if (!hit.found) continue;
    if (!isScalar(hit.value)) throw problem('a listed JSON path holds an object or a list (list its members)');
    setPath(out, segments, hit.value);
  }
  return out;
}

function toJson(source: SourceValue, column: DatasetColumn): JsonValue {
  const value = source.kind === 'csv' ? parseCell(source.text!) : source.value;
  // A JSON null is a missing value, in a CSV cell as in JSONL: null for an optional column, refused for a required.
  if (value === null) {
    if (column.required) throw new MissingValue();
    return null;
  }
  const kept = plain(column.paths === null ? value : project(value, column.paths));
  try {
    // Canonical form refuses what a file cannot hold: text that is not NFC or not assigned, depth.
    canonicalJson(kept, LIMITS.jsonDepth);
  } catch {
    throw problem('a json value a file cannot hold (text that is not NFC, or too deep)');
  }
  return kept;
}

function convert(source: SourceValue, column: DatasetColumn): JsonValue {
  switch (column.type) {
    case 'string':
    case 'markdown':
      return toText(source);
    case 'int':
      return toInt(source);
    case 'decimal':
      return toDecimal(source);
    case 'bool':
      return toBool(source);
    case 'date':
      return toChecked(source, isDate, 'not a date (YYYY-MM-DD)');
    case 'datetime':
      return toChecked(source, isDatetime, 'not a date-time with an offset');
    case 'json':
      return toJson(source, column);
  }
}

/** The normalized value of `column` from `source`. A missing value is null; a required one is a problem. */
export function normalizeValue(column: DatasetColumn, source: SourceValue): JsonValue {
  if (isMissing(source)) {
    if (column.required) throw new MissingValue();
    return null;
  }
  return convert(source, column);
}
