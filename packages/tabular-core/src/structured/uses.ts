// What a page took from collections (docs/contracts/structured-content.md §6.2): the entity uses record and `took`.
// A `ref` is a use of its own: a child row after its parent, so retargeting a reference to an entity with an equal
// label still changes the record. The binding and the keep rule are in binding.ts.
import { canonicalJsonBytes, type JsonValue } from '@foliwake/indexed-file';

import { displayFields } from './display.js';
import type { ModelField } from './model-field.js';
import type { Model } from './model.js';
import { type Digest, digestOf } from './records.js';
import { type EntityRow, project, type ProjectOptions } from './project.js';
import { usesRecordProblem } from './uses-check.js';

/** Bytes of one uses record. */
export const USES_RECORD_BYTES = 524_288;

export interface EntityUse {
  /** The occurrence: where the reference is and its ordinal there (`body:ref:3`, `block:2:menu`). */
  occ: string;
  /** `<collection>:<key>`, or `<collection>:*` for the whole collection. */
  as: string;
  /** The scope the use resolved in; "" when the collection has none. */
  scope: string;
  /** The fields the use rendered, in the order they were asked for. */
  fields: string[];
  /** The digest of exactly what the use rendered. */
  took: Digest;
  /** Child rows only: the `ref` field of the parent the target was reached through. */
  via?: string;
}

/** The SHA-256 of each `file` value a use rendered, by field. */
export type FileDigests = Readonly<Record<string, Digest>>;

/** One target of a `ref` field, as the resolver of the page finds it. */
export interface RefTarget {
  collection: string;
  scope: string;
  model: Model;
  row: EntityRow;
  files?: FileDigests;
}

/** What one occurrence renders: an entity (`key`) or the whole collection (`rows`), with these fields. */
export interface Occurrence {
  occ: string;
  collection: string;
  scope: string;
  model: Model;
  fields: string[];
  options: ProjectOptions;
  /** Finds the target of a `ref` value; it refuses a key that is not there. */
  target: (field: ModelField, key: string) => RefTarget;
}

export interface EntityOccurrence extends Occurrence {
  key: string;
  row: EntityRow;
  files?: FileDigests;
}

export interface CollectionOccurrence extends Occurrence {
  rows: readonly EntityRow[];
  files?: readonly FileDigests[];
}

/** What one entity contributed to a page: its projected values and the digests of its files. */
function rendered(model: Model, row: EntityRow, fields: string[], options: ProjectOptions, files?: FileDigests) {
  return { values: project(model, row, fields, options), files: files ?? {} };
}

/** `took` of one entity. */
export function tookOfEntity(
  model: Model,
  row: EntityRow,
  fields: string[],
  options: ProjectOptions,
  files?: FileDigests,
) {
  return digestOf(rendered(model, row, fields, options, files));
}

/** The child rows of one entity: one per `ref` field it rendered whose value is not null, in field order. */
function childUses(occurrence: Occurrence, row: EntityRow): EntityUse[] {
  const refs = occurrence.fields
    .map((name) => occurrence.model.fields.find((field) => field.name === name)!)
    .filter((field) => field.type === 'ref' && typeof row[field.name] === 'string');
  return refs.map((field) => {
    const key = row[field.name] as string;
    const target = occurrence.target(field, key);
    const fields = displayFields(target.model.display!);
    const took = tookOfEntity(target.model, target.row, fields, occurrence.options, target.files);
    return {
      occ: occurrence.occ,
      via: field.name,
      as: `${target.collection}:${key}`,
      scope: target.scope,
      fields,
      took,
    };
  });
}

/** The uses of a reference to one entity: the entity, then its child rows. */
export function usesOfEntity(occurrence: EntityOccurrence): EntityUse[] {
  const { occ, collection, scope, model, row, fields, options, files } = occurrence;
  const took = tookOfEntity(model, row, fields, options, files);
  const parent: EntityUse = { occ, as: `${collection}:${occurrence.key}`, scope, fields: [...fields], took };
  return [parent, ...childUses(occurrence, row)];
}

/** The uses of a whole collection (`<collection>:*`): its order is part of `took`; then the child rows, row by row. */
export function usesOfCollection(occurrence: CollectionOccurrence): EntityUse[] {
  const { occ, collection, scope, model, rows, fields, options } = occurrence;
  const list = rows.map((row, i) => rendered(model, row, fields, options, occurrence.files?.[i]));
  const parent: EntityUse = { occ, as: `${collection}:*`, scope, fields: [...fields], took: digestOf({ rows: list }) };
  return [parent, ...rows.flatMap((row) => childUses(occurrence, row))];
}

/** The `entity-uses/1` record of one page, as canonical bytes: what is stored, compared and digested. */
export function usesRecordBytes(uses: readonly EntityUse[]): Uint8Array {
  const problem = usesRecordProblem(uses);
  if (problem !== null) throw new Error(`entity uses: ${problem}`);
  const bytes = canonicalJsonBytes({ schema: 'entity-uses/1', uses } as unknown as JsonValue);
  if (bytes.length > USES_RECORD_BYTES) throw new Error(`entity uses: a record over ${USES_RECORD_BYTES} bytes`);
  return bytes;
}
