// Answers of `spreadsheets.get` as the Sheets reader uses them (sheets-read.ts): the tabs and the time zone, a tab
// of an answer by its sheetId with its grid size, the grid data of a range, and one CellData as a typed cell of
// `sheet-table/1`. A cell is its effective value (a formula's calculated value); a number keeps its displayed
// text, and a number with a date or date-time format is that kind's serial number. Anything else is refused.
import type { SheetCell } from 'foliwake/plugin-api';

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

/** A GridData of an answer: its first row and column (0-based) and its rows of values. */
export interface Range {
  startRow: number;
  startColumn: number;
  rows: Record<string, any>[][];
}

/** An answer that is not of the requested shape: retryable, as a cut-off or changed answer is. */
export function unexpected(what: string): SourceFailure {
  return new SourceFailure('SOURCE_UNAVAILABLE', `Google Sheets ${what}: unexpected answer`, { retryable: true });
}

const count = (value: unknown): number =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : -1;

/** A tab's ID and grid size, as every answer gives them. */
export interface Grid {
  sheetId: number;
  rows: number;
  columns: number;
}

function gridOf(value: unknown): Grid | null {
  if (!isRecord(value) || !isRecord(value.properties) || !Number.isSafeInteger(value.properties.sheetId)) return null;
  const p = value.properties;
  const grid = isRecord(p.gridProperties) ? p.gridProperties : {};
  return { sheetId: p.sheetId as number, rows: count(grid.rowCount ?? 0), columns: count(grid.columnCount ?? 0) };
}

function tabOf(value: unknown): Tab | null {
  const grid = gridOf(value);
  if (grid === null || typeof value !== 'object' || value === null) return null;
  const p = (value as { properties: Record<string, any> }).properties;
  if (typeof p.title !== 'string') return null;
  return { ...grid, title: p.title, index: count(p.index ?? 0), grid: (p.sheetType ?? 'GRID') === 'GRID' };
}

/** The time zone and the tabs of a metadata answer. */
export function metaOf(json: unknown): { timeZone: string; tabs: Tab[] } {
  if (!isRecord(json) || !isRecord(json.properties) || !Array.isArray(json.sheets)) throw unexpected('spreadsheet');
  const { timeZone } = json.properties;
  const tabs = json.sheets.map(tabOf);
  if (typeof timeZone !== 'string' || tabs.some((t) => t === null)) throw unexpected('spreadsheet');
  return { timeZone, tabs: tabs as Tab[] };
}

/** The tab `sheetId` of an answer with its grid data, or a failure: the answer must name that tab. */
export function answerTab(json: unknown, sheetId: number, what: string): { tab: Grid; ranges: Range[] } {
  const sheets = isRecord(json) && Array.isArray(json.sheets) ? json.sheets : [];
  const sheet = sheets.find((s: unknown) => gridOf(s)?.sheetId === sheetId);
  if (sheet === undefined) throw unexpected(what);
  const data = Array.isArray(sheet.data) ? sheet.data : [];
  const ranges = data.map((d: unknown): Range => {
    if (!isRecord(d)) throw unexpected(what);
    const rowData = Array.isArray(d.rowData) ? d.rowData : [];
    const rows = rowData.map((r: unknown) => (isRecord(r) && Array.isArray(r.values) ? r.values : []));
    return { startRow: count(d.startRow ?? 0), startColumn: count(d.startColumn ?? 0), rows };
  });
  return { tab: gridOf(sheet)!, ranges };
}

/** A displayed text of a cell ("" when it has none). */
export function shownText(cell: unknown): string {
  return isRecord(cell) && typeof cell.formattedValue === 'string' ? cell.formattedValue : '';
}

function numberCell(cell: Record<string, any>, value: number): SheetCell {
  const format = isRecord(cell.effectiveFormat) && isRecord(cell.effectiveFormat.numberFormat);
  const type = format ? cell.effectiveFormat.numberFormat.type : null;
  if (type === 'DATE') return { kind: 'date', value };
  if (type === 'DATE_TIME') return { kind: 'datetime', value };
  return { kind: 'number', value, text: shownText(cell) || String(value) };
}

/** A CellData as a typed cell; an empty cell (no effective value) is null. */
export function typedCell(cell: unknown, what: string): SheetCell | null {
  if (!isRecord(cell) || !isRecord(cell.effectiveValue)) return null;
  const value = cell.effectiveValue;
  if (isRecord(value.errorValue)) return { kind: 'error' };
  if (typeof value.stringValue === 'string') return { kind: 'string', value: value.stringValue };
  if (typeof value.boolValue === 'boolean') return { kind: 'bool', value: value.boolValue };
  if (typeof value.numberValue === 'number' && Number.isFinite(value.numberValue)) {
    return numberCell(cell, value.numberValue);
  }
  throw unexpected(what);
}
