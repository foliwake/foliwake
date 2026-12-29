// Raw tables of table files (docs/contracts/structured-content.md §5.4): a CSV, JSON or JSONL file read into the
// private form a snapshot keeps. Only the requested columns are read (P1): every other cell is skipped while the file
// is parsed and never stored. A cell keeps its source text, so `derive` sees numbers as written. A refusal names the
// file's row and the rule, never a cell value (P7).
import { CsvParser } from '../csv.js';
import { TabularError } from '../errors.js';
import { JsonlParser } from '../jsonl.js';
import { JsonNumber, JsonTextProblem, parseJsonKeepingNumbers, scanJsonText } from '../json-text.js';
import { LIMITS } from '../limits.js';
import { decodeSegment } from '../normalize.js';
import { bytesDigest, type Digest } from './records.js';
import { arrayElements, JsonArrayProblem } from './json-array.js';
import { LANGUAGE } from './names.js';
import { CHECKPOINT_ROWS, RowSink } from './row-sink.js';
import { readSheetTable } from './sheet-table.js';

export { CHECKPOINT_ROWS };

export const TABLE_SCHEMA = 'collection-table/1';

/** `sheet`: a Sheet tab, read through its source's plugin as a typed table (sheet-table.ts), never a file. */
export const TABLE_FORMATS = ['csv', 'json', 'jsonl', 'sheet'] as const;
export type TableFormat = (typeof TABLE_FORMATS)[number];

/** One column a collection reads: a header text or a JSON member name or pointer, and whether it is localized. */
export interface ColumnRequest {
  column: string;
  localized: boolean;
  optional?: boolean;
}

/** One data row: its number in the file and one cell per read column, `null` when it has no value there. */
export interface RawRow {
  /** CSV: record number or requested physical line. JSON: item number. JSONL: line number. All 1-based. */
  at: number;
  cells: (string | null)[];
}

/**
 * The private form of a table file. `columns` are the concrete columns read: CSV header texts (`Title.en` for a
 * localized `Title`), or JSON member names and pointers. A CSV cell is its text; a JSON cell is the JSON text of the
 * value, numbers as written.
 */
export interface RawTable {
  schema: typeof TABLE_SCHEMA;
  format: TableFormat;
  /** CSV and Sheets: every header text, read or not (their data never is); JSON and JSONL: null. */
  headers: string[] | null;
  columns: string[];
  rows: RawRow[];
  /** Sheets only: the spreadsheet's time zone (CLDR), in which its date-time serial numbers are wall-clock times. */
  timeZone?: string;
}

export interface TableLimits {
  /** Bytes of the file. */
  maxBytes: number;
  /** Data rows of the file. */
  maxRows: number;
  /** Bytes of the raw table's canonical JSON: what the snapshot keeps. */
  maxTableBytes: number;
  /** Sheets: grid rows × columns read; absent: SHEET_CELLS. */
  maxCells?: number;
}

/** How a read can be stopped: the signal is checked every `CHECKPOINT_ROWS` rows (structured-content.md §5.4). */
export interface WorkOptions {
  /** Use the first physical line of each CSV record when pointing authors to the original file. */
  physicalLines?: boolean;
  signal?: AbortSignal;
}

/** Text is fed to the parsers in pieces of this many UTF-16 units, so records are handled as they complete. */
const PIECE = 65_536;

/** 20 MiB in and kept, 200 000 rows: the input bounds of a collection (structured-content.md §7). */
export const TABLE_LIMITS: TableLimits = {
  maxBytes: 20 * 1_048_576,
  maxRows: 200_000,
  maxTableBytes: 20 * 1_048_576,
};

/** The format of a table file by its extension (lowercase), or null. */
export function tableFormatOf(path: string): TableFormat | null {
  const match = /\.(csv|json|jsonl)$/i.exec(path);
  return match === null ? null : (match[1]!.toLowerCase() as TableFormat);
}

function tooLarge(message: string): TabularError {
  return new TabularError('COLLECTION_TOO_LARGE', message);
}

function headerProblem(message: string): TabularError {
  return new TabularError('COLLECTION_HEADER', message);
}

function inputInvalid(message: string): TabularError {
  return new TabularError('INPUT_INVALID', message);
}

/** Decodes UTF-8 strictly: a file that is not UTF-8 is refused, never repaired. */
function utf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw inputInvalid('the file is not UTF-8 text');
  }
}

// ---- CSV

/** The header texts a localized column reads: `<column>.<language>`, in header order. */
function localizedHeaders(headers: readonly string[], column: string): string[] {
  const prefix = `${column}.`;
  return headers.filter((h) => h.startsWith(prefix) && LANGUAGE.test(h.slice(prefix.length)));
}

