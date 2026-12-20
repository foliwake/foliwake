// A Sheet tab as its source's plugin reads it (docs/contracts/structured-content.md §5.6): the typed table
// `sheet-table/1` (the header texts of row 1, the grid's size, the spreadsheet's time zone and the typed cells of the
// requested columns only), and its raw table `collection-table/1` of format `sheet`. The plugin knows nothing about
// models: the engine selects the columns, and `derive` gives each typed cell its field's type (sheet-cells.ts).
// A refusal names the tab's column letters and header texts, never a cell value (P7).
import { TabularError } from '../errors.js';
import type { RowSink } from './row-sink.js';
import { columnLetters, selectSheetColumns } from './sheet-headers.js';
import { parseSheetTable, type SheetCell, sheetCellAt } from './sheet-typed.js';
import { type ColumnRequest, type RawTable, TABLE_SCHEMA } from './table.js';

export { columnLetters, sheetColumnIndexes } from './sheet-headers.js';
export {
  parseSheetTable,
  type SheetCell,
  type SheetTable,
  SHEET_TABLE_SCHEMA,
  sheetTableBytes,
} from './sheet-typed.js';

/** At most 256 columns in a tab's grid (A to IV), and 100 000 cells read from one tab (provisional, §7). */
export const SHEET_COLUMNS = 256;
export const SHEET_CELLS = 100_000;

function tooLarge(message: string): TabularError {
  return new TabularError('COLLECTION_TOO_LARGE', message);
}

/**
 * The grid of a tab: at most the header row and `maxRows` data rows, at most 256 columns, and its rows times the
 * columns read at most `maxCells`. Plugins refuse such a tab before its data is read; the engine checks it again.
 */
export function sheetGridProblem(
  grid: { rows: number; columns: number; read: number },
  limits: { maxRows: number; maxCells?: number },
): string | null {
  const fix = 'delete the unused rows or columns of the tab';
  if (grid.rows > limits.maxRows + 1) {
    const most = `${limits.maxRows + 1} (the header and ${limits.maxRows})`;
    return `the tab's grid has ${grid.rows} rows, more than ${most}; ${fix}`;
  }
  if (grid.columns > SHEET_COLUMNS)
    return `the tab's grid has ${grid.columns} columns, more than ${SHEET_COLUMNS}; ${fix}`;
  const cells = grid.rows * grid.read;
  const max = limits.maxCells ?? SHEET_CELLS;
  if (cells > max) return `the tab's grid holds ${cells} cells in the columns read, more than ${max}; ${fix}`;
  return null;
}

/** The stored text of a typed cell: compact JSON (sheet-cells.ts reads it); an empty or blank text cell is null. */
function cellText(cell: SheetCell | null): string | null {
  if (cell === null) return null;
  switch (cell.kind) {
    case 'string':
      return cell.value === '' ? null : JSON.stringify(['s', cell.value]);
    case 'number':
      return JSON.stringify(['n', cell.value, cell.text]);
    case 'bool':
      return JSON.stringify(['b', cell.value]);
    case 'date':
      return JSON.stringify(['d', cell.value]);
    case 'datetime':
      return JSON.stringify(['t', cell.value]);
    case 'error':
      return JSON.stringify(['e']);
  }
}

/**
 * Reads the typed table of a Sheet tab (`text`: its `sheet-table/1` JSON) into its raw table: only `requests` are
 * kept. Refuses a grid over the limits (COLLECTION_TOO_LARGE), a requested header that is missing or occurs twice
 * (COLLECTION_HEADER) and a typed table that is damaged or lacks a requested column (INPUT_INVALID). A row whose
 * cells read are all empty is not kept: `derive` would skip it.
 */
export function readSheetTable(text: string, requests: readonly ColumnRequest[], sink: RowSink): RawTable {
  const sheet = parseSheetTable(text);
  const indexes = selectSheetColumns(sheet.headers, requests);
  const grid = sheetGridProblem({ rows: sheet.rows, columns: sheet.columns, read: indexes.length }, sink.limits);
  if (grid !== null) throw tooLarge(grid);
  const data = indexes.map((index) => {
    const column = sheet.data.find((d) => d.column === index);
    if (column === undefined) {
      throw new TabularError('INPUT_INVALID', `the source did not read column ${columnLetters(index)}`);
    }
    return column.cells;
  });
  const columns = indexes.map((index) => sheet.headers[index]!);
  sink.charge([sheet.headers, columns, sheet.timeZone]);
  for (let row = 0; row < sheet.rows - 1; row += 1) {
    sink.checkRoom(row + 1);
    const cells = data.map((list) => cellText(sheetCellAt(list, row)));
    if (cells.some((cell) => cell !== null)) sink.add({ at: row + 2, cells });
  }
  return {
    schema: TABLE_SCHEMA,
    format: 'sheet',
    headers: sheet.headers,
    columns,
    rows: sink.rows,
    timeZone: sheet.timeZone,
  };
}
