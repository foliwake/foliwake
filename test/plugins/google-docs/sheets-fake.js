// TEST-ONLY: a fake Google Sheets API v4 `spreadsheets.get`, answering in the documented shapes (Spreadsheet,
// Sheet.properties with gridProperties, GridData with startRow/startColumn omitted when 0 as proto3 JSON does,
// RowData.values of CellData with formattedValue, effectiveValue and effectiveFormat.numberFormat.type). The cells
// are recorded-shape CellData written by hand from the API reference; no real Sheet was read.
import { json } from './helpers.js';

/** CellData of a text, a number (shown as `shown`), a boolean, a date or date-time serial, a formula error. */
export const text = (value) => ({ formattedValue: value, effectiveValue: { stringValue: value } });
export const num = (value, shown = String(value)) => ({
  formattedValue: shown,
  effectiveValue: { numberValue: value },
  effectiveFormat: { numberFormat: { type: 'NUMBER' } },
});
export const bool = (value) => ({ formattedValue: value ? 'TRUE' : 'FALSE', effectiveValue: { boolValue: value } });
export const date = (serial, shown) => ({
  formattedValue: shown,
  effectiveValue: { numberValue: serial },
  effectiveFormat: { numberFormat: { type: 'DATE' } },
});
export const datetime = (serial, shown) => ({
  formattedValue: shown,
  effectiveValue: { numberValue: serial },
  effectiveFormat: { numberFormat: { type: 'DATE_TIME' } },
});
export const error = (shown = '#REF!') => ({
  formattedValue: shown,
  effectiveValue: { errorValue: { type: 'REF', message: 'Reference does not exist.' } },
});

/** A tab: `rows` of CellData (row 1: the header), and a grid at least that large. */
export function tab(title, rows, { sheetId = 1, index = 0, gridRows = rows.length, gridColumns, sheetType } = {}) {
  const columns = gridColumns ?? Math.max(1, ...rows.map((row) => row.length));
  return { sheetId, title, index, sheetType, rows: gridRows, columns, cells: rows };
}

const letters = (text) => [...text].reduce((n, c) => n * 26 + (c.charCodeAt(0) - 64), 0) - 1;

/** `'Tab'!B1:B9` → { title, c1, c2, r1, r2 } (0-based). */
function parseRange(range) {
  const match = /^'((?:[^']|'')+)'!([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(range);
  if (!match) return null;
  const [, quoted, a, r1, b, r2] = match;
  return { title: quoted.replace(/''/g, "'"), c1: letters(a), r1: Number(r1) - 1, c2: letters(b), r2: Number(r2) - 1 };
}

function properties(t) {
  const props = {
    sheetId: t.sheetId,
    title: t.title,
    index: t.index,
    gridProperties: { rowCount: t.rows, columnCount: t.columns },
  };
  if (t.sheetType) props.sheetType = t.sheetType;
  return props;
}

/** GridData of a range: one row per grid row until the last that has a value, each cell as the mask allows. */
function gridData(t, r, cellFields) {
  const rowData = [];
  for (let row = r.r1; row <= Math.min(r.r2, t.rows - 1); row += 1) {
    const values = [];
    for (let column = r.c1; column <= r.c2; column += 1) values.push(cellFields(t.cells[row]?.[column] ?? {}));
    rowData.push(values.some((v) => Object.keys(v).length > 0) ? { values } : {});
  }
  while (rowData.length > 0 && Object.keys(rowData.at(-1)).length === 0) rowData.pop();
  const data = { rowData };
  if (r.r1 !== 0) data.startRow = r.r1;
  if (r.c1 !== 0) data.startColumn = r.c1;
  return data;
}

const shownOnly = (cell) => (cell.formattedValue === undefined ? {} : { formattedValue: cell.formattedValue });

/**
 * The route of sheets.googleapis.com for makeGoogle (state.sheets): `spreadsheets` by ID ({ timeZone, tabs }),
 * `state.onSheets(kind, url)` runs before each answer (`meta`, `ranges`) to change the Sheet during a read.
 * `requests` records every URL. A spreadsheet with `disabled` answers 403 with that ErrorInfo reason.
 */
export function sheetsApi(spreadsheets, hooks = {}) {
  const requests = [];
  const route = async (url) => {
    requests.push(url);
    const u = new URL(url);
    const id = decodeURIComponent(u.pathname.replace('/v4/spreadsheets/', ''));
    const book = spreadsheets[id];
    if (!book)
      return json(404, { error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' } });
    if (book.disabled) {
      const details = [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: book.disabled }];
      return json(403, {
        error: { code: 403, status: 'PERMISSION_DENIED', message: 'SECRET-PROVIDER-MESSAGE', details },
      });
    }
    const ranges = u.searchParams.getAll('ranges');
    const fields = u.searchParams.get('fields') ?? '';
    hooks.onSheets?.(ranges.length === 0 ? 'meta' : 'ranges', url);
    if (ranges.length === 0)
      return json(200, {
        spreadsheetId: id,
        properties: { timeZone: book.timeZone },
        sheets: book.tabs.map((t) => ({ properties: properties(t) })),
      });
    const parsed = ranges.map(parseRange);
    const t = book.tabs.find((x) => x.title === parsed[0]?.title);
    if (!t || parsed.some((r) => r === null || r.title !== t.title))
      return json(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Unable to parse range' } });
    const cellFields = fields.includes('effectiveValue') ? (cell) => ({ ...cell }) : shownOnly;
    const props = properties(t);
    const sheet = {
      properties: { sheetId: props.sheetId, gridProperties: props.gridProperties },
      data: parsed.map((r) => gridData(t, r, cellFields)),
    };
    return json(200, { sheets: [sheet] });
  };
  return { route, requests };
}