/** Each requested header must occur exactly once; a localized one in at least one language. */
function csvColumns(headers: readonly string[], requests: readonly ColumnRequest[]): string[] {
  const read = new Set<string>();
  for (const request of requests) {
    const names = request.localized ? localizedHeaders(headers, request.column) : [request.column];
    if (names.length === 0) throw headerProblem(`no column "${request.column}.<language>" in the header row`);
    for (const name of names) {
      const count = headers.filter((h) => h === name).length;
      if (count === 0 && request.optional) continue;
      if (count === 0) throw headerProblem(`no column "${name}" in the header row`);
      if (count > 1) throw headerProblem(`the header row has the column "${name}" ${count} times`);
      read.add(name);
    }
  }
  return headers.filter((h) => read.has(h));
}

function isBlankRecord(record: readonly string[]): boolean {
  return record.length === 1 && record[0] === '';
}

/** The pieces of a text, in order, so a parser hands over records while the file is read. */
function* piecesOf(text: string): Generator<string> {
  for (let start = 0; start < text.length; start += PIECE) yield text.slice(start, start + PIECE);
}

class CsvTable {
  private headers: string[] | null = null;
  private indexes: number[] = [];
  private columns: string[] = [];
  private record = 0;
  private line = 1;

  constructor(
    private readonly requests: readonly ColumnRequest[],
    private readonly sink: RowSink,
    private readonly physicalLines: boolean,
  ) {}

  take(records: string[][]): void {
    for (const record of records) this.takeOne(record);
  }

  private takeOne(record: string[]): void {
    this.record += 1;
    const at = this.physicalLines ? this.line : this.record;
    if (this.physicalLines) {
      this.line += 1;
      for (const field of record) {
        for (let i = field.indexOf('\n'); i !== -1; i = field.indexOf('\n', i + 1)) this.line += 1;
      }
    }
    if (this.headers === null) return this.takeHeader(record);
    if (isBlankRecord(record)) return;
    if (record.length !== this.headers.length) {
      throw inputInvalid(`row ${at} has ${record.length} fields, the header row has ${this.headers.length}`);
    }
    this.sink.add({ at, cells: this.indexes.map((i) => record[i]!) });
  }

  private takeHeader(record: string[]): void {
    this.headers = record;
    this.columns = csvColumns(record, this.requests);
    this.indexes = this.columns.map((name) => record.indexOf(name));
    this.sink.charge([record, this.columns]);
  }

  table(): RawTable {
    if (this.headers === null) throw inputInvalid('the file has no header row');
    const { headers, columns } = this;
    return { schema: TABLE_SCHEMA, format: 'csv', headers, columns, rows: this.sink.rows };
  }
}

function readCsv(text: string, requests: readonly ColumnRequest[], sink: RowSink, physical: boolean): RawTable {
  const parser = new CsvParser(',', physical);
  const table = new CsvTable(requests, sink, physical);
  for (const piece of piecesOf(text)) table.take(parser.push(piece));
  table.take(parser.end());
  return table.table();
}

// ---- JSON and JSONL

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof JsonNumber);
}

