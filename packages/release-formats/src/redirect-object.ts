import { digestBytes, hexOf } from '@foliwake/versioned-repository/canonical';
import type { KeyPrefix, RedirectManifest } from '@foliwake/versioned-repository/foliwake-records';
import { PATH_MAX_LENGTH, PATH_PATTERN } from './constants.js';
import { isPattern, parts, PREFIX_LIMIT, redirectSource, ruleDestination, type RedirectRule } from './redirects.js';
import type { RedirectSource } from './redirect-settings.js';

export const REDIRECT_LIMITS = Object.freeze({ rows: 20_000, bytes: 4 * 1024 * 1024 });
export const REDIRECT_SCHEMA = 'foliwake-redirects/1';
export const PREFIX_SCHEMA = 'foliwake-redirects/2';

export function redirectVersion(format: unknown) {
  if (typeof format !== 'string') return 0;
  const version = /^foliwake-redirects\/([1-9]\d*)$/.exec(format)?.[1];
  return version && Number.isSafeInteger(Number(version)) ? Number(version) : 0;
}

export class RedirectTable extends Map<string, StoredRule> {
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
    (value.format === REDIRECT_SCHEMA || value.format === PREFIX_SCHEMA) &&
    typeof value.digest === 'string' &&
    /^sha256:[0-9a-f]{64}$/.test(value.digest) &&
    inRange(value.rows, REDIRECT_LIMITS.rows) &&
    inRange(value.bytes, REDIRECT_LIMITS.bytes) &&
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

/** A damaged object cannot be treated as a shorter table. No lookup occurs until all rows have been checked. */
export function* validateRedirectObject(
  bytes: Uint8Array,
  manifest: RedirectManifest,
): Generator<void, RedirectTable | null> {
  if (!validRedirectManifest(manifest) || bytes.byteLength !== manifest.bytes) return null;
  if (digestBytes(bytes) !== manifest.digest) return null;
  let object: unknown;
  try {
    object = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (!record(object) || object.schema !== manifest.format) return null;
  const { tables, rows } = object;
  if (!Array.isArray(tables) || tables.length > 32 || !tables.every(tableSource)) return null;
  if (!Array.isArray(rows) || rows.length !== manifest.rows) return null;
  if (rows.length >= 128) yield;
  const rules = new RedirectTable();
  let patterns = 0;
  let previous = '';
  for (const row of rows) {
    const rule = ruleOf(row, tables);
    if (!rule || rule.source <= previous) return null;
    if (isPattern(rule.source)) patterns++;
    rules.set(rule.source, rule);
    previous = rule.source;
    if (rules.size % 128 === 0) yield;
  }
  if (manifest.format === REDIRECT_SCHEMA) {
    if (patterns || 'suppressed' in object) return null;
  } else {
    const { suppressed } = object;
    if (!patterns || !Array.isArray(suppressed) || suppressed.length + rules.size > REDIRECT_LIMITS.rows) return null;
    previous = '';
    for (const key of suppressed) {
      if (typeof key !== 'string' || key <= previous || rules.has(key) || redirectSource(key) !== key) return null;
      if (isPattern(key)) patterns++;
      rules.suppressed.add(key);
      previous = key;
      if (rules.suppressed.size % 128 === 0) yield;
    }
    if (patterns > PREFIX_LIMIT) return null;
  }
  // An active source cannot be another active row's final page.
  let checked = 0;
  for (const { destination } of rules.values()) {
    if (++checked % 128 === 0) yield;
    if (!destination) continue;
    const path = parts(destination).path;
    if (!isPattern(path) && rules.has(path)) return null;
  }
  return rules;
}

// Delivery uses the same validation in one turn. A server inspecting large tables can pause between groups.
export function parseRedirectObject(bytes: Uint8Array, manifest: RedirectManifest) {
  const validation = validateRedirectObject(bytes, manifest);
  let step = validation.next();
  while (!step.done) step = validation.next();
  return step.value;
}
