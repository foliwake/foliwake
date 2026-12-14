// The public-projection policy (design §3), the one module the CLI and the plugin both call. It runs on the
// dataset document before any row is read:
//   P1 every exported column is authorized (key parts, geo inputs, rename sources, payload columns);
//   P2 publicness is stated (checked in dataset.ts; applied to each row by the projector);
//   P3 a json column is projected to its paths or acknowledged whole (dataset.ts);
//   P4 names that look personal are refused unless acknowledged;
//   P5 opaque payloads: not built from rows in v1 (dataset.ts refuses them);
//   P8 the schema digest must be the accepted one (schema.ts).
// P6 (secrets) and P7 (no values in output) apply to rows: projector.ts and every message of this package.
import {
  checkMeta,
  FORMAT_NAME,
  type KeyComponent,
  MAX_META_BYTES,
  metaBytes,
  type MetaInput,
  WRITER_PROFILE,
} from '@foliwake/indexed-file';

import type { ColumnType, Dataset, DatasetColumn, DatasetFile, KeyAs, KeyPart } from './dataset.js';
import { configInvalid } from './errors.js';
import { LIMITS } from './limits.js';
import { decodeSegment } from './normalize.js';
import { looksPersonal } from './personal.js';

/** What one file of a dataset exports, after the policy: its columns and the meta its writer uses. */
export interface FilePlan {
  dataset: Dataset;
  file: DatasetFile;
  /** Exported columns, in document order. */
  columns: DatasetColumn[];
  meta: MetaInput;
}

const KEY_TYPES: Record<KeyAs, ColumnType[]> = {
  string: ['string', 'date'],
  hash64: ['string'],
  u64: ['int'],
  i64: ['int'],
  u32: ['int'],
};

function columnAt(dataset: Dataset, name: string, path: string): DatasetColumn {
  const column = dataset.columns.find((c) => c.name === name);
  if (column === undefined) throw configInvalid(path, `"${name}" is not an authorized column (P1)`);
  return column;
}

function exportedColumns(dataset: Dataset, file: DatasetFile, path: string): DatasetColumn[] {
  if (file.columns === null) return dataset.columns.filter((c) => c.type !== 'markdown');
  const listed = new Set(file.columns.map((name) => columnAt(dataset, name, `${path}.columns`).name));
  const columns = dataset.columns.filter((c) => listed.has(c.name));
  if (columns.some((c) => c.type === 'markdown'))
    throw configInvalid(`${path}.columns`, 'a markdown column is for pages only');
  return columns;
}

/** A column the file exports. One the dataset does not authorize is a P1 refusal; one the file leaves out too. */
function inFile(dataset: Dataset, columns: DatasetColumn[], name: string, path: string): DatasetColumn {
  const column = columns.find((c) => c.name === name);
  if (column !== undefined) return column;
  columnAt(dataset, name, path);
  throw configInvalid(path, `"${name}" is not a column of this file (a key part must be)`);
}

function defaultKeyAs(column: DatasetColumn, path: string): KeyAs {
  if (column.type === 'string' || column.type === 'date') return 'string';
  if (column.type === 'int') return 'i64';
  throw configInvalid(path, `a ${column.type} column cannot be a key part`);
}

function keyComponent(dataset: Dataset, part: KeyPart, columns: DatasetColumn[], path: string): KeyComponent {
  if (part.kind === 'geo') {
    if (columns.some((c) => c.name === part.name))
      throw configInvalid(path, `the geo cell name "${part.name}" is a column`);
    for (const name of [part.lat, part.lng]) {
      if (inFile(dataset, columns, name, path).type !== 'decimal')
        throw configInvalid(path, `geo input "${name}" must be decimal`);
    }
    return { name: part.name, type: 'geo', scheme: 'geohash-bits/1', bits: part.bits, lat: part.lat, lng: part.lng };
  }
  const column = inFile(dataset, columns, part.column, path);
  const as = part.as ?? defaultKeyAs(column, path);
  if (!KEY_TYPES[as].includes(column.type))
    throw configInvalid(path, `a ${as} key part cannot come from ${column.type}`);
  return { name: column.name, type: as };
}

