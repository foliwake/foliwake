// Typed columns (design §2.2): a source value becomes the normalized value of its column, or a row error. A value
// that does not parse is never made empty. Messages name the column and the rule, never the value.
import { canonicalJson, isDate, isDatetime, isDecimal, type JsonValue } from '@foliwake/indexed-file';

import type { DatasetColumn } from './dataset.js';
import { decodeSegment } from './policy.js';
import { LIMITS } from './limits.js';

/** A value as the input gave it: CSV text (absent or empty is missing), or a JSON value (absent is missing). */
export type SourceValue = { kind: 'csv'; text: string | undefined } | { kind: 'json'; value: unknown };

/** A rule a value broke; the projector adds the row ordinal and the column name. */
export class ValueProblem extends Error {}

const INTEGER = /^-?(0|[1-9][0-9]*)$/;
const UTF8 = new TextEncoder();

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

function toInt(source: SourceValue): number {
  if (source.kind === 'json') {
    if (typeof source.value !== 'number' || !Number.isSafeInteger(source.value)) throw problem('not a safe integer');
    return Object.is(source.value, -0) ? 0 : source.value;
  }
  const raw = text(source, 'not an integer');
  const value = Number(raw);
  if (!INTEGER.test(raw) || !Number.isSafeInteger(value)) throw problem('not a safe integer');
  return value === 0 ? 0 : value;
}

function toDecimal(source: SourceValue): string {
  const value = source.kind === 'json' && typeof source.value === 'number' ? String(source.value) : null;
  const raw = value ?? text(source, 'not a decimal');
  if (!isDecimal(raw)) throw problem('not a decimal (digits, an optional sign and fraction)');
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

function parseJsonText(raw: string): unknown {
  if (jsonDepth(raw) > LIMITS.jsonDepth) throw problem(`json nested deeper than ${LIMITS.jsonDepth}`);
  try {
    return JSON.parse(raw) as unknown;
  } catch {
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
    else if (c === 0x5d || c === 0x7d) depth -= 1;
  }
  return deepest;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function setPath(target: Record<string, unknown>, segments: string[], value: unknown): void {
  let node = target;
  segments.slice(0, -1).forEach((segment) => {
    if (!isObject(node[segment])) node[segment] = {};
    node = node[segment] as Record<string, unknown>;
  });
  node[segments[segments.length - 1]!] = value;
}

function lookup(value: unknown, segments: string[]): { found: boolean; value: unknown } {
  let node = value;
  for (const segment of segments) {
    if (!isObject(node) || !Object.hasOwn(node, segment)) return { found: false, value: undefined };
    node = node[segment];
  }
  return { found: true, value: node };
}

/** P3: only the listed JSON pointers (object members) are kept; the rest of the value is never read further. */
function project(value: unknown, paths: string[]): unknown {
  const out: Record<string, unknown> = {};
  for (const pointer of paths) {
    const segments = pointer.split('/').slice(1).map(decodeSegment);
    const hit = lookup(value, segments);
    if (hit.found) setPath(out, segments, hit.value);
  }
  return out;
}

function toJson(source: SourceValue, column: DatasetColumn): JsonValue {
  const value = source.kind === 'csv' ? parseJsonText(source.text!) : source.value;
  const kept = column.paths === null ? value : project(value, column.paths);
  try {
    // Canonical form refuses what a file cannot hold: -0, unassigned or non-NFC text, non-finite numbers, depth.
    canonicalJson(kept, LIMITS.jsonDepth);
  } catch {
    throw problem('a json value a file cannot hold (-0, text that is not NFC, or too deep)');
  }
  return kept as JsonValue;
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

function checkFieldSize(source: SourceValue): void {
  const value = source.kind === 'csv' ? source.text : source.value;
  const size = typeof value === 'string' ? UTF8.encode(value).length : (JSON.stringify(value)?.length ?? 0);
  if (size > LIMITS.fieldBytes) throw problem(`a field over ${LIMITS.fieldBytes} bytes`);
}

/** The normalized value of `column` from `source`. A missing value is null; a required one is a problem. */
export function normalizeValue(column: DatasetColumn, source: SourceValue): JsonValue {
  if (isMissing(source)) {
    if (column.required) throw problem('a required value is missing');
    return null;
  }
  checkFieldSize(source);
  return convert(source, column);
}
