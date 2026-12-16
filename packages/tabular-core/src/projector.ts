// One input row → one record of a file (or nothing, when the row is not public). Applies P2 (publicness, checked
// on every row), the typed columns, P6 (secrets, before the row's payload is made) and the row limits. A refusal
// names the row ordinal and the column, never a value (P7).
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
import { MissingValue, normalizeValue, type SourceValue, ValueProblem } from './normalize.js';
import { type AcceptedFilePlan, isAcceptedPlan } from './schema.js';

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
  else if (Array.isArray(value)) {
    for (const item of value) yield* texts(item);
  } else if (value !== null && typeof value === 'object') {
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

function emptyValue(ordinal: number, column: string, rule: string): TabularError {
  const message = `row ${ordinal}: column "${column}": ${rule}`;
  return new TabularError('ROW_INVALID', message, { kind: 'empty', rows: [ordinal], column });
}

export class RowProjector {
  private readonly meta: Meta;

  constructor(
    private readonly plan: AcceptedFilePlan,
    private readonly leaksSecret: LeaksSecret | null,
  ) {
    // The policy boundary: only a plan that acceptedPlans() issued (P8 passed) projects rows; a copy does not.
    if (!isAcceptedPlan(plan))
      throw new TabularError('SCHEMA_NOT_ACCEPTED', 'a file plan acceptedPlans() did not issue');
    this.meta = { ...plan.meta, format: 'fwix/2', writer: WRITER_PROFILE };
  }

  /** The record of the row, or null when the row is not public. `ordinal` is its 1-based data row number. */
  project(row: SourceRow, ordinal: number): ProjectedRow | null {
    if (row.fieldCount > LIMITS.fieldsPerRow) throw rowInvalid(ordinal, `more than ${LIMITS.fieldsPerRow} fields`);
    if (!isPublic(this.plan.dataset.public, row)) return null;
    return this.encode(this.normalize(row, ordinal), ordinal);
  }

  /**
   * The normalized row, column by column: each value is checked for secrets (P6) and counted, in exact canonical
   * UTF-8 bytes, before the next one is made, so a row stops at its first secret or at the row size.
   */
  private normalize(row: SourceRow, ordinal: number): Row {
    const values = Object.create(null) as Row;
    let bytes = 1;
    for (const column of this.plan.columns) {
      const value = this.value(column, row, ordinal);
      this.checkSecrets(column.name, value, ordinal);
      bytes += memberBytes(column.name, value);
      if (bytes > LIMITS.rowBytes) throw rowInvalid(ordinal, `a normalized row over ${LIMITS.rowBytes} bytes`);
      values[column.name] = value;
    }
    return values;
  }

  private value(column: AcceptedFilePlan['columns'][number], row: SourceRow, ordinal: number): JsonValue {
    try {
      return normalizeValue(column, row.get(column.from));
    } catch (error) {
      if (error instanceof MissingValue) throw emptyValue(ordinal, column.name, error.message);
      if (error instanceof ValueProblem) throw rowInvalid(ordinal, `column "${column.name}": ${error.message}`);
      throw error;
    }
  }

  private checkSecrets(name: string, value: JsonValue, ordinal: number): void {
    if (this.leaksSecret === null) return;
    for (const text of texts(value)) {
      if (!this.leaksSecret(text)) continue;
      throw new TabularError(
        'SECRET_IN_ROW',
        `row ${ordinal}: column "${name}" holds a configured credential or secret (P6)`,
        { kind: 'secret', rows: [ordinal], column: name },
      );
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
