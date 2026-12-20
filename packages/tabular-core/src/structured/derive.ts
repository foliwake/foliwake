// `derive(raw table, model, collection) → version` (docs/contracts/structured-content.md §5.1): the normalized rows
// of one collection under the rules of one code release. Pure: no clock, no network, no other state, so equal inputs
// give an equal version. An invalid row refuses the whole collection; reports name the row and the column, never a
// cell value or a key (P7).
import { canonicalJsonBytes, type JsonValue } from '@foliwake/indexed-file';

import type { DatasetColumn } from '../dataset.js';
import { TabularError, type TabularErrorCode } from '../errors.js';
import { JsonNumber } from '../json-text.js';
import { normalizeValue, type SourceValue, ValueProblem } from '../normalize.js';
import type { Collection } from './collection.js';
import {
  type Cells,
  type FieldReader,
  isEmptyRow,
  readersOf,
  refuse,
  RowProblem,
  sourceOf,
  columnOf,
} from './derive-cells.js';
import { fileValueProblem, urlValueProblem } from './file-values.js';
import type { ModelField } from './model-field.js';
import type { Model } from './model.js';
import { KEY, LANGUAGE } from './names.js';
import type { EntityRow } from './project.js';
import {
  collectionVersion,
  type CollectionVersion,
  derivationRecord,
  type Digest,
  digestOf,
  mappingBlob,
} from './records.js';
import { CHECKPOINT_ROWS, type RawRow, type RawTable, tableDigest, type WorkOptions } from './table.js';

/** Entities of a collection that pages may reference, and the bytes of its rows blob (§7). */
export const COLLECTION_ENTITIES = 5_000;
export const COLLECTION_ROWS_BYTES = 5 * 1_048_576;

/** Bytes of one value's canonical JSON; code points of a `string` value without `maxLength`. */
const VALUE_BYTES = 65_536;
const STRING_CHARS = 200;
/** Row problems one refusal lists. */
const LISTED_PROBLEMS = 20;

export interface Derived {
  version: CollectionVersion;
  /** The derivation record kept beside the version (§4.6). */
  derivation: JsonValue;
  table: Digest;
  mapping: Digest;
}

export interface DeriveOptions extends WorkOptions {
  /** How reports name the table: its source path (`data/events.csv`). */
  label?: string;
}

// ---- 2. values

const COLUMN_OF_TYPE: Partial<Record<ModelField['type'], DatasetColumn['type']>> = {
  string: 'string',
  int: 'int',
  decimal: 'decimal',
  bool: 'bool',
  date: 'date',
  datetime: 'datetime',
  json: 'json',
  markdown: 'markdown',
  ref: 'string',
  file: 'string',
  url: 'string',
};

function datasetColumn(field: ModelField): DatasetColumn {
  const type = COLUMN_OF_TYPE[field.type]!;
  return { name: field.name, type, from: field.name, required: false, paths: field.paths };
}

function textChecks(reader: FieldReader, text: string): void {
  const { field, column } = reader;
  const max = field.checks.maxLength ?? STRING_CHARS;
  if ([...text].length > max) throw new RowProblem(column, `more than ${max} characters`);
  if (field.checks.enum !== null && !field.checks.enum.includes(text)) {
    throw new RowProblem(column, 'not one of the values the model allows');
  }
  if (reader.pattern !== null && !reader.pattern.matches(text)) {
    throw new RowProblem(column, 'does not match the pattern of the model');
  }
}

/** The rule of a `url` or `file` value (file-values.ts), or null. */
function valueProblem(field: ModelField, value: string): string | null {
  if (field.type === 'url') return urlValueProblem(value);
  return field.type === 'file' ? fileValueProblem(field, value) : null;
}

