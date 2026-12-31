import { digestBytes, hexOf, sha256Hex } from '@foliwake/versioned-repository/canonical';
import type { KeyPrefix, RedirectManifest } from '@foliwake/versioned-repository/foliwake-records';
import { PATH_MAX_LENGTH, PATH_PATTERN } from './constants.js';
import { isPattern, parts, PREFIX_LIMIT, redirectSource, ruleDestination, type RedirectRule } from './redirects.js';
import type { RedirectSource } from './redirect-settings.js';

const MiB = 1024 * 1024;
export const INLINE_LIMITS = Object.freeze({ rows: 20_000, bytes: 4 * MiB });
export const REDIRECT_LIMITS = Object.freeze({ rows: 100_000, bytes: 24 * MiB, root: 5 * MiB });
export const PART_LIMITS = Object.freeze({ count: 128, rows: 8192, bytes: 2 * MiB });

export interface RedirectPart extends Pick<RedirectManifest, 'digest' | 'bytes' | 'rows'> {
  slot: number;
  omitted: number;
}

export function redirectSlot(source: string) {
  const hash = sha256Hex(source.replace(/\/$/, ''));
  return parseInt(hash.slice(0, 2), 16) % PART_LIMITS.count;
}
export const REDIRECT_SCHEMA = 'foliwake-redirects/1';
export const PREFIX_SCHEMA = 'foliwake-redirects/2';

export function redirectVersion(format: unknown) {
  if (typeof format !== 'string') return 0;
  const version = /^foliwake-redirects\/([1-9]\d*)$/.exec(format)?.[1];
  return version && Number.isSafeInteger(Number(version)) ? Number(version) : 0;
}

export class RedirectTable extends Map<string, StoredRule> {
  readonly parts = new Map<number, RedirectPart>();
  readonly suppressed = new Set<string>();
}

export interface StoredRule extends RedirectRule {
  at: RedirectSource & { row: number };
}

export function redirectKey(digest: string, prefix: KeyPrefix = '') {
  return prefix + 'redirects/sha256/' + hexOf(digest);
}

