// The words of `index build --key`, for people who have a table and are no developers: what is wrong, where a
// spreadsheet shows it, and what to do. Rows are numbered as a spreadsheet numbers them: the header line is row 1. A
// message may hold names of columns, never the value of a cell.
import type { CsvDelimiter, InputFault } from '@foliwake/tabular-core';

import type { SiteSecrets } from './site-secrets.js';

/** A refusal that is complete as it is: printed without a code. */
export class TableProblem extends Error {}

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ');

/** `1 row`, `2 rows`. */
export const countOf = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

const listed = (names: readonly string[]): string => names.join(', ');

const SEPARATOR = 'If that is one long name, the table has another separator: add --delimiter ";" or --delimiter tab.';

export function noSuchColumn(flag: string, file: string, unknown: readonly string[], fields: readonly string[]) {
  const what = unknown.length === 0 ? `${flag} names no column.` : `${file} has no column ${quoted(unknown)}.`;
  const names = `Its columns are: ${listed(fields)}`;
  const separator = fields.length === 1 ? [SEPARATOR] : [];
  const how = `Write the name after ${flag} as it is in the first line of the table, capital letters included.`;
  return new TableProblem([what, names, ...separator, how].join('\n'));
}

export const noHeader = (file: string): TableProblem =>
  new TableProblem(`${file} is empty. The first line must hold the names of the columns.`);

export const badHeader = (file: string, rule: string): TableProblem =>
  new TableProblem(`${file}: ${rule}. Correct the first line of the table.`);

const SAME_COLUMNS = 'All tables need the same columns, in any order, and the same separator.';

export const columnMissing = (file: string, first: string, missing: readonly string[]): TableProblem =>
  new TableProblem(`${file} has no column ${quoted(missing)}, which ${first} has.\n${SAME_COLUMNS}`);

export function columnOnlyHere(file: string, first: string, extra: readonly string[]): TableProblem {
  const choice = 'Or name the columns to take from all of them: --columns <name>,<name>';
  return new TableProblem(`${file} has a column ${quoted(extra)}, which ${first} lacks.\n${SAME_COLUMNS}\n${choice}`);
}

/** The name is not shown: it is the secret itself. */
export const secretInHeader = (file: string, position: number): TableProblem =>
  new TableProblem(
    `${file}: column ${position} of the header line holds a password or key of this site. Take it out of the table.`,
  );

/** A list that names columns, and one column whose own name is that list. */
export function twoMeanings(flag: string, list: string, names: readonly string[]): TableProblem {
  const noun = names.length === 1 ? 'column' : 'columns';
  const what = `${flag} ${list} can mean the ${noun} ${quoted(names)}, or the one column "${list}".`;
  return new TableProblem(`${what}\nGive that column a name without a comma in the first line of the table.`);
}

/** How a separator is written on a command line. */
const DELIMITER_WORDS: Record<CsvDelimiter, string> = { ',': '","', ';': '";"', '\t': 'tab' };

export interface Reading {
  fields: readonly string[];
  delimiter: CsvDelimiter;
}

export function twoReadings(file: string, readings: readonly Reading[]): TableProblem {
  const lines = readings.map(({ fields, delimiter }) => {
    return `  --delimiter ${DELIMITER_WORDS[delimiter]} gives the columns: ${listed(fields)}`;
  });
  return new TableProblem(
    [`${file} can be read in more than one way. Add the one that is right:`, ...lines].join('\n'),
  );
}

/** An argument as a shell takes it. */
const shellWord = (text: string): string =>
  /^[\w./:@%+,-]+$/.test(text) ? text : `'${text.replaceAll("'", String.raw`'\''`)}'`;

/** The command line of the person, for another one to copy. */
export interface Command {
  inputs: readonly string[];
  out: string;
  /** How the program was started: `foliwake`, `npx foliwake`. */
  program: string;
  /** Every other option that was given, as words: a retry must not lose one, least of all the configuration. */
  given: readonly string[];
}

function commandWith({ inputs, out, program, given }: Command, key: string[], columns: string[]): string {
  const hasComma = (names: readonly string[]) => names.length > 1 && names.some((name) => name.includes(','));
  if (hasComma(key) || hasComma(columns)) return '  Give the columns names without a comma first, then list them.';
  const flags = ['--key', key.join(','), '--columns', columns.join(','), ...given, '--out', out];
  return `  ${program} index build ${[...inputs, ...flags].map(shellWord).join(' ')}`;
}

