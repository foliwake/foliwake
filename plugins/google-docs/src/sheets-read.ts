// Reading one Sheet tab under one stability check (`@foliwake/google-docs/sheets`, structured-content.md §5.6),
// shared by the Google connectors. The steps: the Drive `version` of the file (its revision marker); the tabs, grid
// size and time zone; the header row; the requested columns, each range from row 1 to the grid's last row; the
// Drive `version` again. The grid is the boundary: one over the limits is refused before any data is read. Each
// column must begin with the header seen at that coordinate, the grid must not change and the marker must not move;
// otherwise the read is repeated at most twice, then it is SOURCE_CHANGED. Nothing here knows about models.
import type { OperationContext, ReadTableRequest, SheetCell, SheetTable } from 'foliwake/plugin-api';
import { sheetColumnIndexes, sheetGridProblem } from 'foliwake/plugin-helpers';

import { columnBatches, headerUrl, metaUrl } from './sheets-api.js';
import { answerTab, checkRange, metaOf, type Range, type Tab, unexpected } from './sheets-answer.js';
import { shownText, typedCell } from './sheets-cells.js';
import { SourceFailure } from './source-failure.js';

export { SHEET_MIME, SHEETS_SPREADSHEETS } from './sheets-api.js';

/** What the reader needs of a session: a Sheets API JSON GET, and the Sheet's revision marker. */
export interface SheetsAccess {
  getJson(op: OperationContext, url: string, what: string): Promise<unknown>;
  /**
   * The Drive `version` of the Sheet (null: Drive gives none), read with its metadata, after checking that the file
   * is still a Google Sheet, not in the trash and inside the source's folder. Throws a SourceFailure when it is gone
   * or no longer the source's Sheet: such a read is never kept.
   */
  marker(op: OperationContext, fileId: string): Promise<string | null>;
}

/** A tab read: its typed table and the revision marker, or the tab is not in the spreadsheet. */
export type TabRead = { kind: 'ready'; table: SheetTable; revision: string | null } | { kind: 'missing'; why: string };

/** Reads repeated when a check fails, after the first. */
const REPEATS = 2;

class Changed extends Error {}

function tooLarge(why: string): SourceFailure {
  return new SourceFailure('COLLECTION_TOO_LARGE', why, { fix: 'Delete the unused rows or columns of the tab.' });
}

/** The tab a request names: its title, or the first tab (index 0) for none. */
function chooseTab(tabs: Tab[], wanted: string | null): Tab | null {
  if (wanted === null) return [...tabs].sort((a, b) => a.index - b.index)[0] ?? null;
  return tabs.find((tab) => tab.title === wanted) ?? null;
}

/** The header texts of row 1 as the header answer gives them, one per grid column. */
async function headersOf(access: SheetsAccess, op: OperationContext, id: string, tab: Tab): Promise<string[]> {
  const json = await access.getJson(op, headerUrl(id, tab.title, tab.columns), 'header row');
  const { tab: now, ranges } = answerTab(json, tab.sheetId, 'header row');
  if (now.rows !== tab.rows || now.columns !== tab.columns) throw new Changed();
  if (ranges.length !== 1) throw unexpected('header row');
  const range = ranges[0]!;
  // The header range was asked from A1: an answer placed elsewhere is not row 1 of these columns.
  if (range.startRow !== 0 || range.startColumn !== 0) throw unexpected('header row');
  checkRange(range, 1, tab.columns, 'header row');
  const row = range.rows[0] ?? [];
  return Array.from({ length: tab.columns }, (_, i) => shownText(row[i], 'header row'));
}

/** The cells of one range below its header, after checking the range begins with `header` at `column`. */
function columnCells(range: Range, column: number, header: string, rows: number): (SheetCell | null)[] {
  if (range.startRow !== 0 || range.startColumn !== column) throw unexpected('columns');
  checkRange(range, rows, 1, 'columns');
  if (shownText(range.rows[0]?.[0], 'columns') !== header) throw new Changed();
  const cells = range.rows.slice(1).map((row) => typedCell(row[0], 'columns'));
  while (cells.length > 0 && cells.at(-1) === null) cells.pop();
  return cells;
}

/** The requested columns: one range each, in batches that keep every URL short; the grid must be the same. */
async function columnsOf(access: SheetsAccess, op: OperationContext, id: string, tab: Tab, header: Header) {
  const { headers, wanted } = header;
  const data: SheetTable['data'] = [];
  for (const batch of columnBatches(id, tab.title, wanted, tab.rows)) {
    const { tab: now, ranges } = answerTab(await access.getJson(op, batch.url, 'columns'), tab.sheetId, 'columns');
    if (now.rows !== tab.rows || now.columns !== tab.columns) throw new Changed();
    if (ranges.length !== batch.columns.length) throw unexpected('columns');
    batch.columns.forEach((column, i) => {
      data.push({ column, cells: columnCells(ranges[i]!, column, headers[column]!, tab.rows) });
    });
  }
  return data;
}

/** The header texts of a tab and the columns a read requests. */
interface Header {
  headers: string[];
  wanted: number[];
}

/** One read of the tab; Changed when a check fails. */
async function readOnce(access: SheetsAccess, op: OperationContext, id: string, request: ReadTableRequest) {
  const before = await access.marker(op, id);
  const meta = metaOf(await access.getJson(op, metaUrl(id), 'spreadsheet'));
  const tab = chooseTab(meta.tabs, request.tab);
  if (tab === null || !tab.grid) {
    const why =
      tab === null ? 'the spreadsheet has no such tab' : 'the tab is a chart or a connected sheet, not a grid';
    return { kind: 'missing', why } satisfies TabRead;
  }
  checkGrid(tab, 0, request);
  const headers = await headersOf(access, op, id, tab);
  const wanted = sheetColumnIndexes(headers, request.headers);
  checkGrid(tab, wanted.length, request);
  const data = wanted.length === 0 ? [] : await columnsOf(access, op, id, tab, { headers, wanted });
  if ((await access.marker(op, id)) !== before) throw new Changed();
  const { timeZone } = meta;
  const table: SheetTable = { schema: 'sheet-table/1', tab: tab.title, timeZone, ...gridOf(tab), headers, data };
  return { kind: 'ready', table, revision: before === null ? null : `version:${before}` } satisfies TabRead;
}

/** The grid against the limits, with `read` columns: before the header row (0), and before any data is read. */
function checkGrid(tab: Tab, read: number, request: ReadTableRequest): void {
  const problem = sheetGridProblem({ rows: tab.rows, columns: tab.columns, read }, request);
  if (problem !== null) throw tooLarge(problem);
}

function gridOf(tab: Tab): { rows: number; columns: number } {
  return { rows: tab.rows, columns: tab.columns };
}

/**
 * Reads the tab `request.tab` (null: the first) of the spreadsheet `id`: its header row and the columns the request
 * names, under one stability check (repeated at most twice). Throws SourceFailure: COLLECTION_TOO_LARGE for a grid
 * over the limits, SOURCE_CHANGED when the checks keep failing, and the failures of `access`.
 */
export async function readSheetTab(
  access: SheetsAccess,
  op: OperationContext,
  id: string,
  request: ReadTableRequest,
): Promise<TabRead> {
  for (let attempt = 0; attempt <= REPEATS; attempt += 1) {
    try {
      return await readOnce(access, op, id, request);
    } catch (error) {
      if (!(error instanceof Changed)) throw error;
    }
  }
  const message = 'the Sheet changed while it was read, three times in a row';
  throw new SourceFailure('SOURCE_CHANGED', message, { retryable: true, fix: 'Sync again when nobody edits it.' });
}
