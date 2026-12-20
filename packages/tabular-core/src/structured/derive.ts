// `derive(raw table, model, collection) → version` (docs/contracts/structured-content.md §5.1): the normalized rows
// of one collection under the rules of one code release. Pure: no clock, no network, no other state, so equal inputs
// give an equal version. An invalid row refuses the whole collection; reports name the row and the column, never a
// cell value or a key (P7).
import { canonicalJsonBytes, type JsonValue } from '@foliwake/indexed-file';

import type { DatasetColumn } from '../dataset.js';
import { TabularError, type TabularErrorCode } from '../errors.js';
import { JsonNumber, parseJsonKeepingNumbers } from '../json-text.js';
import { normalizeValue, type SourceValue, ValueProblem } from '../normalize.js';
import type { Collection } from './collection.js';
import type { ModelField } from './model-field.js';
import type { Model } from './model.js';
import { KEY, LANGUAGE } from './names.js';
import { compilePattern, type Pattern } from './pattern.js';
import type { EntityRow } from './project.js';
import {
  collectionVersion,
  type CollectionVersion,
  derivationRecord,
  type Digest,
  digestOf,
  mappingBlob,
} from './records.js';
import { type RawRow, type RawTable, tableDigest } from './table.js';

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

export interface DeriveOptions {
  /** How reports name the table: its source path (`data/events.csv`). */
  label?: string;
}

/** Where one field's cells are: one column, or one column per language (CSV `Title.en`, `Title.ka`). */
type Cells = { kind: 'one'; column: string; index: number } | { kind: 'languages'; columns: [string, number][] };

interface FieldReader {
  field: ModelField;
  /** The mapped column as the collection names it. */
  column: string;
  cells: Cells;
  pattern: Pattern | null;
}

/** A broken rule of one row. */
class RowProblem extends Error {
  constructor(
    readonly column: string,
    rule: string,
  ) {
    super(rule);
  }
}

function refuse(code: TabularErrorCode, label: string, message: string): TabularError {
  return new TabularError(code, `${label}: ${message}`);
}

// ---- 1. columns

function columnOf(collection: Collection, field: ModelField): string {
  return Object.hasOwn(collection.fields, field.name) ? collection.fields[field.name]! : field.name;
}

function needsSync(label: string, column: string): TabularError {
  return refuse(
    'COLLECTION_NEEDS_SYNC',
    label,
    `the column "${column}" was not read by the last sync (the code that read it did not map it); sync the source`,
  );
}

function csvLanguages(table: RawTable, column: string, label: string): Cells {
  const prefix = `${column}.`;
  const headers = table.headers!.filter((h) => h.startsWith(prefix) && LANGUAGE.test(h.slice(prefix.length)));
  if (headers.length === 0) throw refuse('COLLECTION_HEADER', label, `no column "${column}.<language>"`);
  const columns = headers.map((header): [string, number] => {
    const index = table.columns.indexOf(header);
    if (index < 0) throw needsSync(label, header);
    return [header.slice(prefix.length), index];
  });
  return { kind: 'languages', columns };
}

function csvOne(table: RawTable, column: string, label: string): Cells {
  const count = table.headers!.filter((h) => h === column).length;
  if (count === 0) throw refuse('COLLECTION_HEADER', label, `no column "${column}" in the header row`);
  if (count > 1) throw refuse('COLLECTION_HEADER', label, `the header row has the column "${column}" ${count} times`);
  const index = table.columns.indexOf(column);
  if (index < 0) throw needsSync(label, column);
  return { kind: 'one', column, index };
}

function cellsOf(table: RawTable, field: ModelField, column: string, label: string): Cells {
  if (table.headers !== null)
    return field.localized ? csvLanguages(table, column, label) : csvOne(table, column, label);
  const index = table.columns.indexOf(column);
  if (index < 0) throw needsSync(label, column);
  return { kind: 'one', column, index };
}

function readersOf(table: RawTable, model: Model, collection: Collection, label: string): FieldReader[] {
  return model.fields.map((field) => {
    const column = columnOf(collection, field);
    const pattern = field.checks.pattern === null ? null : compilePattern(field.checks.pattern);
    return { field, column, cells: cellsOf(table, field, column, label), pattern };
  });
}

// ---- cells as source values

function sourceOf(table: RawTable, cell: string | null, column: string): SourceValue {
  if (table.format === 'csv') return { kind: 'csv', text: cell ?? undefined };
  if (cell === null) return { kind: 'json', value: undefined };
  try {
    return { kind: 'json', value: parseJsonKeepingNumbers(cell) };
  } catch {
    throw new RowProblem(column, 'the stored cell is not JSON');
  }
}

function isEmptyCell(cell: string | null): boolean {
  return cell === null || cell === '';
}

