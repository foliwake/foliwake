// What a text file is shown as: a table, JSON with its lines, or its text as it is. And what is said above it: how much
// of the file it is, and why it is not shown in the way of its type.
import { formatBytes } from '../../../storage/summary-texts';
import { NotShown } from '../look/problem';
import { decodeText } from './decode';
import { indentJson } from './json';
import { COLUMNS_SHOWN, type Table, readTable } from './table';

/** So much of a file is read, however large it is. */
export const TEXT_READ_BYTES = 64_000;

export type TextContents = { as: 'table'; table: Table; about: string } | { as: 'text'; text: string; about: string };

interface TextFile {
  /** Its first TEXT_READ_BYTES, or all of it. */
  bytes: Uint8Array;
  /** The size of the whole file. */
  size: number;
  type: string;
}

const JSON_TYPES: ReadonlySet<string> = new Set(['json', 'geojson']);
const TABLE_TYPES: ReadonlySet<string> = new Set(['csv', 'tsv']);

const NOT_UTF8 = 'It is not text in UTF-8, so other letters would be shown than it has.';

const exact = new Intl.NumberFormat('en');
const counted = (count: number, one: string): string => `${exact.format(count)} ${count === 1 ? one : `${one}s`}`;

function rowsText({ rows, total }: Table, part: string): string {
  if (total === null) return `The first ${counted(rows.length, 'row')}, from the ${part}`;
  if (total > rows.length) return `The first ${rows.length} of ${counted(total, 'row')}`;
  return counted(total, 'row');
}

function columnsText({ columns }: Table): string {
  if (columns > COLUMNS_SHOWN) return `the first ${COLUMNS_SHOWN} of ${counted(columns, 'column')}`;
  return counted(columns, 'column');
}

/** Fails with a `NotShown` for a file that is no text. */
export function readContents({ bytes, size, type }: TextFile): TextContents {
  const isCut = bytes.length < size;
  const text = decodeText(bytes, isCut);
  if (text === null) throw new NotShown(NOT_UTF8);
  const part = isCut ? `first ${formatBytes(bytes.length)} of ${formatBytes(size)}` : 'whole file';
  const asItIs = (why: string): TextContents => ({ as: 'text', text, about: `The ${part}${why}` });
  if (text.trim() === '') return asItIs(', with no letters in it');
  if (TABLE_TYPES.has(type)) {
    const table = readTable({ text, isCut });
    if ('problem' in table) return asItIs(`, as text and not as a table: ${table.problem}`);
    return { as: 'table', table, about: `${rowsText(table, part)} · ${columnsText(table)}` };
  }
  if (JSON_TYPES.has(type) && !isCut) {
    const indented = indentJson(text);
    if (indented === null) return asItIs(' as it is: it is no valid JSON, or too deep to be set in lines');
    return { as: 'text', text: indented, about: `The ${part}, set in lines` };
  }
  return asItIs('');
}
