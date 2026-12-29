// The header row of a Sheet tab (docs/contracts/structured-content.md §5.6): which columns a collection reads,
// by header text, a localized field by `<column>.<language>`. A plugin asks which columns to read (it reads every
// column a requested header names, twice-named ones too); the engine then refuses a missing header, with the
// nearest header's column letter as a hint, and a mapped header that occurs twice, naming both column letters.
// A report names a column by its letter or by the name the collection maps, never by upstream header text.
import { TabularError } from '../errors.js';
import { LANGUAGE } from './names.js';
import type { ColumnRequest } from './table.js';

/** The letters of a 0-based column: A, …, Z, AA, …, IV. */
export function columnLetters(index: number): string {
  let letters = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}

/** Whether a header text is a column the request reads. */
function isRequested(header: string, request: ColumnRequest): boolean {
  if (!request.localized) return header === request.column;
  const prefix = `${request.column}.`;
  return header.startsWith(prefix) && LANGUAGE.test(header.slice(prefix.length));
}

/** The 0-based columns whose header a request names, ascending: what a plugin reads. Never an error. */
export function sheetColumnIndexes(headers: readonly string[], requests: readonly ColumnRequest[]): number[] {
  const indexes: number[] = [];
  headers.forEach((header, index) => {
    if (header !== '' && requests.some((request) => isRequested(header, request))) indexes.push(index);
  });
  return indexes;
}

export function headerProblem(message: string): TabularError {
  return new TabularError('COLLECTION_HEADER', message);
}

/** Edit distance of two short texts (at most 64 code units each are compared). */
function distance(a: string, b: string): number {
  const [x, y] = [a.slice(0, 64), b.slice(0, 64)];
  let previous = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= y.length; j += 1) {
      const change = x[i - 1] === y[j - 1] ? 0 : 1;
      current.push(Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + change));
    }
    previous = current;
  }
  return previous[y.length]!;
}

/**
 * ` (the nearest header is in column B)`, or "" when no header is near: a renamed header's hint. Only the column
 * letter is named: a header text is upstream content (a deleted header row makes it a data cell), never reported.
 */
function nearestHint(headers: readonly string[], wanted: string): string {
  const folded = wanted.toLowerCase();
  let best: { index: number; distance: number } | null = null;
  headers.forEach((header, index) => {
    if (header === '') return;
    const d = distance(header.toLowerCase(), folded);
    if (best === null || d < best.distance) best = { index, distance: d };
  });
  const found = best as { index: number; distance: number } | null;
  if (found === null || found.distance > Math.max(2, Math.floor(wanted.length / 3))) return '';
  return ` (the nearest header is in column ${columnLetters(found.index)})`;
}

function missing(headers: readonly string[], request: ColumnRequest): TabularError {
  const name = request.localized ? `${request.column}.<language>` : request.column;
  return headerProblem(`no column "${name}" in the header row${nearestHint(headers, request.column)}`);
}

/** Every column one header text names; more than one is refused with their letters. */
function onlyColumn(headers: readonly string[], header: string): number {
  const at = headers.flatMap((h, i) => (h === header ? [i] : []));
  if (at.length > 1) {
    const letters = at.map(columnLetters).join(' and ');
    throw headerProblem(`the header row has the column "${header}" in columns ${letters}; rename one`);
  }
  return at[0]!;
}

/**
 * The columns a code reads, ascending: each requested header exactly once, a localized one in at least one language.
 * Refuses a missing header (with the nearest as a hint) and a requested header that occurs twice (COLLECTION_HEADER).
 */
export function selectSheetColumns(headers: readonly string[], requests: readonly ColumnRequest[]): number[] {
  const read = new Set<number>();
  for (const request of requests) {
    const named = [...new Set(headers.filter((h) => h !== '' && isRequested(h, request)))];
    if (!request.optional && named.length === 0) throw missing(headers, request);
    for (const header of named) read.add(onlyColumn(headers, header));
  }
  return [...read].sort((a, b) => a - b);
}
