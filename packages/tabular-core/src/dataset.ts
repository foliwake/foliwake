// The dataset document `tabular-dataset/1` (design §2.1, §3): one JSON text read by the CLI (and later by the
// `tabular` plugin). Strict: unknown keys, wrong types and missing parts are SOURCE_CONFIG_INVALID with the JSON
// path. This module checks the shape; policy.ts checks what may be exported.
import { nameProblem } from '@foliwake/indexed-file';

import { configInvalid } from './errors.js';
import { JsonNumber, JsonTextProblem, parseJsonKeepingNumbers, scanJsonText } from './json-text.js';
import { LIMITS } from './limits.js';

export const COLUMN_TYPES = ['string', 'int', 'decimal', 'bool', 'date', 'datetime', 'json', 'markdown'] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export interface DatasetColumn {
  /** The exported name. */
  name: string;
  type: ColumnType;
  /** The source column it is read from (the name when not renamed). */
  from: string;
  required: boolean;
  /** `json` only: the JSON pointers that are kept, or null when the whole value is acknowledged public. */
  paths: string[] | null;
}

export type KeyAs = 'string' | 'hash64' | 'u64' | 'i64' | 'u32';

export type KeyPart =
  /** `as` null: the default of the column's type (`string` and `date` as string, `int` as i64). */
  | { kind: 'column'; column: string; as: KeyAs | null }
  | { kind: 'geo'; name: string; lat: string; lng: string; bits: number };

export type RowPayload = 'row-json/1' | 'row-json-group/1';

export interface DatasetFile {
  name: string;
  key: KeyPart[];
  tag: string;
  payload: RowPayload;
  primaryKey: string[] | null;
  /** Exported column names as the document lists them; null = every column that is not markdown. */
  columns: string[] | null;
}

/**
 * P2. A predicate compares a source value with a string (CSV text, or a JSON string) or a boolean (a JSON boolean);
 * the acknowledgement names the dataset, which is the resource identity of the rows it covers.
 */
export type Publicness = { kind: 'when'; column: string; equals: string | boolean } | { kind: 'acknowledge' };

export interface FileSourceSpec {
  kind: 'file';
  format: 'csv' | 'jsonl';
  url: string;
}

export interface Dataset {
  name: string;
  from: FileSourceSpec | null;
  key: string[] | null;
  columns: DatasetColumn[];
  public: Publicness;
  acknowledgePersonal: string[];
  acceptedSchema: string | null;
  files: DatasetFile[];
}

export interface DatasetDocument {
  datasets: Dataset[];
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const DATASET_NAME = /^[a-z0-9-]{1,32}$/;
const TAG = /^[a-z0-9][a-z0-9./-]{0,63}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const KEY_AS: KeyAs[] = ['string', 'hash64', 'u64', 'i64', 'u32'];
const DEFAULT_GEO_NAME = 'cell';

function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectAt(value: Json | undefined, path: string, required: string[], optional: string[]): JsonObject {
  if (!isObject(value)) throw configInvalid(path, 'must be an object');
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) throw configInvalid(path, `unknown field "${key}"`);
  }
  for (const key of required) if (!Object.hasOwn(value, key)) throw configInvalid(path, `missing field "${key}"`);
  return value;
}

function listAt(value: Json | undefined, path: string, min: number, max: number): Json[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw configInvalid(path, `must be a list of ${min} to ${max}`);
  }
  return value;
}

function nameAt(value: Json | undefined, path: string): string {
  const problem = nameProblem(value);
  if (problem !== null) throw configInvalid(path, `must be ${problem}`);
  return value as string;
}

function textAt(value: Json | undefined, path: string, pattern: RegExp, rule: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw configInvalid(path, rule);
  return value;
}

function unique(names: string[], path: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) throw configInvalid(path, `"${name}" appears twice`);
    seen.add(name);
  }
}

