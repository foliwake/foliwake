// The typed table `sheet-table/1` of one Sheet tab (docs/contracts/structured-content.md §5.6): what a source plugin
// returns from `readTable`, checked strictly and serialized once, so the engine keeps it as the bytes of one read.
// Anything that is not exactly this shape is refused as damaged, never read as a short table.
import { TabularError } from '../errors.js';

export const SHEET_TABLE_SCHEMA = 'sheet-table/1';

/**
 * One cell as the Sheets API gives it: its effective value (a formula's calculated value), typed. `number` keeps the
 * displayed text, which the text rules read (§5.6); `date` and `datetime` are serial numbers of a cell with a date or
 * a date-time number format; `error` is a formula error such as `#REF!`. An empty cell is null.
 */
export type SheetCell =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number; text: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'date'; value: number }
  | { kind: 'datetime'; value: number }
  | { kind: 'error' };

export interface SheetTable {
  schema: typeof SHEET_TABLE_SCHEMA;
  /** The tab's name. */
  tab: string;
  /** The spreadsheet's time zone (CLDR, `Europe/Berlin`). */
  timeZone: string;
  /** The grid's row and column counts: its physical size, data or not. */
  rows: number;
  columns: number;
  /** Row 1: one text per column of the grid ("" for an empty cell). */
  headers: string[];
  /** The columns read (0-based, ascending): their cells of rows 2 onwards; a cell past the end of `cells` is empty. */
  data: { column: number; cells: (SheetCell | null)[] }[];
}

const TEXT_CHARS = 50_000;
/** A CLDR zone name (`Europe/Berlin`, `Etc/GMT+7`), or Google's custom fixed offset (`GMT-07:00`). */
const ZONE = /^(?:[A-Za-z][A-Za-z0-9_+\-/]{0,63}|GMT[+-]\d{2}:\d{2})$/;
const MAX_GRID = 10_000_000;

function damaged(why: string): TabularError {
  return new TabularError('INPUT_INVALID', `the typed table of the Sheet is damaged: ${why}`);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, max = TEXT_CHARS): value is string => typeof value === 'string' && value.length <= max;
const isCount = (value: unknown, min: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= MAX_GRID;

function hasExactly(value: Record<string, unknown>, members: readonly string[]): boolean {
  const names = Object.keys(value);
  return names.length === members.length && members.every((m) => Object.hasOwn(value, m));
}

/** One cell checked and copied, members in their fixed order. */
function cellOf(value: unknown): SheetCell | null {
  if (value === null) return null;
  if (!isRecord(value)) throw damaged('a cell is not an object');
  const { kind } = value;
  if (kind === 'error' && hasExactly(value, ['kind'])) return { kind };
  if (kind === 'string' && hasExactly(value, ['kind', 'value']) && isText(value.value))
    return { kind, value: value.value };
  if (kind === 'bool' && hasExactly(value, ['kind', 'value']) && typeof value.value === 'boolean') {
    return { kind, value: value.value };
  }
  const finite = typeof value.value === 'number' && Number.isFinite(value.value);
  if ((kind === 'date' || kind === 'datetime') && hasExactly(value, ['kind', 'value']) && finite) {
    return { kind, value: value.value as number };
  }
  if (kind === 'number' && hasExactly(value, ['kind', 'value', 'text']) && finite && isText(value.text, 1_000)) {
    return { kind, value: value.value as number, text: value.text };
  }
  throw damaged('a cell is not one of string, number, bool, date, datetime or error');
}

function dataOf(value: unknown, width: number, height: number): SheetTable['data'] {
  if (!Array.isArray(value)) throw damaged('"data" is not a list');
  let last = -1;
  return value.map((entry) => {
    if (!isRecord(entry) || !hasExactly(entry, ['column', 'cells'])) throw damaged('a column is not { column, cells }');
    const { column, cells } = entry;
    if (!Number.isSafeInteger(column) || (column as number) <= last || (column as number) >= width) {
      throw damaged('the columns read are not distinct, ascending columns of the header row');
    }
    last = column as number;
    if (!Array.isArray(cells) || cells.length > height - 1) throw damaged('a column has more cells than the grid');
    return { column: column as number, cells: cells.map(cellOf) };
  });
}

/** A typed table checked against its shape; anything else is INPUT_INVALID. */
export function checkSheetTable(value: unknown): SheetTable {
  const members = ['schema', 'tab', 'timeZone', 'rows', 'columns', 'headers', 'data'];
  if (!isRecord(value) || !hasExactly(value, members) || value.schema !== SHEET_TABLE_SCHEMA) {
    throw damaged(`not a ${SHEET_TABLE_SCHEMA} object`);
  }
  const { tab, timeZone, rows, columns, headers } = value;
  if (!isText(tab, 100) || tab === '') throw damaged('"tab" is not a tab name');
  if (!isText(timeZone) || !ZONE.test(timeZone)) throw damaged('"timeZone" is not a time zone name');
  if (!isCount(rows, 1) || !isCount(columns, 1)) throw damaged('"rows" and "columns" are not the grid size');
  if (!Array.isArray(headers) || headers.length > columns || !headers.every((h) => isText(h))) {
    throw damaged('"headers" are not the texts of the header row');
  }
  const data = dataOf(value.data, headers.length, rows);
  return { schema: SHEET_TABLE_SCHEMA, tab, timeZone, rows, columns, headers: [...headers], data };
}

/** The bytes of a checked typed table: UTF-8 JSON with members in the order of SheetTable. */
export function sheetTableBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(checkSheetTable(value)));
}

/** The typed table of `text` (its JSON), checked. */
export function parseSheetTable(text: string): SheetTable {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw damaged('not JSON');
  }
  return checkSheetTable(value);
}

/** The cell of data row `row` (0: the row below the header) of a column's cells; past the end, empty. */
export function sheetCellAt(cells: readonly (SheetCell | null)[], row: number): SheetCell | null {
  return row < cells.length ? cells[row]! : null;
}
