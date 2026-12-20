// A page's entity binding (docs/contracts/structured-content.md §6.3, §6.4): the versions it was rendered from and
// the digest of its uses record, and the rule that keeps an old binding when the page is prepared again.
import { canonicalJsonBytes, type JsonValue } from '@foliwake/indexed-file';

import { bytesDigest, type Digest } from './records.js';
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
  const listed = Object.keys(versions).sort();
  if (collectionsOf(uses).join('\n') !== listed.join('\n')) {
    throw new Error('the versions must be those of the collections the uses name');
  }
  if (!listed.every((name) => VERSION_ID.test(versions[name]!))) throw new Error('a version is cv_<64 hex>');
}

/** The binding of a page and the bytes of its uses record (stored as a private blob named by the digest). */
export function entityBinding(
  uses: readonly EntityUse[],
  versions: Readonly<Record<string, string>>,
): { binding: EntityBinding; record: Uint8Array } {
  checkVersions(uses, versions);
  const record = usesRecordBytes(uses);
  const binding: EntityBinding = { versions: { ...versions }, uses: bytesDigest(record) };
  if (canonicalJsonBytes(binding as unknown as JsonValue).length > BINDING_BYTES) {
    throw new Error(`a binding over ${BINDING_BYTES} bytes`);
  }
  return { binding, record };
}

/** Until model changes are supported, the rules of a bound version fit the compiling code only when equal. */
export function rulesFit(bound: Digest, compiling: Digest): boolean {
  return bound === compiling;
}

export interface KeepQuestion {
  /** The uses record of the binding the page has, as stored. */
  previousUses: Uint8Array;
  /** The uses record the page has now, computed from what it renders. */
  currentUses: Uint8Array;
  /** Per bound collection: the rules digest of the bound version and that of the compiling code. */
  rules: readonly { bound: Digest; compiling: Digest }[];
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/**
 * The keep-binding rule: a page prepared again keeps its previous binding, byte for byte, only when its uses record
 * is byte-identical, child rows included, and the rules of every bound version fit the compiling code.
 */
export function keepsBinding(question: KeepQuestion): boolean {
  if (!equalBytes(question.previousUses, question.currentUses)) return false;
  return question.rules.every(({ bound, compiling }) => rulesFit(bound, compiling));
}