interface Personal {
  key: string[];
  columns: string[];
  /** The columns in question. */
  personal: string[];
}

export function personalColumns(command: Command, { key, columns, personal }: Personal): TableProblem {
  const isOne = personal.length === 1;
  const inKey = key.filter((name) => personal.includes(name));
  const others = columns.filter((name) => !personal.includes(name));
  const without = [`To leave ${isOne ? 'it' : 'them'} out:`, commandWith(command, key, others)];
  const keyed = [`Rows are looked up by ${quoted(inKey)}: choose another column for --key to leave it out.`];
  return new TableProblem(
    [
      `${isOne ? 'This column looks' : 'These columns look'} like personal data: ${listed(personal)}`,
      'Anybody who finds the file can read all of it. Nothing was built.',
      '',
      ...(inKey.length > 0 ? keyed : without),
      '',
      `If ${isOne ? 'it' : 'they'} may be public, as the telephone number of a shop, name ${isOne ? 'it' : 'them'}:`,
      commandWith(command, key, columns),
    ].join('\n'),
  );
}

/** Where the rows of each input begin among all rows. */
export interface InputStart {
  input: string;
  rowsBefore: number;
}

/** A data row over all inputs, as its spreadsheet numbers it. */
function placeOf(row: number, starts: readonly InputStart[]): { input: string; row: number } {
  const { input, rowsBefore } = starts.findLast((start) => start.rowsBefore < row) ?? starts[0]!;
  return { input, row: row - rowsBefore + 1 };
}

const COUNTED = 'Rows are numbered as in a spreadsheet: the header line is row 1.';

function sameKey([a, b]: readonly [number, number], starts: readonly InputStart[], key: readonly string[]): string {
  const [first, second] = [placeOf(a, starts), placeOf(b, starts)];
  const where =
    first.input === second.input
      ? `${first.input}: rows ${first.row} and ${second.row}`
      : `Row ${first.row} of ${first.input} and row ${second.row} of ${second.input}`;
  const next = `Take one of them out, or look rows up by one more column: --key ${key.join(',')},<column>`;
  return `${where} have the same ${key.join(' and ')}. Each row needs its own.\n${next}`;
}

/** The text for a fault of the input; `starts` holds the inputs that were begun, the last one being read. */
export function faultText(fault: InputFault, starts: readonly InputStart[], key: readonly string[]): string {
  const current = starts.at(-1)?.input ?? '';
  if (fault.kind === 'same-key') return `${sameKey(fault.rows, starts, key)}\n${COUNTED}`;
  if (fault.kind === 'width') {
    const { record, fields, columns } = fault;
    const why = fields === 1 ? 'The row may be empty: delete it.' : 'A cell that holds the separator needs quotes.';
    const cells = countOf(fields, 'cell');
    return `${current}, row ${record}: ${cells}, but the header line has ${columns}. ${why}\n${COUNTED}`;
  }
  if (fault.kind === 'csv') return `${current}, row ${fault.record}: ${fault.rule}.\n${COUNTED}`;
  const { input, row } = placeOf(fault.rows[0], starts);
  const at = `${input}, row ${row}`;
  if (fault.kind === 'row') return `${at}: ${fault.rule}.\n${COUNTED}`;
  if (fault.kind === 'secret') {
    return `${at}: the column "${fault.column}" holds a password or key of this site. Take it out.\n${COUNTED}`;
  }
  const why = 'Rows are looked up by it, so each row needs a value. Fill it in or delete the row.';
  return `${at}: the column "${fault.column}" is empty. ${why}\n${COUNTED}`;
}

/** What the credentials of the site were compared with. */
export function secretLine(configFile: string | undefined, { summary }: Pick<SiteSecrets, 'summary'>): string {
  if (configFile !== undefined) return `${summary}.`;
  return 'Not compared with passwords and keys (no secret check): there is no site configuration here.';
}

/** `These 5 columns become public: code, name, city, lat, lng`. */
export function publicLine(columns: readonly string[]): string {
  if (columns.length === 1) return `This column becomes public: ${columns[0]}`;
  return `These ${columns.length} columns become public: ${listed(columns)}`;
}