function jsonPointer(value: Json | undefined, path: string): string {
  if (typeof value !== 'string' || !/^(\/[^/]{1,64}){1,16}$/.test(value)) {
    throw configInvalid(path, 'must be a JSON pointer of object members, such as "/opening/mon"');
  }
  if (/~(?![01])/.test(value)) throw configInvalid(path, 'has a "~" that is not "~0" or "~1"');
  return value;
}

function jsonProjection(object: JsonObject, name: string, path: string): string[] | null {
  const hasPaths = Object.hasOwn(object, 'paths');
  const hasAck = Object.hasOwn(object, 'acknowledgeSubtree');
  if (hasPaths === hasAck)
    throw configInvalid(path, 'a json column needs exactly one of "paths" or "acknowledgeSubtree"');
  if (hasAck) {
    const expected = `all of ${name} is public`;
    if (object.acknowledgeSubtree !== expected)
      throw configInvalid(`${path}.acknowledgeSubtree`, `must be "${expected}"`);
    return null;
  }
  const paths = listAt(object.paths, `${path}.paths`, 1, LIMITS.authorizedColumns);
  const pointers = paths.map((p, i) => jsonPointer(p, `${path}.paths[${i}]`));
  unique(pointers, `${path}.paths`);
  return pointers;
}

function column(value: Json, path: string): DatasetColumn {
  const object = objectAt(value, path, ['name', 'type'], ['from', 'required', 'paths', 'acknowledgeSubtree']);
  const name = nameAt(object.name, `${path}.name`);
  if (!COLUMN_TYPES.includes(object.type as ColumnType)) throw configInvalid(`${path}.type`, 'is not a column type');
  const type = object.type as ColumnType;
  const from = Object.hasOwn(object, 'from') ? nameAt(object.from, `${path}.from`) : name;
  if (Object.hasOwn(object, 'required') && typeof object.required !== 'boolean')
    throw configInvalid(`${path}.required`, 'boolean');
  const isJson = type === 'json';
  if (!isJson && (Object.hasOwn(object, 'paths') || Object.hasOwn(object, 'acknowledgeSubtree'))) {
    throw configInvalid(path, 'only a json column has "paths" or "acknowledgeSubtree"');
  }
  const paths = isJson ? jsonProjection(object, name, path) : null;
  return { name, type, from, required: object.required === true, paths };
}

function publicness(value: Json | undefined, dataset: string, path: string): Publicness {
  if (!isObject(value)) throw configInvalid(path, 'must be {"when": …} or {"acknowledge": …}');
  if (Object.hasOwn(value, 'acknowledge')) {
    objectAt(value, path, ['acknowledge'], []);
    const expected = `every row of ${dataset} is public`;
    if (value.acknowledge !== expected) throw configInvalid(`${path}.acknowledge`, `must be "${expected}"`);
    return { kind: 'acknowledge' };
  }
  objectAt(value, path, ['when'], []);
  const when = objectAt(value.when, `${path}.when`, ['column', 'equals'], []);
  const equals = when.equals;
  // No numbers: a number of the input would be compared after a rounding (write "1" to match CSV text 1).
  if (typeof equals !== 'string' && typeof equals !== 'boolean') {
    throw configInvalid(`${path}.when.equals`, 'must be a string or a boolean');
  }
  return { kind: 'when', column: nameAt(when.column, `${path}.when.column`), equals };
}

