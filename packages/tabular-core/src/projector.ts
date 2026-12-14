// One input row → one record of a file (or nothing, when the row is not public). Applies P2 (publicness, checked
// on every row), the typed columns, P6 (secrets, before serialization) and the row limits. A refusal names the
// row ordinal and the column, never a value (P7).
import {
  canonicalJson,
  encodeRow,
  IndexedFileError,
  type JsonValue,
  type Meta,
  primaryKeyBytes,
  type Row,
  rowKey,
  WRITER_PROFILE,
} from '@foliwake/indexed-file';

import type { Publicness } from './dataset.js';
import { rowInvalid, TabularError } from './errors.js';
import { LIMITS } from './limits.js';
import { normalizeValue, type SourceValue, ValueProblem } from './normalize.js';
import type { AcceptedFilePlan } from './schema.js';

/** One row of the input: its fields by source column name. */
export interface SourceRow {
  fieldCount: number;
  get(sourceColumn: string): SourceValue;
}

/** The record of a row: its key and, for `row-json/1`, its payload; for a group, the row and its primary key. */
export interface ProjectedRow {
  key: Uint8Array;
  /** The canonical JSON of the row object (the payload of `row-json/1`, an element of a group). */
  row: Uint8Array;
  /** The encoded primary key, for groups; null otherwise. */
  primaryKey: Uint8Array | null;
}

/** P6: true when `text` contains a credential value or registered secret. Answers yes or no, never the value. */
export type LeaksSecret = (text: string) => boolean;

function isPublic(rule: Publicness, row: SourceRow): boolean {
  if (rule.kind === 'acknowledge') return true;
  const source = row.get(rule.column);
  if (source.kind === 'json') return source.value === rule.equals;
  return source.text !== undefined && source.text === String(rule.equals);
}

/** Every scalar (string, number, boolean) and object key inside a value, as text: what P6 compares. */
function* texts(value: JsonValue): Generator<string> {
  if (typeof value === 'string') yield value;
  else if (value === null || typeof value === 'number' || typeof value === 'boolean') yield String(value);
  else if (Array.isArray(value)) for (const item of value) yield* texts(item);
  else if (value !== null && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      yield key;
      yield* texts(inner);
    }
  }
}

/** The exact canonical UTF-8 size of one member (`"name":value,`), its value at most one field. */
function memberBytes(name: string, value: JsonValue): number {
  return UTF8.encode(`${canonicalJson(name)}:${canonicalJson(value)},`).length;
}

const UTF8 = new TextEncoder();

export class RowProjector {
  private readonly meta: Meta;

  constructor(
    private readonly plan: AcceptedFilePlan,
    private readonly leaksSecret: LeaksSecret | null,
  ) {
    // The policy boundary: only a plan whose schema was accepted (P8) projects rows.
    if (plan.accepted !== true) throw new TabularError('SCHEMA_NOT_ACCEPTED', 'a file plan without an accepted schema');
    this.meta = { ...plan.meta, format: 'fwix/2', writer: WRITER_PROFILE };
  }

  /** The record of the row, or null when the row is not public. `ordinal` is its 1-based data row number. */
  project(row: SourceRow, ordinal: number): ProjectedRow | null {
    if (row.fieldCount > LIMITS.fieldsPerRow) throw rowInvalid(ordinal, `more than ${LIMITS.fieldsPerRow} fields`);
    if (!isPublic(this.plan.dataset.public, row)) return null;
    const values = this.normalize(row, ordinal);
    this.checkSecrets(values, ordinal);
    this.checkSize(values, ordinal);
    return this.encode(values, ordinal);
  }

  /** The normalized row, in a prototype-free object, held to the row size while it grows. */
  private normalize(row: SourceRow, ordinal: number): Row {
    const values = Object.create(null) as Row;
    for (const column of this.plan.columns) {
      try {
        values[column.name] = normalizeValue(column, row.get(column.from));
      } catch (error) {
        if (error instanceof ValueProblem) throw rowInvalid(ordinal, `column "${column.name}": ${error.message}`);
        throw error;
      }
    }
    return values;
  }

  /** The row's exact canonical size, member by member, before its payload is made. */
  private checkSize(values: Row, ordinal: number): void {
    let bytes = 1;
    for (const [name, value] of Object.entries(values)) {
      bytes += memberBytes(name, value);
      if (bytes > LIMITS.rowBytes) throw rowInvalid(ordinal, `a normalized row over ${LIMITS.rowBytes} bytes`);
    }
  }

  private checkSecrets(values: Row, ordinal: number): void {
    if (this.leaksSecret === null) return;
    for (const [name, value] of Object.entries(values)) {
      for (const text of texts(value)) {
        if (!this.leaksSecret(text)) continue;
        const message = `row ${ordinal}: column "${name}" holds a configured credential or secret (P6)`;
        throw new TabularError('SECRET_IN_ROW', message);
      }
    }
  }

  private encode(values: Row, ordinal: number): ProjectedRow {
    try {
      const key = rowKey(this.meta.key, values);
      const group = this.meta.payload === 'row-json-group/1';
      const row = encodeRow(this.meta, values);
      if (row.length > LIMITS.rowBytes) throw rowInvalid(ordinal, `a normalized row over ${LIMITS.rowBytes} bytes`);
      return { key, row, primaryKey: group ? primaryKeyBytes(this.meta, values) : null };
    } catch (error) {
      if (error instanceof IndexedFileError) throw rowInvalid(ordinal, error.message);
      throw error;
    }
  }
}
