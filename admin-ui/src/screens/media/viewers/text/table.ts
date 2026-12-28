// The first rows of a CSV file as a table, read by the parser that also reads the tables of a site.
import { type CsvDelimiter, CsvParser } from '@foliwake/tabular-core/csv';

export interface Table {
  /** The first row. */
  head: string[];
  /** The rows below it that are shown. */
  rows: string[][];
  /** All rows below the first, also those not shown; null when the file was not read to its end. */
  total: number | null;
  /** All columns, also those not shown. */
  columns: number;
}

export const ROWS_SHOWN = 50;
export const COLUMNS_SHOWN = 50;

/** The first is taken when they do equally well. */
const DELIMITERS: readonly CsvDelimiter[] = [',', ';', '\t'];

interface Input {
  text: string;
  /** The file goes on after it, so its last row may not be whole. */
  isCut: boolean;
}

/** Every whole row. Fails with the parser's reason. */
function rowsOf({ text, isCut }: Input, delimiter: CsvDelimiter): string[][] {
  const parser = new CsvParser(delimiter);
  const rows = parser.push(text);
  return isCut ? rows : [...rows, ...parser.end()];
}

/** How many columns the first row has with a delimiter; 0 when it cannot be read so. */
function columnsWith({ text, isCut }: Input, delimiter: CsvDelimiter): number {
  const parser = new CsvParser(delimiter);
  try {
    for (const line of text.split(/(?<=\n)/)) {
      const [first] = parser.push(line);
      if (first) return first.length;
    }
    return isCut ? 0 : (parser.end()[0]?.length ?? 0);
  } catch {
    return 0;
  }
}

function delimiterOf(input: Input): CsvDelimiter {
  const columns = DELIMITERS.map((delimiter) => columnsWith(input, delimiter));
  return DELIMITERS[columns.indexOf(Math.max(...columns))]!;
}

const isBlank = (row: readonly string[]): boolean => row.length === 1 && row[0] === '';

/** A row with as many cells as the table has columns. */
function filled(row: readonly string[], columns: number): string[] {
  const shown = Math.min(columns, COLUMNS_SHOWN);
  return Array.from({ length: shown }, (_, i) => row[i] ?? '');
}

/** The table, or in words why there is none. */
export function readTable(input: Input): Table | { problem: string } {
  let all: string[][];
  try {
    all = rowsOf(input, delimiterOf(input)).filter((row) => !isBlank(row));
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
  const [head, ...rows] = all;
  if (head === undefined) return { problem: 'no whole row was read' };
  const shown = rows.slice(0, ROWS_SHOWN);
  const columns = Math.max(...[head, ...shown].map((row) => row.length));
  return {
    head: filled(head, columns),
    rows: shown.map((row) => filled(row, columns)),
    total: input.isCut ? null : rows.length,
    columns,
  };
}
