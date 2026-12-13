// Records of a golden vector and the digest the independent decoder must reproduce.
import { createHash } from 'node:crypto';

const fromHex = (text) => new Uint8Array(Buffer.from(text, 'hex'));

function compare(a, b) {
  return Buffer.compare(Buffer.from(a.key), Buffer.from(b.key));
}

function rowRecords(vector, lib) {
  const meta = { ...vector.meta, format: 'fwix/2', writer: lib.WRITER_PROFILE };
  const groups = new Map();
  for (const row of vector.rows) {
    const key = lib.rowKey(meta.key, row);
    const id = Buffer.from(key).toString('hex');
    if (!groups.has(id)) groups.set(id, { key, rows: [] });
    groups.get(id).rows.push(row);
  }
  const group = meta.payload === 'row-json-group/1';
  return [...groups.values()].map(({ key, rows }) => {
    if (!group && rows.length > 1) throw new Error(`vector ${vector.name}: duplicate key`);
    return { key, payload: group ? lib.encodeGroup(meta, rows) : lib.encodeRow(meta, rows[0]) };
  });
}

/** The records of a vector in key order, as the writer takes them. */
export function vectorRecords(vector, lib) {
  const records =
    vector.rows !== undefined
      ? rowRecords(vector, lib)
      : vector.records.map((r) => ({ key: fromHex(r.key), payload: fromHex(r.payload) }));
  return records.sort(compare);
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

/** SHA-256 over every record: 4-byte key length, key, 4-byte payload length, payload (big-endian lengths). */
export function recordsDigest(records) {
  const hash = createHash('sha256');
  for (const { key, payload } of records)
    hash.update(u32(key.length)).update(key).update(u32(payload.length)).update(payload);
  return hash.digest('hex');
}

export async function buildVector(vector, lib) {
  return lib.writeIndexedFile(vector.meta, vectorRecords(vector, lib), vector.blockSize);
}
