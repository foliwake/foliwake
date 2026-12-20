// What each row of a table could publish (structured-content.md §5.3, P6): per row and public field, every text of
// its value as a version holds it (decoded, NFC), recursively, member names of `json` values included. A `json` field
// with `paths` gives only the listed members, as `project` cuts it; a localized field its texts per language. Every
// row is read, also one that `rows.when` leaves out, and keeps its number in the table.
import type { JsonValue } from '@foliwake/indexed-file';

import { JsonNumber } from '../json-text.js';
import { decodeSegment } from '../normalize.js';
import type { Collection } from './collection.js';
import { readersOf } from './derive-cells.js';
import { rowFieldValue } from './derive.js';
import type { ModelField } from './model-field.js';
import type { Model } from './model.js';
import type { RawTable } from './table.js';

export interface PublicTexts {
  /** The row's number in the table (`at` of the raw table). */
  at: number;
  field: string;
  texts: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof JsonNumber);
}

/** Every text of a value: strings, numbers as written, and member names, at any depth. */
function textsOf(value: unknown, memberNames: boolean): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'number') return [String(value)];
  if (value instanceof JsonNumber) return [value.source];
  if (Array.isArray(value)) return value.flatMap((item) => textsOf(item, memberNames));
  if (!isObject(value)) return [];
  const names = memberNames ? Object.keys(value) : [];
  return [...names, ...Object.values(value).flatMap((item) => textsOf(item, memberNames))];
}

/** The listed members of a `json` value with their names, and nothing else (an excluded member cannot refuse). */
function listedMembers(value: unknown, paths: readonly string[]): unknown[] {
  return paths.flatMap((pointer) => {
    let node: unknown = value;
    const names: string[] = [];
    for (const segment of pointer.split('/').slice(1).map(decodeSegment)) {
      if (!isObject(node) || !Object.hasOwn(node, segment)) return [];
      names.push(segment);
      node = node[segment];
    }
    return [...names, node];
  });
}

/**
 * The texts a field's value could publish. A localized value is an object of language → text; anything else is the
 * decoded fallback of an invalid value (a plain string, a list), and every text of it is read too.
 */
function fieldTexts(field: ModelField, value: unknown): string[] {
  if (field.localized) {
    return isObject(value) ? Object.values(value).flatMap((text) => textsOf(text, true)) : textsOf(value, true);
  }
  if (field.type === 'json' && field.paths !== null) return textsOf(listedMembers(value, field.paths), true);
  return textsOf(value as JsonValue, field.type === 'json');
}

/** Per row and public field, the texts it could publish; rows and fields without any are left out. */
export function publicTexts(table: RawTable, model: Model, collection: Collection, label: string): PublicTexts[] {
  const readers = readersOf(table, model, collection, label).filter((reader) => reader.field.public);
  const out: PublicTexts[] = [];
  for (const row of table.rows) {
    for (const reader of readers) {
      const texts = fieldTexts(reader.field, rowFieldValue(table, row, reader, model));
      if (texts.length > 0) out.push({ at: row.at, field: reader.field.name, texts });
    }
  }
  return out;
}

/**
 * The same of the rows of a stored version (normalized entities, in version order): per row and public field, the
 * texts it could publish. A reviewed publication replays a version without its table, and checks these instead.
 * `at` is the row's position in the version, from 1.
 */
export function versionPublicTexts(rows: readonly Record<string, unknown>[], model: Model): PublicTexts[] {
  const fields = model.fields.filter((field) => field.public);
  const out: PublicTexts[] = [];
  rows.forEach((row, i) => {
    for (const field of fields) {
      if (!Object.hasOwn(row, field.name) || row[field.name] === null) continue;
      const texts = fieldTexts(field, row[field.name]);
      if (texts.length > 0) out.push({ at: i + 1, field: field.name, texts });
    }
  });
  return out;
}
