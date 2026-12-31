import {
  isPattern,
  parts,
  redirectSource,
  ruleDestination,
  type RedirectRule,
} from '@foliwake/release-formats/redirects';
import type { RedirectSource } from '@foliwake/release-formats/site-config';
import type { ColumnRequest, RawRow, RawTable } from '@foliwake/tabular-core';

export const REDIRECT_COLUMNS: ColumnRequest[] = [
  { column: 'Source', localized: false },
  { column: 'Destination', localized: false },
  { column: 'Status', localized: false, optional: true },
];

export interface Position extends RedirectSource {
  row: number;
}

export interface LocatedRule extends RedirectRule {
  at: Position;
}

export interface Problem {
  code: string;
  at: Position;
  column: 'Source' | 'Destination' | 'Status' | null;
  fix: string;
  related?: Position;
}

export interface RedirectInput {
  suppressed?: ReadonlySet<string>;
  rows: LocatedRule[];
  errors: Problem[];
}

export function unreadable(from: RedirectSource, fix: string): Problem {
  return { code: 'REDIRECT_TABLE_INVALID', at: { ...from, row: 1 }, column: null, fix };
}

function cell(table: RawTable, row: RawRow, name: string): string | null {
  const raw = row.cells[table.columns.indexOf(name)];
  if (raw == null) return '';
  if (table.format === 'csv') return raw;
  const [kind, value] = JSON.parse(raw);
  if (kind === 's' && typeof value === 'string') return value;
  if (kind === 'n' && name === 'Status' && typeof value === 'number') return String(value);
  return null;
}

function targetAdvice(source: string, target: string | null, status: number) {
  if (status === 410) return 'Leave the destination empty for 410.';
  const path = parts(target ?? '').path;
  if (!isPattern(path)) return 'Give a safe local path starting with /.';
  if (!isPattern(source)) return 'Only a source with a star can use a star in its destination.';
  if (path.replace(/\/$/, '') === source) return 'Use a destination folder different from the source folder.';
  return 'Use a lower-case page folder ending in /* with no other star, such as /new/*.';
}

function addRow(input: RedirectInput, from: RedirectSource, table: RawTable, row: RawRow) {
  const path = cell(table, row, 'Source');
  const target = cell(table, row, 'Destination');
  const statusText = cell(table, row, 'Status');
  if (path === '' && target === '' && statusText === '') return;
  const at = { ...from, row: row.at };
  const source = path && redirectSource(path);
  const status = statusText === '' ? 301 : Number(statusText);
  if (!source) {
    const fix = 'Use a local path outside engine routes. A star takes an optional .html or one final segment.';
    input.errors.push({ code: 'REDIRECT_SOURCE_INVALID', at, column: 'Source', fix });
    return;
  }
  if (status !== 301 && status !== 302 && status !== 308 && status !== 410) {
    const fix = 'Use 301, 302, 308 or 410.';
    input.errors.push({ code: 'REDIRECT_STATUS_INVALID', at, column: 'Status', fix });
    return;
  }
  if (statusText !== '' && String(status) !== statusText) {
    input.errors.push({ code: 'REDIRECT_STATUS_INVALID', at, column: 'Status', fix: 'Write the three digits only.' });
    return;
  }
  const destination = target ? ruleDestination(source, target) : null;
  if (status === 410 ? target !== '' : !destination) {
    const fix = targetAdvice(source, target, status);
    input.errors.push({ code: 'REDIRECT_TARGET_INVALID', at, column: 'Destination', fix });
    return;
  }
  input.rows.push({ source, destination, status, at });
}

export function redirectRows(from: RedirectSource, table: RawTable): RedirectInput {
  const input: RedirectInput = { rows: [], errors: [] };
  const headers = table.headers ?? [];
  for (const { column, optional } of REDIRECT_COLUMNS) {
    if (optional && !headers.includes(column)) continue;
    if (headers.filter((h) => h === column).length !== 1 || !table.columns.includes(column)) {
      input.errors.push(unreadable(from, `Give the table one ${column} column and sync again.`));
    }
  }
  if (!input.errors.length) {
    for (const row of table.rows) addRow(input, from, table, row);
  }
  return input;
}
