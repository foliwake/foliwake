// Sorted entries → the records a writer takes. Two rows with the same key are an error, unless the file groups
// rows (`row-json-group/1`): then rows that share a key become one record, ordered by primary key, which no two of
// them may share. Messages name row numbers, never keys or values.
import { compareBytes, keyWidth, MAX_RECORD_BYTES, varintLength } from '@foliwake/indexed-file';
import { type FilePlan, TabularError } from '@foliwake/tabular-core';

import type { SortEntry } from './external-sort.js';

export interface RecordOut {
  key: Uint8Array;
  payload: Uint8Array;
}

const OPEN = Uint8Array.of(0x5b);
const COMMA = Uint8Array.of(0x2c);
const CLOSE = Uint8Array.of(0x5d);

function duplicate(a: SortEntry, b: SortEntry, what: string): TabularError {
  const rows: [number, number] = [Math.min(a.ordinal, b.ordinal), Math.max(a.ordinal, b.ordinal)];
  const message = `rows ${rows[0]} and ${rows[1]} have the same ${what}`;
  return new TabularError('ROW_INVALID', message, { kind: 'same-key', rows });
}

async function* singleRecords(entries: AsyncIterable<SortEntry>): AsyncGenerator<RecordOut> {
  let previous: SortEntry | null = null;
  for await (const entry of entries) {
    if (previous !== null && compareBytes(previous.key, entry.key) === 0) throw duplicate(previous, entry, 'key');
    previous = entry;
    yield { key: entry.key, payload: entry.row };
  }
}

/** The canonical JSON array of a group's rows (each already canonical, in primary-key order). */
function groupPayload(rows: SortEntry[]): Uint8Array {
  const parts: Uint8Array[] = [OPEN];
  rows.forEach((entry, i) => parts.push(...(i === 0 ? [entry.row] : [COMMA, entry.row])));
  parts.push(CLOSE);
  return new Uint8Array(Buffer.concat(parts));
}

/** A group's rows, with the exact size of the record the writer will encode from them. */
class Group {
  rows: SortEntry[] = [];
  private payload = 2;

  constructor(private readonly keyWidth: number) {}

  /** The encoded record: key length (variable keys only), key, payload length, payload `[row,row]`. */
  private recordBytes(key: Uint8Array, payload: number): number {
    const keyField = this.keyWidth === 0 ? varintLength(key.length) + key.length : key.length;
    return keyField + varintLength(payload) + payload;
  }

  add(entry: SortEntry): void {
    const last = this.rows[this.rows.length - 1];
    if (last !== undefined && compareBytes(last.primaryKey, entry.primaryKey) === 0) {
      throw duplicate(last, entry, 'key and primary key');
    }
    const payload = this.payload + entry.row.length + (this.rows.length > 0 ? 1 : 0);
    if (this.recordBytes(entry.key, payload) > MAX_RECORD_BYTES) {
      throw new TabularError('ROW_INVALID', `the group of row ${entry.ordinal} is larger than 1 MiB`);
    }
    this.payload = payload;
    this.rows.push(entry);
  }
}

async function* groupRecords(entries: AsyncIterable<SortEntry>, keyWidth: number): AsyncGenerator<RecordOut> {
  let group = new Group(keyWidth);
  for await (const entry of entries) {
    const first = group.rows[0];
    if (first !== undefined && compareBytes(first.key, entry.key) !== 0) {
      yield { key: first.key, payload: groupPayload(group.rows) };
      group = new Group(keyWidth);
    }
    group.add(entry);
  }
  const first = group.rows[0];
  if (first !== undefined) yield { key: first.key, payload: groupPayload(group.rows) };
}

/** Counts the entries that pass, so the build can check that every sorted row reached the writer. */
async function* counted(entries: AsyncIterable<SortEntry>, tally: { entries: number }): AsyncGenerator<SortEntry> {
  for await (const entry of entries) {
    tally.entries += 1;
    yield entry;
  }
}

export function groupedRecords(plan: FilePlan, entries: AsyncIterable<SortEntry>, tally: { entries: number }) {
  const all = counted(entries, tally);
  return plan.meta.payload === 'row-json-group/1' ? groupRecords(all, keyWidth(plan.meta.key)) : singleRecords(all);
}