function typeChecks(reader: FieldReader, value: JsonValue): JsonValue {
  const { field, column } = reader;
  if (field.type === 'string' && typeof value === 'string') textChecks(reader, value);
  if (field.type === 'int' && typeof value === 'number') {
    if (field.checks.min !== null && value < field.checks.min) throw new RowProblem(column, 'below the minimum');
    if (field.checks.max !== null && value > field.checks.max) throw new RowProblem(column, 'above the maximum');
  }
  if (field.type === 'ref' && typeof value === 'string' && !KEY.test(value)) {
    throw new RowProblem(column, 'not a key (1 to 64 of A-Z, a-z, 0-9, ".", "_", "-")');
  }
  const problem = typeof value !== 'string' ? null : valueProblem(field, value);
  if (problem !== null) throw new RowProblem(column, problem);
  return value;
}

/** One cell as a value of its field's type, without the `required` rule. */
function valueOfCell(reader: FieldReader, source: SourceValue, column: string): JsonValue {
  try {
    // A CSV cell that is empty is missing (normalizeValue); a JSON "" is an empty text, kept as it is.
    return normalizeValue(datasetColumn(reader.field), source);
  } catch (error) {
    if (error instanceof ValueProblem) throw new RowProblem(column, error.message);
    throw error;
  }
}

/** A localized JSON value: an object of language → text. */
function jsonLanguages(reader: FieldReader, source: SourceValue): [string, SourceValue][] {
  const value = source.kind === 'json' ? source.value : undefined;
  if (value === undefined) return [];
  if (typeof value !== 'object' || value === null || Array.isArray(value) || value instanceof JsonNumber) {
    throw new RowProblem(reader.column, 'a localized value is an object of language → text');
  }
  const object = value as Record<string, unknown>;
  return Object.keys(object).map((language) => {
    if (!LANGUAGE.test(language)) throw new RowProblem(reader.column, 'a member is not a language tag');
    return [language, { kind: 'json', value: object[language] }];
  });
}

function localizedSources(table: RawTable, row: RawRow, reader: FieldReader): [string, SourceValue, string][] {
  const { cells } = reader;
  if (cells.kind === 'languages') {
    return cells.columns.map(([language, i]) => [
      language,
      sourceOf(table, row.cells[i]!, reader.column, reader.field),
      `${reader.column}.${language}`,
    ]);
  }
  const source = sourceOf(table, row.cells[cells.index]!, reader.column, reader.field);
  return jsonLanguages(reader, source).map(([language, value]) => [language, value, reader.column]);
}

function localizedValue(table: RawTable, row: RawRow, reader: FieldReader): JsonValue {
  const out = Object.create(null) as Record<string, JsonValue>;
  for (const [language, source, column] of localizedSources(table, row, reader)) {
    const text = valueOfCell(reader, source, column);
    if (text === null) continue;
    out[language] = typeChecks(reader, text);
  }
  const languages = Object.keys(out).sort();
  return languages.length === 0 ? null : Object.fromEntries(languages.map((l) => [l, out[l]!]));
}

function plainValue(table: RawTable, row: RawRow, reader: FieldReader, key: boolean): JsonValue {
  const cells = reader.cells as Extract<Cells, { kind: 'one' }>;
  const source = sourceOf(table, row.cells[cells.index]!, reader.column, reader.field);
  const value = valueOfCell(reader, source, reader.column);
  if (!key || typeof value !== 'string') return value === null ? null : typeChecks(reader, value);
  const trimmed = value.trim();
  if (!KEY.test(trimmed)) throw new RowProblem(reader.column, 'not a key (1 to 64 of A-Z, a-z, 0-9, ".", "_", "-")');
  return typeChecks(reader, trimmed);
}

function checkSize(reader: FieldReader, value: JsonValue): void {
  if (value === null) return;
  let bytes: number;
  try {
    bytes = canonicalJsonBytes(value).byteLength;
  } catch {
    throw new RowProblem(reader.column, 'text a version cannot hold (not NFC, or a code point not assigned)');
  }
  if (bytes > VALUE_BYTES) throw new RowProblem(reader.column, `a value over ${VALUE_BYTES} bytes`);
}