function keyPart(value: Json, path: string): KeyPart {
  if (typeof value === 'string') return { kind: 'column', column: nameAt(value, path), as: null };
  if (isObject(value) && Object.hasOwn(value, 'geo')) {
    const object = objectAt(value, path, ['geo', 'bits'], ['name']);
    const [lat, lng] = listAt(object.geo, `${path}.geo`, 2, 2).map((v, i) => nameAt(v, `${path}.geo[${i}]`));
    const bits = object.bits;
    if (typeof bits !== 'number' || !Number.isInteger(bits) || bits < 2 || bits > 60 || bits % 2 !== 0) {
      throw configInvalid(`${path}.bits`, 'must be an even integer from 2 to 60');
    }
    const name = Object.hasOwn(object, 'name') ? nameAt(object.name, `${path}.name`) : DEFAULT_GEO_NAME;
    return { kind: 'geo', name, lat: lat!, lng: lng!, bits };
  }
  const object = objectAt(value, path, ['column'], ['as']);
  const column = nameAt(object.column, `${path}.column`);
  if (!Object.hasOwn(object, 'as')) return { kind: 'column', column, as: null };
  if (!KEY_AS.includes(object.as as KeyAs)) throw configInvalid(`${path}.as`, `must be one of ${KEY_AS.join(', ')}`);
  return { kind: 'column', column, as: object.as as KeyAs };
}

function file(value: Json, path: string): DatasetFile {
  const object = objectAt(value, path, ['name', 'key', 'tag'], ['payload', 'primaryKey', 'columns', 'prepared']);
  const name = textAt(object.name, `${path}.name`, DATASET_NAME, 'must be 1 to 32 of a-z, 0-9, -');
  const payload = Object.hasOwn(object, 'payload') ? object.payload : 'row-json/1';
  if (payload === 'bytes' || Object.hasOwn(object, 'prepared')) {
    throw configInvalid(
      path,
      'a bytes payload is written by an application builder through the writer library, not from rows',
    );
  }
  if (payload !== 'row-json/1' && payload !== 'row-json-group/1') throw configInvalid(`${path}.payload`, 'unknown');
  const key = listAt(object.key, `${path}.key`, 1, 8).map((p, i) => keyPart(p, `${path}.key[${i}]`));
  const isGroup = payload === 'row-json-group/1';
  if (isGroup !== Object.hasOwn(object, 'primaryKey'))
    throw configInvalid(path, 'a group payload needs "primaryKey", and only it');
  const primaryKey = isGroup ? names(object.primaryKey, `${path}.primaryKey`, 8) : null;
  const columns = Object.hasOwn(object, 'columns')
    ? names(object.columns, `${path}.columns`, LIMITS.authorizedColumns)
    : null;
  const tag = textAt(object.tag, `${path}.tag`, TAG, 'must be 1 to 64 of a-z, 0-9, ".", "/", "-"');
  return { name, key, tag, payload, primaryKey, columns };
}

function names(value: Json | undefined, path: string, max: number): string[] {
  const list = listAt(value, path, 1, max).map((v, i) => nameAt(v, `${path}[${i}]`));
  unique(list, path);
  return list;
}

/** An https URL without user name or password (credentials are references, never part of a URL). */
function httpsUrl(value: Json | undefined, path: string): string {
  if (typeof value !== 'string' || value.length > 2048) throw configInvalid(path, 'must be an https URL');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw configInvalid(path, 'must be an https URL');
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.href !== value) {
    throw configInvalid(path, 'must be an https URL, in its normal form, without user name or password');
  }
  return value;
}

function fileSource(value: Json | undefined, path: string): FileSourceSpec {
  const object = objectAt(value, path, ['kind', 'format', 'url'], []);
  if (object.kind !== 'file') throw configInvalid(`${path}.kind`, 'must be "file"');
  if (object.format !== 'csv' && object.format !== 'jsonl') throw configInvalid(`${path}.format`, 'csv or jsonl');
  const url = httpsUrl(object.url, `${path}.url`);
  return { kind: 'file', format: object.format, url };
}

const DATASET_FIELDS = ['from', 'key', 'acknowledgePersonal', 'acceptedSchema', 'pages', 'datasetPage'];

