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

/** Every whole row, without the empty lines; `""` alone in a line is a row. Fails with the parser's reason. */
function* rowsOf({ text, isCut }: Input, delimiter: CsvDelimiter): Generator<string[]> {
  const parser = new CsvParser(delimiter);
  for (const line of text.split(/(?<=\n)/)) {
    const rows = parser.push(line);
    const isEmptyLine = line.trim() === '' && rows.length === 1 && rows[0]!.length === 1 && rows[0]![0]!.trim() === '';
    if (!isEmptyLine) yield* rows;
  }
  if (!isCut) yield* parser.end();
}

/** How many columns the first row has with a delimiter; 0 when it cannot be read so. */
function columnsWith(input: Input, delimiter: CsvDelimiter): number {
  try {
    const [first] = rowsOf(input, delimiter);
    return first?.length ?? 0;
  } catch {
    // Without quotes only the number of columns is refused: this is the delimiter, and the parser says what is wrong.
    const line = /[^\r\n]+/.exec(input.text)?.[0] ?? '';
    return line.includes('"') ? 0 : line.split(delimiter).length;
  }
}

function delimiterOf(input: Input): CsvDelimiter {
  const columns = DELIMITERS.map((delimiter) => columnsWith(input, delimiter));
  return DELIMITERS[columns.indexOf(Math.max(...columns))]!;
}

/** A row with as many cells as the table has columns. */
function filled(row: readonly string[], columns: number): string[] {
  const shown = Math.min(columns, COLUMNS_SHOWN);
  return Array.from({ length: shown }, (_, i) => row[i] ?? '');
}

/** The table, or in words why there is none. */
export function readTable(input: Input): Table | { problem: string } {
  let all: string[][];
  try {
    all = [...rowsOf(input, delimiterOf(input))];
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
  const [head, ...rows] = all;
  if (head === undefined) return { problem: 'no whole row was read' };
  const shown = rows.slice(0, ROWS_SHOWN);
  const columns = all.reduce((most, row) => Math.max(most, row.length), 0);
  return {
    head: filled(head, columns),
    rows: shown.map((row) => filled(row, columns)),
    total: input.isCut ? null : rows.length,
    columns,
  };
}
