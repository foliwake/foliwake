// Answers of `spreadsheets.get` as the Sheets reader uses them (sheets-read.ts): the tabs and the time zone, a tab
// of an answer by its sheetId with its grid size, and the grid data of its ranges. Proto3 JSON leaves out a field
// that has its default (0, an empty list, an empty message), so an absent field is that default; a field that is
// present with another shape is refused as a retryable failure, never read as empty data.
import { isRecord } from './json.js';
import { SourceFailure } from './source-failure.js';

/** One tab as the reader resolves it. */
export interface Tab {
  sheetId: number;
  title: string;
  index: number;
  grid: boolean;
  rows: number;
  columns: number;
}

/** A tab's ID and grid size, as every answer gives them. */
export interface Grid {
  sheetId: number;
  rows: number;
  columns: number;
}

/** A GridData of an answer: its first row and column (0-based) and its rows of CellData (each checked: objects). */
export interface Range {
  startRow: number;
  startColumn: number;
  rows: Record<string, unknown>[][];
}

/** An answer that is not of the requested shape: retryable, as a cut-off or changed answer is. */
export function unexpected(what: string): SourceFailure {
  return new SourceFailure('SOURCE_UNAVAILABLE', `Google Sheets ${what}: unexpected answer`, { retryable: true });
}

/** A count field: absent is 0; present, a non-negative safe integer; anything else refused. */
function countAt(value: unknown, what: string): number {
  if (value === undefined) return 0;
  if (Number.isSafeInteger(value) && (value as number) >= 0) return value as number;
  throw unexpected(what);
}

/** A list field: absent is empty; present, a list; anything else refused. */
function listAt(value: unknown, what: string): unknown[] {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value;
  throw unexpected(what);
}

function gridOf(value: unknown, what: string): Grid {
  if (!isRecord(value) || !isRecord(value.properties)) throw unexpected(what);
  const p = value.properties;
  if (!Number.isSafeInteger(p.sheetId)) throw unexpected(what);
  const grid = p.gridProperties === undefined ? {} : p.gridProperties;
  if (!isRecord(grid)) throw unexpected(what);
  return { sheetId: p.sheetId as number, rows: countAt(grid.rowCount, what), columns: countAt(grid.columnCount, what) };
}

function tabOf(value: unknown): Tab {
  const grid = gridOf(value, 'spreadsheet');
  const p = (value as { properties: Record<string, unknown> }).properties;
  const kind = p.sheetType ?? 'GRID';
  if (typeof p.title !== 'string' || typeof kind !== 'string') throw unexpected('spreadsheet');
  return { ...grid, title: p.title, index: countAt(p.index, 'spreadsheet'), grid: kind === 'GRID' };
}

/** The time zone and the tabs of a metadata answer. */
export function metaOf(json: unknown): { timeZone: string; tabs: Tab[] } {
  if (!isRecord(json) || !isRecord(json.properties) || !Array.isArray(json.sheets)) throw unexpected('spreadsheet');
  const { timeZone } = json.properties;
  if (typeof timeZone !== 'string') throw unexpected('spreadsheet');
  return { timeZone, tabs: json.sheets.map(tabOf) };
}

/** One RowData: absent `values` is an empty row; each value an object (CellData, `{}` for an empty cell). */
function rowOf(value: unknown, what: string): Record<string, unknown>[] {
  if (!isRecord(value)) throw unexpected(what);
  const cells = listAt(value.values, what);
  if (!cells.every(isRecord)) throw unexpected(what);
  return cells as Record<string, unknown>[];
}

function rangeOf(value: unknown, what: string): Range {
  if (!isRecord(value)) throw unexpected(what);
  const rows = listAt(value.rowData, what).map((row) => rowOf(row, what));
  return { startRow: countAt(value.startRow, what), startColumn: countAt(value.startColumn, what), rows };
}

/** The tab `sheetId` of an answer with its grid data, or a failure: the answer must name that tab. */
export function answerTab(json: unknown, sheetId: number, what: string): { tab: Grid; ranges: Range[] } {
  if (!isRecord(json)) throw unexpected(what);
  const sheet = listAt(json.sheets, what).find((s) => gridOf(s, what).sheetId === sheetId);
  if (!isRecord(sheet)) throw unexpected(what);
  return { tab: gridOf(sheet, what), ranges: listAt(sheet.data, what).map((d) => rangeOf(d, what)) };
}

/**
 * A range's rows checked against what was asked: at most `rows` rows of at most `width` cells. More is not data
 * that was asked for: the answer is refused.
 */
export function checkRange(range: Range, rows: number, width: number, what: string): void {
  if (range.rows.length > rows || range.rows.some((row) => row.length > width)) throw unexpected(what);
}
