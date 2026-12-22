// Collection versions and their blobs (docs/contracts/structured-content.md §4): the rules blob, the rows blob, the
// index of a keyed collection, the listing digest, the version record and its ID, and the derivation record kept
// beside a version. Every digest is SHA-256 over canonical JSON (indexed-file.md §6.1). A version depends on its
// rows and its rules only, never on where the rows were read.
import { createHash } from 'node:crypto';

import { canonicalJsonBytes, type JsonValue } from '@foliwake/indexed-file';

import { TabularError } from '../errors.js';
import type { Collection } from './collection.js';
import type { Model } from './model.js';
import { KEY } from './names.js';
import { type EntityRow, valueOf } from './project.js';

/** The normalizer whose rules turn cells into values; a change of those rules is a new version of this name. */
export const NORMALIZER = 'tabular-normalize/1';

export type Digest = `sha256:${string}`;

export interface CollectionVersion {
  /** `cv_<hex>`: the SHA-256 of the canonical record. */
  id: string;
  record: JsonValue;
  blobs: { rules: JsonValue; rows: JsonValue; index: JsonValue | null };
}

const json = (value: unknown) => value as JsonValue;

/** `sha256:<hex>` of bytes. */
export function bytesDigest(bytes: Uint8Array): Digest {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** `sha256:<hex>` of the canonical JSON of a value. */
export function digestOf(value: unknown): Digest {
  return bytesDigest(canonicalJsonBytes(value));
}

/** The model as rules: every member explicit, defaults written out, its own file name left out. */
function modelRules(model: Model): JsonValue {
  return json({
    label: model.label,
    key: model.key,
    fields: model.fields,
    display: model.display,
    acknowledgePersonal: model.acknowledgePersonal,
  });
}

/** What shapes values and exposure: the model, the row rule, the scope and the normalizer. Not the mapping. */
export function rulesBlob(model: Model, collection: Collection): JsonValue {
  return json({
    schema: 'collection-rules/1',
    model: modelRules(model),
    rows: collection.rows,
    scope: collection.scope,
    normalizer: NORMALIZER,
  });
}

/** Where cells are read: the source item and, for every model field, its column. Not in a version ID. */
export function mappingBlob(model: Model, collection: Collection): JsonValue {
  const columnOf = (name: string) => (Object.hasOwn(collection.fields, name) ? collection.fields[name]! : name);
  const fields = Object.fromEntries(model.fields.map((f) => [f.name, columnOf(f.name)]));
  return json({ schema: 'collection-mapping/1', from: collection.from, fields });
}

function refuse(message: string): TabularError {
  return new TabularError('COLLECTION_KEY_DUPLICATE', message);
}

/** The scope of a row: its scope field's text, or "" when the collection has no scope. */
export function scopeOf(collection: Collection, row: EntityRow, ordinal: number): string {
  if (collection.scope === null) return '';
  const value = valueOf(row, collection.scope.field);
  if (typeof value !== 'string' || value === '') throw new TabularError('ROW_INVALID', `row ${ordinal}: no scope`);
  return value;
}

function keyOf(model: Model, row: EntityRow, ordinal: number): string {
  const key = valueOf(row, model.key!);
  if (typeof key !== 'string' || !KEY.test(key)) {
    throw new TabularError('ROW_INVALID', `row ${ordinal}: the key is not 1 to 64 of A-Z, a-z, 0-9, ".", "_", "-"`);
  }
  return key;
}

/** Sorted `[scope, key, entity digest]`; two keys of one scope that differ only in case collide. */
function indexOf(model: Model, collection: Collection, rows: readonly EntityRow[]): JsonValue {
  const seen = new Map<string, number>();
  const entries = rows.map((row, i): [string, string, Digest] => {
    const scope = scopeOf(collection, row, i + 1);
    const key = keyOf(model, row, i + 1);
    const folded = JSON.stringify([scope, key.toLowerCase()]);
    if (seen.has(folded)) throw refuse(`rows ${seen.get(folded)} and ${i + 1} have one key in one scope`);
    seen.set(folded, i + 1);
    return [scope, key, digestOf(row)];
  });
  const byScopeAndKey = (a: [string, string, Digest], b: [string, string, Digest]) =>
    a[0] === b[0] ? compareText(a[1], b[1]) : compareText(a[0], b[0]);
  return json(entries.sort(byScopeAndKey));
}

/** Order of UTF-16 code units, the order of canonical JSON's member names. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The version of `rows` (normalized entities, in source order) under the rules of `model` and `collection`.
 * Pure: equal rows under equal rules give one ID, whatever source they came from.
 */
export function collectionVersion(model: Model, collection: Collection, rows: readonly EntityRow[]): CollectionVersion {
  const rules = rulesBlob(model, collection);
  const index = model.key === null ? null : indexOf(model, collection, rows);
  const record: Record<string, JsonValue> = {
    schema: 'collection-version/1',
    collection: collection.name,
    rules: digestOf(rules),
    keyed: index !== null,
    count: rows.length,
    rows: digestOf(rows),
    listing: digestOf(rows.map((row) => digestOf(row))),
  };
  if (index !== null) record.index = digestOf(index);
  const id = `cv_${digestOf(record).slice('sha256:'.length)}`;
  return { id, record, blobs: { rules, rows: json(rows), index } };
}

/** The record one derivation writes beside a version: what it was read from, under which mapping and rules. */
export function derivationRecord(version: CollectionVersion, table: Digest, mapping: Digest): JsonValue {
  const rules = (version.record as Record<string, JsonValue>).rules!;
  return json({ schema: 'collection-derivation/1', version: version.id, table, mapping, rules });
}