function dataset(value: Json, path: string): Dataset {
  const object = objectAt(value, path, ['name', 'columns', 'public', 'files'], DATASET_FIELDS);
  for (const later of ['pages', 'datasetPage']) {
    if (Object.hasOwn(object, later))
      throw configInvalid(
        `${path}.${later}`,
        'pages from rows are not supported yet (planned with the tabular source plugin)',
      );
  }
  const name = textAt(object.name, `${path}.name`, DATASET_NAME, 'must be 1 to 32 of a-z, 0-9, -');
  const columnsAt = `${path}.columns`;
  const columns = listAt(object.columns, columnsAt, 1, LIMITS.authorizedColumns).map((c, i) =>
    column(c, `${columnsAt}[${i}]`),
  );
  unique(
    columns.map((c) => c.name),
    columnsAt,
  );
  const files = listAt(object.files, `${path}.files`, 1, LIMITS.filesPerDataset).map((f, i) =>
    file(f, `${path}.files[${i}]`),
  );
  const accepted = Object.hasOwn(object, 'acceptedSchema')
    ? textAt(object.acceptedSchema, `${path}.acceptedSchema`, DIGEST, 'sha256:<64 hex>')
    : null;
  return {
    name,
    from: Object.hasOwn(object, 'from') ? fileSource(object.from, `${path}.from`) : null,
    key: Object.hasOwn(object, 'key') ? names(object.key, `${path}.key`, 8) : null,
    columns,
    public: publicness(object.public, name, `${path}.public`),
    acknowledgePersonal: Object.hasOwn(object, 'acknowledgePersonal')
      ? names(object.acknowledgePersonal, `${path}.acknowledgePersonal`, 64)
      : [],
    acceptedSchema: accepted,
    files,
  };
}

/**
 * The document's numbers as written: an integer stays one, anything else (a fraction, an exponent) becomes NaN,
 * which every numeric field refuses, so a geo bit count is never rounded into a valid one.
 */
function wholeNumbers(value: unknown): Json {
  if (value instanceof JsonNumber) return /^-?(0|[1-9][0-9]{0,15})$/.test(value.source) ? Number(value.source) : NaN;
  if (Array.isArray(value)) return value.map(wholeNumbers);
  if (value === null || typeof value !== 'object') return value as Json;
  // Prototype-free: a "__proto__" member is an ordinary (unknown) field, never an inherited one.
  const out = Object.create(null) as Record<string, Json>;
  for (const [key, inner] of Object.entries(value)) out[key] = wholeNumbers(inner);
  return out;
}

/** The document as JSON: a member name twice in one object (at any depth) is refused, not silently replaced. */
function parseJson(text: string): Json {
  try {
    scanJsonText(text);
    return wholeNumbers(parseJsonKeepingNumbers(text));
  } catch (error) {
    if (error instanceof JsonTextProblem) throw configInvalid('document', error.message);
    throw configInvalid('document', 'is not JSON');
  }
}

/** Parses and checks the shape of a dataset document. Policy rules are checked by `planDataset`. */
export function parseDatasetDocument(text: string): DatasetDocument {
  if (Buffer.byteLength(text, 'utf8') > LIMITS.documentBytes) throw configInvalid('document', 'is over 64 KiB');
  const object = objectAt(parseJson(text), 'document', ['datasets'], []);
  const list = listAt(object.datasets, 'datasets', 1, LIMITS.datasetsPerDocument);
  const datasets = list.map((d, i) => dataset(d, `datasets[${i}]`));
  unique(
    datasets.map((d) => d.name),
    'datasets',
  );
  unique(
    datasets.flatMap((d) => d.files.map((f) => f.name)),
    'files',
  );
  return { datasets };
}

/** The dataset and file entry of a file name, or SOURCE_CONFIG_INVALID. */
export function fileEntry(document: DatasetDocument, name: string): { dataset: Dataset; file: DatasetFile } {
  for (const dataset of document.datasets) {
    const found = dataset.files.find((f) => f.name === name);
    if (found !== undefined) return { dataset, file: found };
  }
  throw configInvalid('files', `no file "${name}" in the dataset document`);
}