function inRange(value: unknown, limit: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= limit;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validRedirectManifest(value: unknown): value is RedirectManifest {
  return (
    record(value) &&
    !('slot' in value) &&
    (value.format === REDIRECT_SCHEMA || value.format === PREFIX_SCHEMA) &&
    typeof value.digest === 'string' &&
    /^sha256:[0-9a-f]{64}$/.test(value.digest) &&
    inRange(value.rows, value.format === REDIRECT_SCHEMA ? INLINE_LIMITS.rows : REDIRECT_LIMITS.rows) &&
    inRange(value.bytes, value.format === REDIRECT_SCHEMA ? INLINE_LIMITS.bytes : REDIRECT_LIMITS.root) &&
    value.bytes > 0
  );
}

function tableSource(value: unknown): value is RedirectSource {
  if (!record(value)) return false;
  const { source, path, tab } = value;
  return (
    typeof source === 'string' &&
    /^[a-z][a-z0-9-]{0,39}$/.test(source) &&
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= 512 &&
    (tab === null || (typeof tab === 'string' && tab.length <= 100))
  );
}

function ruleOf(row: unknown, tables: RedirectSource[]): StoredRule | null {
  if (!Array.isArray(row) || row.length !== 6) return null;
  const [source, destination, status, exact, table, line] = row;
  if (typeof source !== 'string' || source !== redirectSource(source)) return null;
  if (typeof exact !== 'boolean' || !inRange(table, tables.length - 1) || !inRange(line, Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  if (line < 2 || (exact && isPattern(source))) return null;
  if (status === 410) {
    if (destination !== null) return null;
  } else {
    if (status !== 301 && status !== 302 && status !== 308) return null;
    if (typeof destination !== 'string' || ruleDestination(source, destination) !== destination) return null;
    const { path } = parts(destination);
    if (!isPattern(path) && (path.length > PATH_MAX_LENGTH || !PATH_PATTERN.test(path) || source === path)) return null;
  }
  const at = { ...tables[table], row: line };
  return { source, destination, status, at, ...(exact ? { exactOnly: true } : {}) };
}

function validPart(value: unknown): value is RedirectPart {
  return (
    record(value) &&
    inRange(value.slot, PART_LIMITS.count - 1) &&
    typeof value.digest === 'string' &&
    /^sha256:[0-9a-f]{64}$/.test(value.digest) &&
    inRange(value.bytes, PART_LIMITS.bytes) &&
    value.bytes > 0 &&
    inRange(value.rows, PART_LIMITS.rows) &&
    inRange(value.omitted, PART_LIMITS.rows - value.rows) &&
    value.rows + value.omitted > 0
  );
}

function directory(entries: unknown, root: RedirectTable, manifest: RedirectManifest) {
  if (!Array.isArray(entries) || entries.length > PART_LIMITS.count) return false;
  let previous = -1;
  let rows = root.size;
  let omitted = root.suppressed.size;
  let bytes = manifest.bytes;
  for (const part of entries) {
    if (!validPart(part) || part.slot <= previous) return false;
    previous = part.slot;
    rows += part.rows;
    omitted += part.omitted;
    bytes += part.bytes;
    root.parts.set(part.slot, part);
  }
  return rows === manifest.rows && rows + omitted <= REDIRECT_LIMITS.rows && bytes <= REDIRECT_LIMITS.bytes;
}

function belongs(source: string, ref: RedirectManifest | RedirectPart) {
  if ('slot' in ref) return !isPattern(source) && redirectSlot(source) === ref.slot;
  return isPattern(source) === (ref.format === PREFIX_SCHEMA);
}

export function terminal(rules: RedirectTable) {
  for (const { destination } of rules.values()) {
    if (!destination) continue;
    const path = parts(destination).path;
    if (!isPattern(path) && rules.has(path)) return false;
  }
  return true;
}

/** One verified root or exact part. Full readers also check terminal destinations across parts. */
export function* validateRedirectObject(
  bytes: Uint8Array,
  ref: RedirectManifest | RedirectPart,
): Generator<void, RedirectTable | null> {
  if (ref == null || typeof ref !== 'object') return null;
  const part = 'slot' in ref;
  if (part ? !validPart(ref) : !validRedirectManifest(ref)) return null;
  if (bytes.byteLength !== ref.bytes || digestBytes(bytes) !== ref.digest) return null;
  let object: unknown;
  try {
    object = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!record(object) || object.schema !== (part ? PREFIX_SCHEMA : ref.format)) return null;
  const { tables, rows, suppressed } = object;
  if (!Array.isArray(tables) || tables.length > 32 || !tables.every(tableSource)) return null;
  const root = !part && ref.format === PREFIX_SCHEMA;
  if (!Array.isArray(rows) || (root ? rows.length > PREFIX_LIMIT : rows.length !== ref.rows)) return null;
  if (root !== 'parts' in object) return null;
  if (part || root) {
    if (!Array.isArray(suppressed)) return null;
    if (part ? suppressed.length !== ref.omitted : suppressed.length + rows.length > PREFIX_LIMIT) return null;
  } else if ('suppressed' in object) return null;

  const rules = new RedirectTable();
  let previous = '';
  for (const row of rows) {
    const rule = ruleOf(row, tables);
    if (!rule || rule.source <= previous || !belongs(rule.source, ref)) return null;
    rules.set(rule.source, rule);
    previous = rule.source;
    if (rules.size % 128 === 0) yield;
  }
  previous = '';
  if (Array.isArray(suppressed)) {
    for (const key of suppressed) {
      if (typeof key !== 'string' || key <= previous || rules.has(key) || redirectSource(key) !== key) return null;
      if (!belongs(key, ref)) return null;
      rules.suppressed.add(key);
      previous = key;
      if (rules.suppressed.size % 128 === 0) yield;
    }
  }
  if (root && !directory(object.parts, rules, ref)) return null;
  return terminal(rules) ? rules : null;
}

// Delivery uses the same validation in one turn. A server inspecting large tables can pause between groups.
export function parseRedirectObject(bytes: Uint8Array, ref: RedirectManifest | RedirectPart) {
  const validation = validateRedirectObject(bytes, ref);
  let step = validation.next();
  while (!step.done) step = validation.next();
  return step.value;
}