/** The JSON text of a value as the source wrote it: numbers as written, members in source order. */
function sourceText(value: unknown): string {
  if (value instanceof JsonNumber) return value.source;
  if (Array.isArray(value)) return `[${value.map(sourceText).join(',')}]`;
  if (isObject(value)) {
    const members = Object.keys(value).map((name) => `${JSON.stringify(name)}:${sourceText(value[name])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The value a column names in one object: a member name, or a JSON pointer (`/a/b`) of object members. */
function valueAt(object: Record<string, unknown>, column: string): unknown {
  if (!column.startsWith('/')) return Object.hasOwn(object, column) ? object[column] : undefined;
  let node: unknown = object;
  for (const segment of column.split('/').slice(1).map(decodeSegment)) {
    if (!isObject(node) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

function jsonCell(object: Record<string, unknown>, column: string): string | null {
  const value = valueAt(object, column);
  return value === undefined || value === null ? null : sourceText(value);
}

function jsonRow(item: unknown, at: number, columns: readonly string[], what: string): RawRow {
  if (!isObject(item)) throw inputInvalid(`${what} ${at} is not an object`);
  return { at, cells: columns.map((column) => jsonCell(item, column)) };
}

function jsonColumns(requests: readonly ColumnRequest[]): string[] {
  return [...new Set(requests.map((r) => r.column))].sort();
}

/** One element of a JSON table, checked and parsed on its own (depth, a member name twice, numbers as written). */
function jsonElement(text: string, at: number): unknown {
  try {
    scanJsonText(text, { maxDepth: LIMITS.jsonDepth + 1 });
    return parseJsonKeepingNumbers(text);
  } catch (error) {
    const why = error instanceof JsonTextProblem ? error.message : 'not JSON';
    throw inputInvalid(`item ${at} is not valid JSON: ${why}`);
  }
}

/**
 * A JSON file: an array of objects, one per row. Elements are found, parsed and projected one at a time: the row
 * limit and cancellation apply while the array is traversed (json-array.ts).
 */
function readJson(text: string, requests: readonly ColumnRequest[], sink: RowSink): RawTable {
  const columns = jsonColumns(requests);
  sink.charge(columns);
  let at = 0;
  try {
    for (const element of arrayElements(text)) {
      sink.checkRoom((at += 1));
      sink.add(jsonRow(jsonElement(element, at), at, columns, 'item'));
    }
  } catch (error) {
    if (error instanceof JsonArrayProblem) throw inputInvalid(`the file is not a JSON array: ${error.message}`);
    throw error;
  }
  return { schema: TABLE_SCHEMA, format: 'json', headers: null, columns, rows: sink.rows };
}

/** A JSONL file: one object per line, each handled as its line completes. */
function readJsonl(text: string, requests: readonly ColumnRequest[], sink: RowSink): RawTable {
  const parser = new JsonlParser();
  const columns = jsonColumns(requests);
  sink.charge(columns);
  let line = 0;
  const take = (objects: Record<string, unknown>[]) => {
    for (const object of objects) sink.add(jsonRow(object, (line += 1), columns, 'line'));
  };
  for (const piece of piecesOf(text)) take(parser.push(piece));
  take(parser.end());
  return { schema: TABLE_SCHEMA, format: 'jsonl', headers: null, columns, rows: sink.rows };
}

// ---- the whole file

function parseTable(
  text: string,
  format: TableFormat,
  requests: readonly ColumnRequest[],
  sink: RowSink,
  physicalLines: boolean,
) {
  if (format === 'csv') return readCsv(text, requests, sink, physicalLines);
  if (format === 'json') return readJson(text, requests, sink);
  if (format === 'sheet') return readSheetTable(text, requests, sink);
  return readJsonl(text, requests, sink);
}

/**
 * Reads a table file into its raw table: only `requests` are read. Refuses a file over its limits
 * (COLLECTION_TOO_LARGE), a requested CSV header that is missing or occurs twice (COLLECTION_HEADER), and a file that
 * is not a table of its format (INPUT_INVALID).
 */
export function readTable(
  bytes: Uint8Array,
  format: TableFormat,
  requests: readonly ColumnRequest[],
  limits: TableLimits = TABLE_LIMITS,
  options: WorkOptions = {},
): RawTable {
  if (bytes.byteLength > limits.maxBytes) throw tooLarge(`the file has more than ${limits.maxBytes} bytes`);
  options.signal?.throwIfAborted();
  const sink = new RowSink(limits, options.signal);
  const table = parseTable(utf8(bytes), format, requests, sink, options.physicalLines === true);
  const kept = tableBytes(table).byteLength;
  if (kept > limits.maxTableBytes) {
    throw tooLarge(`the columns read hold ${kept} bytes, more than ${limits.maxTableBytes}`);
  }
  return table;
}

/**
 * The stored bytes of a raw table: UTF-8 JSON with members in the order of `RawTable`. Not canonical JSON: a cell
 * holds the source's text as it is, also text that is not NFC, which `derive` normalizes (§5.4).
 */
export function tableBytes(table: RawTable): Uint8Array {
  const { schema, format, headers, columns, rows } = table;
  // The time zone only for a Sheet: the bytes of every other table stay as they were.
  const zone = format === 'sheet' ? { timeZone: table.timeZone } : {};
  const ordered = { schema, format, ...zone, headers, columns, rows: rows.map(({ at, cells }) => ({ at, cells })) };
  return new TextEncoder().encode(JSON.stringify(ordered));
}

/** The digest of a raw table: SHA-256 of its stored bytes. A derivation record names it. */
export function tableDigest(table: RawTable): Digest {
  return bytesDigest(tableBytes(table));
}

const isText = (value: unknown): value is string => typeof value === 'string';
const isCell = (value: unknown): value is string | null => value === null || isText(value);

function isRow(value: unknown, width: number): value is RawRow {
  if (!isObject(value) || !Number.isSafeInteger(value.at) || (value.at as number) < 1) return false;
  return Array.isArray(value.cells) && value.cells.length === width && value.cells.every(isCell);
}

/** A stored raw table read back; anything else is refused (a damaged snapshot is never read as a short table). */
export function parseRawTable(bytes: Uint8Array): RawTable {
  const damaged = () => inputInvalid('a stored raw table is damaged');
  let value: unknown;
  try {
    value = JSON.parse(utf8(bytes));
  } catch {
    throw damaged();
  }
  if (!isObject(value) || value.schema !== TABLE_SCHEMA) throw damaged();
  const { format, headers, columns, rows } = value;
  if (!TABLE_FORMATS.includes(format as TableFormat)) throw damaged();
  if (!(headers === null || (Array.isArray(headers) && headers.every(isText)))) throw damaged();
  if (!Array.isArray(columns) || !columns.every(isText)) throw damaged();
  if (!Array.isArray(rows) || !rows.every((row) => isRow(row, columns.length))) throw damaged();
  const table: RawTable = { schema: TABLE_SCHEMA, format: format as TableFormat, headers, columns, rows };
  if (format !== 'sheet') {
    if (value.timeZone !== undefined) throw damaged();
    return table;
  }
  if (!isText(value.timeZone) || headers === null) throw damaged();
  return { ...table, timeZone: value.timeZone };
}
