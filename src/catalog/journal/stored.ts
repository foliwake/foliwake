// The one classifier of every record the journal reads (docs/contracts/media-catalog.md §2.1, §4.3). A get is
// `missing`, `valid` (the record, the digest of its bytes and the token it was read with), `damaged` (it does not
// parse, nests too deep, is not canonical, breaks its record's grammar, says another key or scope, or the store found
// its own bytes damaged), `unknown` (the store did not answer) or `unsupported` (the store broke a capability).
// Whether `missing` or `damaged` is evidence depends on what the key is to the caller.
import { type Digest, canonicalBytes, digestBytes } from '../../shared/canonical.js';
import type { StoreToken } from '../../store/types.js';
import { checkEntryShape } from '../rules/entry-shape.js';
import { CatalogIntegrityError, MAX_RECORD_DEPTH, digestOf, isObject, nestsWithin, shown } from '../rules/values.js';
import type { GetOutcome } from './io.js';
import type { CatalogEntry, CatalogScope } from './types.js';

export type Classified<T> =
  | { kind: 'missing' }
  | { kind: 'valid'; value: T; digest: Digest; token: StoreToken; bytes: Buffer }
  | { kind: 'damaged'; reason: string; answered?: { bytes: Buffer; token: StoreToken } }
  | { kind: 'unknown'; reason: string }
  | { kind: 'unsupported'; reason: string };

/** What a record's own check says: the typed value, or why the record is damaged. */
export type Checked<T> = { ok: T } | { problem: string };

/** The record of canonical JSON bytes, or why the bytes are not one. */
function parseCanonical(body: Buffer): Checked<unknown> {
  let record: unknown;
  try {
    record = JSON.parse(body.toString('utf8'));
  } catch {
    return { problem: 'does not parse as JSON' };
  }
  if (!nestsWithin(record, MAX_RECORD_DEPTH)) return { problem: `nests deeper than ${MAX_RECORD_DEPTH} levels` };
  try {
    if (!canonicalBytes(record).equals(body)) return { problem: 'is not stored as canonical JSON' };
  } catch (error) {
    return { problem: `is not canonical JSON: ${error instanceof Error ? error.message : shown(error)}` };
  }
  return { ok: record };
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : shown(error));

/** Classifies the outcome of a get of `key`, checking a record with `check`. */
export function classify<T>(outcome: GetOutcome, key: string, check: (record: unknown) => Checked<T>): Classified<T> {
  switch (outcome.status) {
    case 'missing':
      return { kind: 'missing' };
    case 'ambiguous':
    case 'unavailable':
      return { kind: 'unknown', reason: `${key}: ${reasonOf(outcome.error)}` };
    case 'unsupported':
      return { kind: 'unsupported', reason: `${key}: ${reasonOf(outcome.error)}` };
    case 'integrity':
      return { kind: 'damaged', reason: `${key}: the store holds damaged bytes (${reasonOf(outcome.error)})` };
  }
  const answered = { bytes: outcome.body, token: outcome.token };
  const parsed = parseCanonical(outcome.body);
  if ('problem' in parsed) return { kind: 'damaged', reason: `${key} ${parsed.problem}`, answered };
  const checked = check(parsed.ok);
  if ('problem' in checked) return { kind: 'damaged', reason: `${key}: ${checked.problem}`, answered };
  const { body: bytes, token } = outcome;
  return { kind: 'valid', value: checked.ok, digest: digestBytes(bytes), token, bytes };
}

/**
 * An entry read at the key of `epoch` and `seq`: a well-formed entry of `scope` (rules/entry-shape.ts) that says that
 * epoch and that sequence (contract §2.3).
 */
export function entryCheck(scope: CatalogScope, epoch: string, seq: number) {
  const scopeDigest = digestOf(scope, 'the scope');
  return (record: unknown): Checked<CatalogEntry> => {
    if (!isObject(record) || record.epoch !== epoch || record.seq !== seq) {
      const said = isObject(record) ? `${shown(record.seq)} of ${shown(record.epoch)}` : 'no entry';
      return { problem: `holds ${said}: stored under another key` };
    }
    try {
      checkEntryShape(record);
    } catch (error) {
      if (error instanceof CatalogIntegrityError) return { problem: error.message };
      throw error;
    }
    if (digestOf(record.scope, 'the scope') !== scopeDigest) return { problem: 'another scope' };
    return { ok: record };
  };
}

/** The canonical bytes of a record, as the journal stores it. */
export const recordBytes = (record: unknown): Buffer => canonicalBytes(record);
