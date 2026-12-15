// The meta section (spec §3): what the keys and payloads are. Strict: an unknown or missing field, a
// duplicate name, or a key component that cannot be computed from the columns is refused.
import { FORMAT_NAME, MAX_KEY_COMPONENTS, MAX_KEY_WIDTH } from './constants.js';
import { canonicalJsonBytes, type JsonValue } from './canonical-json.js';
import { geoBitsProblem } from './geo.js';
import { textProblem } from './unicode.js';

export const COLUMN_TYPES = Object.freeze(['string', 'int', 'decimal', 'bool', 'date', 'datetime', 'json'] as const);
export type ColumnType = (typeof COLUMN_TYPES)[number];

export const PAYLOAD_KINDS = Object.freeze(['row-json/1', 'row-json-group/1', 'bytes'] as const);
export type PayloadKind = (typeof PAYLOAD_KINDS)[number];

export const GEO_SCHEME = 'geohash-bits/1';
export const MAX_COLUMNS = 256;

export interface Column {
  name: string;
  type: ColumnType;
}

export type IntegerKeyType = 'hash64' | 'u64' | 'i64' | 'u32';

export type KeyComponent =
  | { name: string; type: 'string' }
  | { name: string; type: IntegerKeyType }
  | { name: string; type: 'bytes'; width: number }
  | { name: string; type: 'geo'; scheme: typeof GEO_SCHEME; bits: number; lat: string; lng: string };

export interface Meta {
  format: typeof FORMAT_NAME;
  key: KeyComponent[];
  payload: PayloadKind;
  columns?: Column[];
  primaryKey?: string[];
  tag: string;
  writer: string;
}

type Fail = (message: string) => Error;

const NAME_MAX = 64;
const TAG = /^[a-z0-9][a-z0-9./-]{0,63}$/;
const WRITER = /^[a-z0-9][a-z0-9-]{0,31}\/[1-9][0-9]{0,5}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function isObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: unknown, required: string[], optional: string[], where: string, fail: Fail) {
  if (!isObject(value)) throw fail(`${where} must be an object`);
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) throw fail(`${where}: unknown field "${key}"`);
  }
  for (const key of required) if (!(key in value)) throw fail(`${where}: missing field "${key}"`);
  return value;
}

/** A name: 1 to 64 UTF-16 code units of text (unicode.ts), without C0, DEL or C1 control characters. */
export function nameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || name.length === 0 || name.length > NAME_MAX) return `1 to ${NAME_MAX} characters`;
  if (textProblem(name) !== null) return 'NFC text of assigned characters';
  return CONTROL.test(name) ? 'no control characters' : null;
}

function checkName(name: unknown, where: string, fail: Fail): string {
  const problem = nameProblem(name);
  if (problem !== null) throw fail(`${where} must be ${problem}`);
  return name as string;
}

function checkColumn(value: unknown, where: string, fail: Fail): Column {
  const object = exactKeys(value, ['name', 'type'], [], where, fail);
  const name = checkName(object.name, `${where}.name`, fail);
  if (!COLUMN_TYPES.includes(object.type as ColumnType)) throw fail(`${where}.type is not a column type`);
  return { name, type: object.type as ColumnType };
}

function checkList<T>(value: unknown, max: number, where: string, fail: Fail, item: (v: unknown, w: string) => T) {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    throw fail(`${where} must be a list of 1 to ${max}`);
  }
  const out: T[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i)) throw fail(`${where} has a hole at ${i}`);
    out.push(item(value[i], `${where}[${i}]`));
  }
  return out;
}

function checkUnique(names: string[], where: string, fail: Fail): void {
  if (new Set(names).size !== names.length) throw fail(`${where}: a name appears twice`);
}

