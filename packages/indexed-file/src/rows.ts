// Row payloads (spec §6): `row-json/1` is one canonical JSON object with exactly the columns of the meta,
// `row-json-group/1` a canonical array of such objects ordered by their primary key. The key of a record must be
// the key computed again from its payload.
import { canonicalJson, type JsonValue, parseCanonicalJson } from './canonical-json.js';
import { MAX_PAYLOAD_DEPTH } from './constants.js';
import { damaged, IndexedFileError, invalidInput } from './errors.js';
import { compareBytes, encodeKey, equalBytes, type KeyValue } from './keys.js';
import type { Column, ColumnType, KeyComponent, Meta } from './meta.js';

export type Row = { [column: string]: JsonValue };

const ENCODER = new TextEncoder();
const ROW_DEPTH = MAX_PAYLOAD_DEPTH - 1;
const DECIMAL = /^-?[0-9]{1,40}(\.[0-9]{1,40})?$/;
const DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const TIME = String.raw`([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\.[0-9]{1,9})?)?`;
const OFFSET = String.raw`(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])`;
const DATETIME = new RegExp(`^([0-9]{4}-[0-9]{2}-[0-9]{2})T${TIME}${OFFSET}$`);

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function isDate(text: string): boolean {
  const match = DATE.exec(text);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

export function isDatetime(text: string): boolean {
  const match = DATETIME.exec(text);
  return match !== null && isDate(match[1]!);
}

export function isDecimal(text: string): boolean {
  return DECIMAL.test(text);
}

/** True when `value` is a valid value of a column of `type` (null is valid for every type). */
export function fitsColumnType(type: ColumnType, value: JsonValue): boolean {
  if (value === null || type === 'json') return true;
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'int':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'decimal':
      return typeof value === 'string' && isDecimal(value);
    case 'bool':
      return typeof value === 'boolean';
    case 'date':
      return typeof value === 'string' && isDate(value);
    case 'datetime':
      return typeof value === 'string' && isDatetime(value);
  }
}

function isRowObject(value: JsonValue): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Checks that `value` is a row of exactly `columns`, each value of its type. */
export function checkRow(columns: Column[], value: JsonValue, where: string, fail: (m: string) => Error): Row {
  if (!isRowObject(value)) throw fail(`${where}: a row must be an object`);
  const names = Object.keys(value);
  if (names.length !== columns.length) throw fail(`${where}: a row must have exactly the columns of the meta`);
  for (const column of columns) {
    if (!Object.hasOwn(value, column.name)) throw fail(`${where}: column "${column.name}" is missing`);
    if (!fitsColumnType(column.type, value[column.name]!)) {
      throw fail(`${where}: column "${column.name}" does not hold a ${column.type}`);
    }
  }
  return value;
}

function keyValue(component: KeyComponent, row: Row): KeyValue {
  if (component.type === 'geo') {
    const [lat, lng] = [row[component.lat], row[component.lng]];
    if (typeof lat !== 'string' || typeof lng !== 'string') throw invalidInput('a geo key needs both coordinates');
    return { lat, lng };
  }
  const value = row[component.name];
  if (typeof value !== 'string' && typeof value !== 'number')
    throw invalidInput(`key column "${component.name}" is null`);
  return value;
}

/** The key of a row under the meta's key spec. */
export function rowKey(key: KeyComponent[], row: Row): Uint8Array {
  return encodeKey(
    key,
    key.map((component) => keyValue(component, row)),
  );
}

/** The encoded primary key of a row of a group: the key encoding of its primary-key columns. */
export function primaryKeyBytes(meta: Meta, row: Row): Uint8Array {
  const columns = meta.columns ?? [];
  const key = (meta.primaryKey ?? []).map((name): KeyComponent => {
    const type = columns.find((c) => c.name === name)?.type;
    return type === 'int' ? { name, type: 'i64' } : { name, type: 'string' };
  });
  return rowKey(key, row);
}

function columnsOf(meta: Meta): Column[] {
  if (meta.columns === undefined) throw invalidInput('a row payload needs meta.columns');
  return meta.columns;
}

/** The canonical payload of one row (`row-json/1`). */
export function encodeRow(meta: Meta, row: Row): Uint8Array {
  checkRow(columnsOf(meta), row, 'row', invalidInput);
  return ENCODER.encode(canonicalJson(row, ROW_DEPTH));
}

/** The canonical payload of a group (`row-json-group/1`): rows sorted by primary key, none twice. */
export function encodeGroup(meta: Meta, rows: Row[]): Uint8Array {
  if (rows.length === 0) throw invalidInput('a group has at least one row');
  for (const row of rows) checkRow(columnsOf(meta), row, 'row', invalidInput);
  const sorted = rows.map((row) => ({ row, pk: primaryKeyBytes(meta, row) })).sort((a, b) => compareBytes(a.pk, b.pk));
  for (let i = 1; i < sorted.length; i += 1) {
    if (equalBytes(sorted[i - 1]!.pk, sorted[i]!.pk)) throw invalidInput('two rows of a group share a primary key');
  }
  return ENCODER.encode(
    canonicalJson(
      sorted.map((s) => s.row),
      MAX_PAYLOAD_DEPTH,
    ),
  );
}

/** A rule the reader enforces, reported as a damaged file whatever the encoder said. */
function asDamaged(where: string, run: () => Uint8Array): Uint8Array {
  try {
    return run();
  } catch (error) {
    if (error instanceof IndexedFileError) throw damaged(`${where}: ${error.message}`);
    throw error;
  }
}

function checkGroupOrder(meta: Meta, rows: Row[], where: string): void {
  let previous: Uint8Array | null = null;
  for (const row of rows) {
    const pk = asDamaged(where, () => primaryKeyBytes(meta, row));
    if (previous !== null && compareBytes(previous, pk) >= 0) throw damaged(`${where}: group rows out of order`);
    previous = pk;
  }
}

function checkAgreement(meta: Meta, rows: Row[], key: Uint8Array, where: string): void {
  for (const row of rows) {
    const computed = asDamaged(where, () => rowKey(meta.key, row));
    if (!equalBytes(computed, key)) throw damaged(`${where}: the key does not match its payload`);
  }
}

/** Checks a row payload as a reader must (spec §6) and returns its decoded rows. */
export function checkRowPayload(meta: Meta, key: Uint8Array, payload: Uint8Array, where: string): Row[] {
  const columns = columnsOf(meta);
  const group = meta.payload === 'row-json-group/1';
  const value = parseCanonicalJson(payload, where, group ? MAX_PAYLOAD_DEPTH : ROW_DEPTH);
  if (group && (!Array.isArray(value) || value.length === 0)) throw damaged(`${where}: a group must be a list of rows`);
  const items = group ? (value as JsonValue[]) : [value];
  const rows = items.map((item) => checkRow(columns, item, where, damaged));
  if (group) checkGroupOrder(meta, rows, where);
  checkAgreement(meta, rows, key, where);
  return rows;
}