/** Every cell a row's fields read is empty: the row is skipped. */
function isEmptyRow(row: RawRow, readers: readonly FieldReader[]): boolean {
  return readers.every(({ cells }) =>
    cells.kind === 'one'
      ? isEmptyCell(row.cells[cells.index]!)
      : cells.columns.every(([, i]) => isEmptyCell(row.cells[i]!)),
  );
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

/** A URL value: a site path (`/…`) or an `https:` address, without white space. */
const URL_VALUE = /^(\/|https:\/\/)[^\s]*$/;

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
  if (field.type === 'url' && typeof value === 'string' && !URL_VALUE.test(value)) {
    throw new RowProblem(column, 'not a site path ("/…") or an https: address');
  }
  return value;
}

/** One cell as a value of its field's type, without the `required` rule. */
function valueOfCell(reader: FieldReader, source: SourceValue, column: string): JsonValue {
  try {
    const value = normalizeValue(datasetColumn(reader.field), source);
    return value === '' && reader.field.type !== 'json' ? null : value;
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
      sourceOf(table, row.cells[i]!, reader.column),
      `${reader.column}.${language}`,
    ]);
  }
  const source = sourceOf(table, row.cells[cells.index]!, reader.column);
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
  const source = sourceOf(table, row.cells[cells.index]!, reader.column);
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

// ---- 3. the row rule, the scope and keys

/** `rows.when` on its own cell, first: false leaves the row out. */
function isTaken(table: RawTable, row: RawRow, readers: readonly FieldReader[], collection: Collection): boolean {
  const rule = collection.rows;
  if (rule.kind !== 'when') return true;
  const reader = readers.find((r) => r.field.name === rule.field)!;
  const cells = reader.cells as Extract<Cells, { kind: 'one' }>;
  const source = sourceOf(table, row.cells[cells.index]!, reader.column);
  let value: JsonValue;
  try {
    value = normalizeValue(datasetColumn(reader.field), source);
  } catch {
    throw new RowProblem(reader.column, 'the row rule reads this column, and it holds neither true or false nor text');
  }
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

function problemText(label: string, problems: readonly { at: number; problem: RowProblem }[]): string {
  const listed = problems.slice(0, LISTED_PROBLEMS).map(({ at, problem }) => {
    return `row ${at}, column "${problem.column}": ${problem.message}`;
  });
  const more = problems.length > LISTED_PROBLEMS ? `; and ${problems.length - LISTED_PROBLEMS} more` : '';
  return `${label}: ${listed.join('; ')}${more}`;
}

interface Taken {
  rows: EntityRow[];
  problems: { at: number; problem: RowProblem }[];
}

function takeRows(
  table: RawTable,
  readers: readonly FieldReader[],
  model: Model,
  collection: Collection,
  label: string,
) {
  const taken: Taken = { rows: [], problems: [] };
  const keys = new Keys(label);
  const scopeReader = collection.scope === null ? null : readers.find((r) => r.field.name === collection.scope!.field)!;
  for (const row of table.rows) {
    try {
      if (!isTaken(table, row, readers, collection) || isEmptyRow(row, readers)) continue;
      const entity = entityOf(table, row, readers, model);
      const scope = scopeText(collection, entity, scopeReader);
      if (model.key !== null) keys.add(scope, entity[model.key] as string, row.at);
      taken.rows.push(entity);
    } catch (error) {
      if (!(error instanceof RowProblem)) throw error;
      taken.problems.push({ at: row.at, problem: error });
    }
  }
  return taken;
}

function checkLimits(rows: readonly EntityRow[], label: string): void {
  if (rows.length > COLLECTION_ENTITIES) {
    throw refuse('COLLECTION_TOO_LARGE', label, `${rows.length} rows, more than ${COLLECTION_ENTITIES}`);
  }
  const bytes = canonicalJsonBytes(rows as JsonValue).byteLength;
  if (bytes > COLLECTION_ROWS_BYTES) {
    throw refuse('COLLECTION_TOO_LARGE', label, `the rows hold ${bytes} bytes, more than ${COLLECTION_ROWS_BYTES}`);
  }
}

/**
 * The version of `table` under the rules of `model` and `collection`, with its derivation record. Refuses a missing
 * or doubled mapped header (COLLECTION_HEADER), a column the table lacks because no sync read it
 * (COLLECTION_NEEDS_SYNC), invalid rows (ROW_INVALID, listed), a key twice in one scope (COLLECTION_KEY_DUPLICATE)
 * and a collection over its limits (COLLECTION_TOO_LARGE).
 */
export function derive(table: RawTable, model: Model, collection: Collection, options: DeriveOptions = {}): Derived {
  const label = options.label ?? collection.from.path;
  const readers = readersOf(table, model, collection, label);
  const taken = takeRows(table, readers, model, collection, label);
  if (taken.problems.length > 0) throw new TabularError('ROW_INVALID', problemText(label, taken.problems));
  checkLimits(taken.rows, label);
  const version = collectionVersion(model, collection, taken.rows);
  const tableId = tableDigest(table);
  const mapping = digestOf(mappingBlob(model, collection));
  return { version, derivation: derivationRecord(version, tableId, mapping), table: tableId, mapping };
}

/** The columns a collection reads from its table: one request per model field, localized ones by language. */
export function columnRequests(model: Model, collection: Collection) {
  return model.fields.map((field) => ({ column: columnOf(collection, field), localized: field.localized }));
}