function checkInteger(value: unknown, min: number, max: number, where: string, fail: Fail): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw fail(`${where} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function checkGeoComponent(object: Record<string, JsonValue>, name: string, where: string, fail: Fail): KeyComponent {
  exactKeys(object, ['name', 'type', 'scheme', 'bits', 'lat', 'lng'], [], where, fail);
  if (object.scheme !== GEO_SCHEME) throw fail(`${where}.scheme must be "${GEO_SCHEME}"`);
  const problem = geoBitsProblem(object.bits);
  if (problem !== null) throw fail(`${where}.bits must be ${problem}`);
  const bits = object.bits as number;
  const lat = checkName(object.lat, `${where}.lat`, fail);
  const lng = checkName(object.lng, `${where}.lng`, fail);
  if (lat === lng) throw fail(`${where}: lat and lng must be two different names`);
  return { name, type: 'geo' as const, scheme: GEO_SCHEME, bits, lat, lng };
}

function checkKeyComponent(value: unknown, where: string, fail: Fail): KeyComponent {
  if (!isObject(value)) throw fail(`${where} must be an object`);
  const name = checkName(value.name, `${where}.name`, fail);
  const type = value.type;
  if (type === 'geo') return checkGeoComponent(value, name, where, fail);
  if (type === 'bytes') {
    exactKeys(value, ['name', 'type', 'width'], [], where, fail);
    return { name, type, width: checkInteger(value.width, 1, MAX_KEY_WIDTH, `${where}.width`, fail) };
  }
  exactKeys(value, ['name', 'type'], [], where, fail);
  if (type === 'string' || type === 'hash64' || type === 'u64' || type === 'i64' || type === 'u32')
    return { name, type };
  throw fail(`${where}.type is not a key type`);
}

/** Bytes of a fixed-width component, or 0 for a variable one (`string`). */
export function componentWidth(component: KeyComponent): number {
  if (component.type === 'string') return 0;
  if (component.type === 'u32') return 4;
  return component.type === 'bytes' ? component.width : 8;
}

/** The header's key width: the sum of the component widths when all are fixed, else 0. */
export function keyWidth(key: KeyComponent[]): number {
  const widths = key.map(componentWidth);
  return widths.includes(0) ? 0 : widths.reduce((a, b) => a + b, 0);
}

const KEY_COLUMN_TYPES: Record<Exclude<KeyComponent['type'], 'geo' | 'bytes'>, ColumnType[]> = {
  string: ['string', 'date'],
  hash64: ['string'],
  u64: ['int'],
  i64: ['int'],
  u32: ['int'],
};

function columnOf(columns: Column[], name: string, where: string, fail: Fail): Column {
  const column = columns.find((c) => c.name === name);
  if (column === undefined) throw fail(`${where}: "${name}" is not a column`);
  return column;
}

function checkKeyAgainstColumns(key: KeyComponent[], columns: Column[], fail: Fail): void {
  key.forEach((component, i) => {
    const where = `meta.key[${i}]`;
    if (component.type === 'bytes') throw fail(`${where}: a bytes key needs the bytes payload`);
    if (component.type === 'geo') {
      if (columns.some((c) => c.name === component.name)) throw fail(`${where}: a geo cell name is a column name`);
      for (const part of [component.lat, component.lng]) {
        if (columnOf(columns, part, where, fail).type !== 'decimal') throw fail(`${where}: "${part}" is not decimal`);
      }
      return;
    }
    const column = columnOf(columns, component.name, where, fail);
    if (!KEY_COLUMN_TYPES[component.type].includes(column.type)) {
      throw fail(`${where}: a ${component.type} key cannot come from a ${column.type} column`);
    }
  });
}

const PRIMARY_KEY_TYPES: ColumnType[] = ['string', 'date', 'int'];

function checkPrimaryKey(value: unknown, columns: Column[], fail: Fail): string[] {
  const names = checkList(value, MAX_KEY_COMPONENTS, 'meta.primaryKey', fail, (v, w) => checkName(v, w, fail));
  checkUnique(names, 'meta.primaryKey', fail);
  for (const name of names) {
    const column = columnOf(columns, name, 'meta.primaryKey', fail);
    if (!PRIMARY_KEY_TYPES.includes(column.type)) throw fail(`meta.primaryKey: "${name}" must be string, date or int`);
  }
  return names;
}

function checkRowShape(object: Record<string, JsonValue>, payload: PayloadKind, key: KeyComponent[], fail: Fail) {
  const isRow = payload !== 'bytes';
  if (isRow !== 'columns' in object) throw fail('meta.columns is required with row payloads and only with them');
  const isGroup = payload === 'row-json-group/1';
  if (isGroup !== 'primaryKey' in object) throw fail('meta.primaryKey is required with groups and only with them');
  if (!isRow) return {};
  const columns = checkList(object.columns, MAX_COLUMNS, 'meta.columns', fail, (v, w) => checkColumn(v, w, fail));
  checkUnique(
    columns.map((c) => c.name),
    'meta.columns',
    fail,
  );
  checkKeyAgainstColumns(key, columns, fail);
  return isGroup ? { columns, primaryKey: checkPrimaryKey(object.primaryKey, columns, fail) } : { columns };
}

function checkTagAndWriter(object: Record<string, JsonValue>, fail: Fail): { tag: string; writer: string } {
  if (typeof object.tag !== 'string' || !TAG.test(object.tag)) throw fail('meta.tag must match [a-z0-9./-], 1 to 64');
  if (typeof object.writer !== 'string' || !WRITER.test(object.writer)) {
    throw fail('meta.writer must be a profile name such as "fwix-writer/1"');
  }
  return { tag: object.tag, writer: object.writer };
}

/** Checks a key spec on its own (as `encodeKey` takes it): dense, 1 to 8 components, names, widths. */
export function checkKeySpec(value: unknown, fail: Fail): KeyComponent[] {
  const key = checkList(value, MAX_KEY_COMPONENTS, 'key', fail, (v, w) => checkKeyComponent(v, w, fail));
  checkUnique(
    key.map((c) => c.name),
    'key',
    fail,
  );
  if (keyWidth(key) > MAX_KEY_WIDTH) throw fail(`key: a fixed-width key is wider than ${MAX_KEY_WIDTH} bytes`);
  return key;
}

/** Checks a parsed meta value; `fail` makes the error (a damaged file for readers, bad input for writers). */
export function checkMeta(value: unknown, fail: Fail): Meta {
  const required = ['format', 'key', 'payload', 'tag', 'writer'];
  const object = exactKeys(value, required, ['columns', 'primaryKey'], 'meta', fail);
  if (object.format !== FORMAT_NAME) throw fail(`meta.format must be "${FORMAT_NAME}"`);
  if (!PAYLOAD_KINDS.includes(object.payload as PayloadKind)) throw fail('meta.payload is not a payload kind');
  const payload = object.payload as PayloadKind;
  const key = checkList(object.key, MAX_KEY_COMPONENTS, 'meta.key', fail, (v, w) => checkKeyComponent(v, w, fail));
  checkUnique(
    key.map((c) => c.name),
    'meta.key',
    fail,
  );
  if (keyWidth(key) > MAX_KEY_WIDTH) throw fail(`meta.key: a fixed-width key is wider than ${MAX_KEY_WIDTH} bytes`);
  const rows = checkRowShape(object, payload, key, fail);
  return { format: FORMAT_NAME, key, payload, ...rows, ...checkTagAndWriter(object, fail) };
}

/** The canonical bytes of a meta value as the writer stores them. */
export function metaBytes(meta: Meta): Uint8Array {
  return canonicalJsonBytes(meta);
}
