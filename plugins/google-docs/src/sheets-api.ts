// Google Sheets API v4 requests of the Sheets reader (sheets-read.ts): `spreadsheets.get` with a field mask, for
// the tabs and time zone, for the header row of one tab, and for some of its columns. Ranges name the tab by its
// title in A1 notation; the answer is checked against the tab's sheetId, so a title that names another tab is
// never read. Only the fields named here are returned (a field mask makes `includeGridData` irrelevant).
import { columnLetters } from 'foliwake/plugin-helpers';

export const SHEETS_SPREADSHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
export const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';

/** The longest URL of one columns request: Google front ends accept about 8 KiB; more columns are split. */
export const MAX_SHEETS_URL = 6000;

const TAB_FIELDS = 'sheetId,title,index,sheetType,gridProperties(rowCount,columnCount)';
const META_FIELDS = `spreadsheetId,properties(timeZone),sheets(properties(${TAB_FIELDS}))`;
const GRID = 'properties(sheetId,gridProperties(rowCount,columnCount))';
const HEADER_FIELDS = `sheets(${GRID},data(startRow,startColumn,rowData(values(formattedValue))))`;
const CELL_FIELDS = 'formattedValue,effectiveValue,effectiveFormat(numberFormat(type))';
const COLUMN_FIELDS = `sheets(${GRID},data(startRow,startColumn,rowData(values(${CELL_FIELDS}))))`;

/** A tab's title in A1 notation: quoted, a quote doubled. */
function quotedTitle(title: string): string {
  return `'${title.replace(/'/g, "''")}'`;
}

function getUrl(spreadsheetId: string, fields: string, ranges: readonly string[] = []): string {
  const params = new URLSearchParams({ fields });
  for (const range of ranges) params.append('ranges', range);
  return `${SHEETS_SPREADSHEETS}/${encodeURIComponent(spreadsheetId)}?${params}`;
}

/** The spreadsheet's time zone and every tab's properties: no cell data. */
export function metaUrl(spreadsheetId: string): string {
  return getUrl(spreadsheetId, META_FIELDS);
}

/** Row 1 of a tab, columns 1 to `columns`: their displayed texts, and the tab's grid size again. */
export function headerUrl(spreadsheetId: string, title: string, columns: number): string {
  return getUrl(spreadsheetId, HEADER_FIELDS, [`${quotedTitle(title)}!A1:${columnLetters(columns - 1)}1`]);
}

/** One range per column: rows 1 to `rows`, so each range begins with the header at that coordinate. */
function columnRange(title: string, column: number, rows: number): string {
  const letters = columnLetters(column);
  return `${quotedTitle(title)}!${letters}1:${letters}${rows}`;
}

/** The columns' requests: as few as fit MAX_SHEETS_URL, each with the columns of its batch, in order. */
export function columnBatches(spreadsheetId: string, title: string, columns: readonly number[], rows: number) {
  const batches: { url: string; columns: number[] }[] = [];
  let batch: number[] = [];
  const urlOf = (list: number[]) =>
    getUrl(
      spreadsheetId,
      COLUMN_FIELDS,
      list.map((c) => columnRange(title, c, rows)),
    );
  for (const column of columns) {
    if (batch.length > 0 && urlOf([...batch, column]).length > MAX_SHEETS_URL) {
      batches.push({ url: urlOf(batch), columns: batch });
      batch = [];
    }
    batch.push(column);
  }
  if (batch.length > 0) batches.push({ url: urlOf(batch), columns: batch });
  return batches;
}