function fieldValue(table: RawTable, row: RawRow, reader: FieldReader, model: Model): JsonValue {
  const key = reader.field.name === model.key;
  const value = reader.field.localized ? localizedValue(table, row, reader) : plainValue(table, row, reader, key);
  if (value === null && (reader.field.required || key))
    throw new RowProblem(reader.column, 'a required value is missing');
  checkSize(reader, value);
  return value;
}

/** The cells of a field as decoded (NFC, JSON parsed): a localized field's by language. */
function decodedCells(table: RawTable, row: RawRow, reader: FieldReader): unknown {
  const decode = (cell: string | null) => {
    try {
      const source = sourceOf(table, cell, reader.column, reader.field);
      return source.kind === 'csv' ? source.text : source.value;
    } catch (error) {
      if (error instanceof RowProblem) return cell?.normalize('NFC');
      throw error;
    }
  };
  const { cells } = reader;
  if (cells.kind === 'one') return decode(row.cells[cells.index]!);
  return Object.fromEntries(cells.columns.map(([language, i]) => [language, decode(row.cells[i]!)]));
}

/**
 * A field's value in one row, as a version would hold it (P6 reads it in every row, also one the row rule leaves
 * out); the decoded cells when they are not a valid value, so nothing escapes the check by being invalid.
 */
export function rowFieldValue(table: RawTable, row: RawRow, reader: FieldReader, model: Model): unknown {
  try {
    const key = reader.field.name === model.key;
    return reader.field.localized ? localizedValue(table, row, reader) : plainValue(table, row, reader, key);
  } catch (error) {
    if (error instanceof RowProblem) return decodedCells(table, row, reader);
    throw error;
  }
}

// ---- 3. the row rule, the scope and keys

/** `rows.when` on its own cell, first: false leaves the row out. */
function isTaken(table: RawTable, row: RawRow, readers: readonly FieldReader[], collection: Collection): boolean {
  const rule = collection.rows;
  if (rule.kind !== 'when') return true;
  const reader = readers.find((r) => r.field.name === rule.field)!;
  const cells = reader.cells as Extract<Cells, { kind: 'one' }>;
  let value: JsonValue;
  try {
    const source = sourceOf(table, row.cells[cells.index]!, reader.column, reader.field);
    value = normalizeValue(datasetColumn(reader.field), source);
  } catch {
    throw new RowProblem(reader.column, 'the row rule reads this column, and it holds neither true or false nor text');
  }
  // A row with values whose rule cell is empty is neither taken nor left out by the author: an error, not a guess.
  if (value === null) throw new RowProblem(reader.column, 'the row rule reads this column, and it is empty');
  return value === rule.equals;
}

function scopeText(collection: Collection, entity: EntityRow, scopeReader: FieldReader | null): string {
  if (collection.scope === null) return '';
  const value = entity[collection.scope.field];
  if (typeof value !== 'string' || value === '') throw new RowProblem(scopeReader!.column, 'the scope is missing');
  return value;
}

class Keys {
  private readonly seen = new Map<string, number>();

  constructor(private readonly label: string) {}

  /** Two keys of one scope that are equal or differ only in letter case collide; both rows are named. */
  add(scope: string, key: string, at: number): void {
    const folded = JSON.stringify([scope, key.toLowerCase()]);
    const first = this.seen.get(folded);
    if (first !== undefined) {
      throw refuse('COLLECTION_KEY_DUPLICATE', this.label, `rows ${first} and ${at} have one key in one scope`);
    }
    this.seen.set(folded, at);
  }
}

// ---- 4. rows and the version

function entityOf(table: RawTable, row: RawRow, readers: readonly FieldReader[], model: Model): EntityRow {
  const entity = Object.create(null) as Record<string, JsonValue>;
  for (const reader of readers) entity[reader.field.name] = fieldValue(table, row, reader, model);
  return { ...entity };
}

/** The first LISTED_PROBLEMS row problems, and how many there were: nothing more is kept. */
class Problems {
  readonly listed: { at: number; problem: RowProblem }[] = [];
  count = 0;

  add(at: number, problem: RowProblem): void {
    this.count += 1;
    if (this.listed.length < LISTED_PROBLEMS) this.listed.push({ at, problem });
  }

