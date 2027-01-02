import type { JsonValue } from '@foliwake/indexed-file';
import { TabularError } from '../errors.js';
import type { Collection } from './collection.js';
import { columnOf } from './derive-cells.js';
import type { Model } from './model.js';
import { RowSink } from './row-sink.js';
import { type RawTable, TABLE_LIMITS, TABLE_SCHEMA, tableBytes, type WorkOptions } from './table.js';

/** An input record from documents. Values are typed JSON by model field; localized values are language maps. */
export interface DocumentRow {
  path: string;
  fields: Record<string, JsonValue>;
}

/** Uses the same private cell representation as a JSON table, preserving source order and model validation. */
export function readDocumentRows(
  rows: readonly DocumentRow[],
  model: Model,
  collection: Collection,
  options: WorkOptions = {},
): RawTable {
  const byColumn = new Map<string, string[]>();
  const modelFields = new Set<string>();
  for (const field of model.fields) {
    const column = columnOf(collection, field);
    const names = byColumn.get(column) ?? [];
    names.push(field.name);
    byColumn.set(column, names);
    modelFields.add(field.name);
  }
  const columns = [...byColumn.keys()].sort();
  const sink = new RowSink(TABLE_LIMITS, options.signal);
  sink.charge(columns);
  options.signal?.throwIfAborted();
  for (const [index, row] of rows.entries()) {
    sink.checkRoom(index + 1);
    const unknown = Object.keys(row.fields).find((name) => !modelFields.has(name));
    if (unknown !== undefined)
      throw new TabularError('ROW_INVALID', `${row.path}: an unmapped model field was supplied`);
    const cells = columns.map((column) => {
      const values = byColumn.get(column)!.map((field) => {
        const value = Object.hasOwn(row.fields, field) ? row.fields[field] : null;
        return value == null ? null : JSON.stringify(value);
      });
      if (values.some((value) => value !== values[0])) {
        throw new TabularError('ROW_INVALID', `${row.path}: fields mapped to one column disagree`);
      }
      return values[0]!;
    });
    sink.add({ at: index + 1, cells });
  }
  const table: RawTable = { schema: TABLE_SCHEMA, format: 'json', headers: null, columns, rows: sink.rows };
  if (tableBytes(table).byteLength > TABLE_LIMITS.maxTableBytes) {
    throw new TabularError(
      'COLLECTION_TOO_LARGE',
      `the columns read hold more than ${TABLE_LIMITS.maxTableBytes} bytes`,
    );
  }
  return table;
}
