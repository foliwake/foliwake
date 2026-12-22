// A page's entity binding (docs/contracts/structured-content.md §6.3, §6.4): the versions it was rendered from and
// the digest of its uses record, and the rule that keeps an old binding when the page is prepared again.
import { canonicalJsonBytes, type JsonValue } from '@foliwake/indexed-file';

import { sameNames } from './names.js';
import { bytesDigest, type Digest } from './records.js';
import { reuseRefusal } from './reuse.js';
import { type EntityUse, usesRecordBytes } from './uses.js';

/** Bytes of one binding on a content entry: a cap of its own. */
export const BINDING_BYTES = 8_192;

/** `metadata.entities` of a content entry. */
export interface EntityBinding {
  /** Collection → `cv_<hex>`: every collection a use names, and no other. */
  versions: Record<string, string>;
  /** The digest of the uses record's canonical bytes. */
  uses: Digest;
}

const VERSION_ID = /^cv_[0-9a-f]{64}$/;

function collectionsOf(uses: readonly EntityUse[]): string[] {
  return [...new Set(uses.map((use) => use.as.slice(0, use.as.indexOf(':'))))].sort();
}

function checkVersions(uses: readonly EntityUse[], versions: Readonly<Record<string, string>>): void {
  const listed = Object.keys(versions);
  if (!sameNames(collectionsOf(uses), listed)) {
    throw new Error('the versions must be those of the collections the uses name');
  }
  if (!listed.every((name) => VERSION_ID.test(versions[name]!))) throw new Error('a version is cv_<64 hex>');
}

/** The binding of a page and the bytes of its uses record (stored as a private blob named by the digest). */
export function entityBinding(
  uses: readonly EntityUse[],
  versions: Readonly<Record<string, string>>,
): { binding: EntityBinding; record: Uint8Array } {
  if (uses.length === 0) throw new Error('a page without references has no binding');
  checkVersions(uses, versions);
  const record = usesRecordBytes(uses);
  const binding: EntityBinding = { versions: { ...versions }, uses: bytesDigest(record) };
  if (canonicalJsonBytes(binding as unknown as JsonValue).length > BINDING_BYTES) {
    throw new Error(`a binding over ${BINDING_BYTES} bytes`);
  }
  return { binding, record };
}

/**
 * The rules blob of a bound version fits the compiling code's when the version can answer under them: equal rules,
 * or rules that read a subset of what it holds (§6.8, reuse.ts).
 */
export function rulesFit(bound: JsonValue, compiling: JsonValue): boolean {
  return reuseRefusal(bound, compiling) === null;
}

export interface KeepQuestion {
  /** The binding the page has. */
  previous: EntityBinding;
  /** The uses record of that binding, as stored. */
  previousUses: Uint8Array;
  /** The uses record the page has now, computed from what it renders. */
  currentUses: Uint8Array;
  /** For every bound collection: the rules blob of the bound version and that of the compiling code. */
  rules: Readonly<Record<string, { bound: JsonValue; compiling: JsonValue }>>;
}

/** The rules must be asked about every bound collection and no other: a missing one would pass unseen. */
function checkCoverage(question: KeepQuestion): void {
  if (!sameNames(Object.keys(question.previous.versions), Object.keys(question.rules))) {
    throw new Error('keep rule: the rules of every bound collection');
  }
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/**
 * The keep-binding rule: a page prepared again keeps its previous binding, byte for byte, only when its uses record
 * is byte-identical, child rows included, and the rules of every bound version fit the compiling code.
 */
export function keepsBinding(question: KeepQuestion): boolean {
  checkCoverage(question);
  if (bytesDigest(question.previousUses) !== question.previous.uses) throw new Error('keep rule: not that record');
  if (!equalBytes(question.previousUses, question.currentUses)) return false;
  return Object.values(question.rules).every(({ bound, compiling }) => rulesFit(bound, compiling));
}
