// Records and data blocks (spec §5): `[key length]` key, payload length, payload; whole records in key order.
import { MAX_RECORD_BYTES } from './constants.js';
import { Cursor, type KeyShape } from './cursor.js';
import { damaged } from './errors.js';
import { type Interval, KeyOrder } from './interval.js';
import { encodeVarint, varintLength } from './varint.js';

export interface FileRecord {
  key: Uint8Array;
  payload: Uint8Array;
}

export type { KeyShape } from './cursor.js';

/** The encoded length of a record, computed before anything is allocated. */
export function recordLength(keyLength: number, payloadLength: number, keyWidth: number): number {
  const keyField = keyWidth === 0 ? varintLength(keyLength) + keyLength : keyLength;
  return keyField + varintLength(payloadLength) + payloadLength;
}

/** The bytes of one record: key length (variable keys only), key, payload length, payload. */
export function encodeRecord(record: FileRecord, keyWidth: number): Uint8Array {
  const keyLength = keyWidth === 0 ? encodeVarint(record.key.length) : new Uint8Array(0);
  const payloadLength = encodeVarint(record.payload.length);
  const out = new Uint8Array(keyLength.length + record.key.length + payloadLength.length + record.payload.length);
  out.set(keyLength, 0);
  out.set(record.key, keyLength.length);
  out.set(payloadLength, keyLength.length + record.key.length);
  out.set(record.payload, out.length - record.payload.length);
  return out;
}

/**
 * Parses one inflated block: whole records, keys rising strictly inside the block's interval, the first one
 * equal to the key the index lists, no record over 1 MiB, nothing left over.
 */
export function parseBlock(block: Uint8Array, shape: KeyShape, interval: Interval, where: string): FileRecord[] {
  const cursor = new Cursor(block, where);
  const order = new KeyOrder(interval, where);
  const records: FileRecord[] = [];
  while (!cursor.done) {
    const start = cursor.pos;
    const key = cursor.key(shape);
    const payload = cursor.take(cursor.varint());
    if (cursor.pos - start > MAX_RECORD_BYTES) throw damaged(`${where}: a record is larger than 1 MiB`);
    order.next(key);
    records.push({ key, payload });
  }
  if (records.length === 0) throw damaged(`${where}: a block is empty`);
  return records;
}