  text(label: string): string {
    const listed = this.listed.map(({ at, problem }) => `row ${at}, column "${problem.column}": ${problem.message}`);
    const more = this.count > this.listed.length ? `; and ${this.count - this.listed.length} more` : '';
    return `${label}: ${listed.join('; ')}${more}`;
  }
}

/** The taken rows, held to the entity and byte limits while they are taken (§7), never after. */
class TakenRows {
  readonly rows: EntityRow[] = [];
  private bytes = 2;

  constructor(private readonly label: string) {}

  add(entity: EntityRow): void {
    if (this.rows.length >= COLLECTION_ENTITIES) {
      throw refuse('COLLECTION_TOO_LARGE', this.label, `more than ${COLLECTION_ENTITIES} rows`);
    }
    this.bytes += canonicalJsonBytes(entity as JsonValue).byteLength + 1;
    if (this.bytes > COLLECTION_ROWS_BYTES + 1) {
      throw refuse('COLLECTION_TOO_LARGE', this.label, `the rows hold more than ${COLLECTION_ROWS_BYTES} bytes`);
    }
    this.rows.push(entity);
  }
}

interface RowWork {
  table: RawTable;
  readers: readonly FieldReader[];
  model: Model;
  collection: Collection;
  label: string;
  signal: AbortSignal | undefined;
}

/** One row: skipped (null), or its entity and scope; a RowProblem when it is invalid. */
function rowOf(work: RowWork, row: RawRow, scopeReader: FieldReader | null) {
  const { table, readers, model, collection } = work;
  if (isEmptyRow(row, readers) || !isTaken(table, row, readers, collection)) return null;
  const entity = entityOf(table, row, readers, model);
  return { entity, scope: scopeText(collection, entity, scopeReader) };
}

function takeRows(work: RowWork) {
  const { model, collection, label } = work;
  const taken = new TakenRows(label);
  const problems = new Problems();
  const keys = new Keys(label);
  const scopeReader =
    collection.scope === null ? null : work.readers.find((r) => r.field.name === collection.scope!.field)!;
  work.table.rows.forEach((row, i) => {
    if ((i + 1) % CHECKPOINT_ROWS === 0) work.signal?.throwIfAborted();
    try {
      const found = rowOf(work, row, scopeReader);
      if (found === null) return;
      if (model.key !== null) keys.add(found.scope, found.entity[model.key] as string, row.at);
      if (problems.count === 0) taken.add(found.entity);
    } catch (error) {
      if (!(error instanceof RowProblem)) throw error;
      problems.add(row.at, error);
    }
  });
  return { rows: taken.rows, problems };
}

/**
 * The version of `table` under the rules of `model` and `collection`, with its derivation record. Refuses a missing
 * or doubled mapped header (COLLECTION_HEADER), a column the table lacks because no sync read it
 * (COLLECTION_NEEDS_SYNC), invalid rows (ROW_INVALID, listed), a key twice in one scope (COLLECTION_KEY_DUPLICATE)
 * and a collection over its limits (COLLECTION_TOO_LARGE).
 */
export function derive(table: RawTable, model: Model, collection: Collection, options: DeriveOptions = {}): Derived {
  const { path, tab } = collection.from;
  const label = options.label ?? (tab === null ? path : `${path}, tab "${tab}"`);
  options.signal?.throwIfAborted();
  const readers = readersOf(table, model, collection, label);
  const taken = takeRows({ table, readers, model, collection, label, signal: options.signal });
  if (taken.problems.count > 0) throw new TabularError('ROW_INVALID', taken.problems.text(label));
  const version = collectionVersion(model, collection, taken.rows);
  const tableId = tableDigest(table);
  const mapping = digestOf(mappingBlob(model, collection));
  return { version, derivation: derivationRecord(version, tableId, mapping), table: tableId, mapping };
}

/** The columns a collection reads from its table: one request per model field, localized ones by language. */
export function columnRequests(model: Model, collection: Collection) {
  return model.fields.map((field) => ({ column: columnOf(collection, field), localized: field.localized }));
}
