// The columns and cells of `derive` (docs/contracts/structured-content.md §5.1, §5.4): where each model field's cells
// are in a raw table, and a cell as a source value of the typed columns. Moved out of derive.ts.
import { TabularError, type TabularErrorCode } from '../errors.js';
import { JsonTextProblem, parseJsonKeepingNumbers, scanJsonText } from '../json-text.js';
import { LIMITS } from '../limits.js';
import type { SourceValue } from '../normalize.js';
import type { Collection } from './collection.js';
import type { ModelField } from './model-field.js';
import type { Model } from './model.js';
import { LANGUAGE } from './names.js';
import { compilePattern, type Pattern } from './pattern.js';
import { CellRule, sheetSource } from './sheet-cells.js';
import type { RawRow, RawTable } from './table.js';

/** Where one field's cells are: one column, or one column per language (CSV `Title.en`, `Title.ka`). */
export type Cells = { kind: 'one'; column: string; index: number } | { kind: 'languages'; columns: [string, number][] };

export interface FieldReader {
  field: ModelField;
  /** The mapped column as the collection names it. */
  column: string;
  cells: Cells;
  pattern: Pattern | null;
}

/** A broken rule of one row. */
export class RowProblem extends Error {
  constructor(
    readonly column: string,
    rule: string,
  ) {
    super(rule);
  }
}

export function refuse(code: TabularErrorCode, label: string, message: string): TabularError {
  return new TabularError(code, `${label}: ${message}`);
}

// ---- 1. columns

export function columnOf(collection: Collection, field: ModelField): string {
  return Object.hasOwn(collection.fields, field.name) ? collection.fields[field.name]! : field.name;
}

function needsSync(label: string, column: string): TabularError {
  return refuse(
    'COLLECTION_NEEDS_SYNC',
    label,
    `the column "${column}" was not read by the last sync (the code that read it did not map it); sync the source`,
  );
}

function csvLanguages(table: RawTable, column: string, label: string): Cells {
  const prefix = `${column}.`;
  const headers = table.headers!.filter((h) => h.startsWith(prefix) && LANGUAGE.test(h.slice(prefix.length)));
  if (headers.length === 0) throw refuse('COLLECTION_HEADER', label, `no column "${column}.<language>"`);
  const columns = headers.map((header): [string, number] => {
    const index = table.columns.indexOf(header);
    if (index < 0) throw needsSync(label, header);
    return [header.slice(prefix.length), index];
  });
  return { kind: 'languages', columns };
}

function csvOne(table: RawTable, column: string, label: string): Cells {
  const count = table.headers!.filter((h) => h === column).length;
  if (count === 0) throw refuse('COLLECTION_HEADER', label, `no column "${column}" in the header row`);
  if (count > 1) throw refuse('COLLECTION_HEADER', label, `the header row has the column "${column}" ${count} times`);
  const index = table.columns.indexOf(column);
  if (index < 0) throw needsSync(label, column);
  return { kind: 'one', column, index };
}

function cellsOf(table: RawTable, field: ModelField, column: string, label: string): Cells {
  if (table.headers !== null)
    return field.localized ? csvLanguages(table, column, label) : csvOne(table, column, label);
  const index = table.columns.indexOf(column);
  if (index < 0) throw needsSync(label, column);
  return { kind: 'one', column, index };
}

export function readersOf(table: RawTable, model: Model, collection: Collection, label: string): FieldReader[] {
  return model.fields.map((field) => {
    const column = columnOf(collection, field);
    const pattern = field.checks.pattern === null ? null : compilePattern(field.checks.pattern);
    return { field, column, cells: cellsOf(table, field, column, label), pattern };
  });
}

// ---- cells as source values

/** A Sheet cell as a value of its field's type (§5.7); a rule it breaks is a row problem of its column. */
function sheetCell(table: RawTable, cell: string | null, column: string, field: ModelField): SourceValue {
  try {
    return sheetSource(cell, field, table.timeZone!);
  } catch (error) {
    if (error instanceof CellRule) throw new RowProblem(column, error.message);
    throw new RowProblem(column, 'the stored cell is damaged');
  }
}

/**
 * A cell as a source value. Every cell is read in NFC (§5.4): a CSV cell's text, and the JSON text of a JSON cell,
 * member names included, which is checked again for a member name twice after that normalization. A Sheet cell is
 * typed: it becomes the value a JSON cell of `field`'s type would be (sheet-cells.ts).
 */
export function sourceOf(table: RawTable, cell: string | null, column: string, field: ModelField): SourceValue {
  if (table.format === 'sheet') return sheetCell(table, cell, column, field);
  const text = cell === null ? null : cell.normalize('NFC');
  if (table.format === 'csv') return { kind: 'csv', text: text ?? undefined };
  if (text === null) return { kind: 'json', value: undefined };
  try {
    scanJsonText(text, { maxDepth: LIMITS.jsonDepth + 1 });
    return { kind: 'json', value: parseJsonKeepingNumbers(text) };
  } catch (error) {
    if (error instanceof JsonTextProblem) throw new RowProblem(column, error.message);
    throw new RowProblem(column, 'the stored cell is not JSON');
  }
}

function isEmptyCell(cell: string | null): boolean {
  return cell === null || cell === '';
}

/** Every cell a row's fields read is empty: the row is skipped. */
export function isEmptyRow(row: RawRow, readers: readonly FieldReader[]): boolean {
  return readers.every(({ cells }) =>
    cells.kind === 'one'
      ? isEmptyCell(row.cells[cells.index]!)
      : cells.columns.every(([, i]) => isEmptyCell(row.cells[i]!)),
  );
}