function checkPrimaryKey(dataset: Dataset, file: DatasetFile, columns: DatasetColumn[], path: string): void {
  for (const name of file.primaryKey ?? []) {
    const type = inFile(dataset, columns, name, `${path}.primaryKey`).type;
    if (type !== 'string' && type !== 'date' && type !== 'int') {
      throw configInvalid(`${path}.primaryKey`, `"${name}" must be string, date or int`);
    }
  }
}

function planFile(dataset: Dataset, file: DatasetFile, path: string): FilePlan {
  const columns = exportedColumns(dataset, file, path);
  const key = file.key.map((part, i) => keyComponent(dataset, part, columns, `${path}.key[${i}]`));
  checkPrimaryKey(dataset, file, columns, path);
  const metaColumns = columns.map((c) => ({ name: c.name, type: c.type as Exclude<ColumnType, 'markdown'> }));
  const meta: MetaInput = { key, payload: file.payload, columns: metaColumns, tag: file.tag };
  if (file.primaryKey !== null) meta.primaryKey = file.primaryKey;
  checkFormatMeta(meta, path);
  return { dataset, file, columns, meta };
}

/** The meta must be one the format accepts (names, key widths, geo inputs, size), before any row is read. */
function checkFormatMeta(meta: MetaInput, path: string): void {
  const full = { ...meta, format: FORMAT_NAME, writer: WRITER_PROFILE };
  const checked = checkMeta(full, (message) => configInvalid(path, `the file's meta: ${message}`));
  if (metaBytes(checked).length > MAX_META_BYTES)
    throw configInvalid(path, `the file's meta is over ${MAX_META_BYTES} bytes`);
}

function checkAuthorizedCount(dataset: Dataset, path: string): void {
  const count = dataset.columns.reduce((n, c) => n + (c.paths?.length ?? 1), 0);
  if (count > LIMITS.authorizedColumns) {
    throw configInvalid(
      `${path}.columns`,
      `${count} authorized columns and JSON paths, at most ${LIMITS.authorizedColumns}`,
    );
  }
}

/** Every name the P4 check reads: source names, exported names, JSON path segments, geo cell names. */
function checkedNames(dataset: Dataset): { name: string; where: string }[] {
  const names: { name: string; where: string }[] = [];
  dataset.columns.forEach((c, i) => {
    const where = `columns[${i}]`;
    names.push({ name: c.from, where }, { name: c.name, where });
    for (const pointer of c.paths ?? []) {
      for (const segment of pointer.split('/').slice(1)) names.push({ name: decodeSegment(segment), where });
    }
  });
  for (const file of dataset.files) {
    for (const part of file.key)
      if (part.kind === 'geo') names.push({ name: part.name, where: `files "${file.name}"` });
  }
  return names;
}

function checkPersonalNames(dataset: Dataset, path: string): void {
  const acknowledged = new Set(dataset.acknowledgePersonal);
  for (const { name, where } of checkedNames(dataset)) {
    if (!looksPersonal(name) || acknowledged.has(name)) continue;
    throw configInvalid(
      `${path}.${where}`,
      `"${name}" looks like personal data (P4); export it only by listing it ` +
        'in acknowledgePersonal. This check warns against accidents; it cannot show that data is free of personal data',
    );
  }
}

/** Applies P1, P3 and P4 to a dataset and returns the plan of every file. Nothing here reads a row. */
export function planDataset(dataset: Dataset, path = `datasets "${dataset.name}"`): FilePlan[] {
  checkAuthorizedCount(dataset, path);
  for (const name of dataset.key ?? []) columnAt(dataset, name, `${path}.key`);
  checkPersonalNames(dataset, path);
  return dataset.files.map((file) => planFile(dataset, file, `${path}.files "${file.name}"`));
}
