// The inputs of the golden vectors: fixed rows or records, or a fixed rule that makes them. Used by
// build-vectors.mjs (writes the .fwix files and vectors.json) and by the tests (rebuild and compare bytes).
import { createHash } from 'node:crypto';

function sha256(text) {
  return createHash('sha256').update(text).digest();
}

const hex = (bytes) => Buffer.from(bytes).toString('hex');

/** 300 records with hash64 keys and opaque payloads of 0 to 39 bytes, sorted by key. */
function hashRecords() {
  const records = [];
  for (let i = 0; i < 300; i += 1) {
    const payload = Buffer.concat([sha256(`payload ${i}`), sha256(`more ${i}`)]).subarray(0, i % 40);
    records.push({ key: hex(sha256(`key ${i}`).subarray(0, 8)), payload: hex(payload) });
  }
  return records.sort((a, b) => (a.key < b.key ? -1 : 1));
}

/** 70 000 bytes of a SHA-256 chain: incompressible, so fflate's member would pass the bound (stored blocks). */
function incompressible() {
  const parts = [];
  for (let i = 0; parts.length * 32 < 70_000; i += 1) parts.push(sha256(`stored ${i}`));
  return hex(Buffer.concat(parts).subarray(0, 70_000));
}

/** Rows whose 1 006-byte keys force two index levels at the smallest block size. */
function longKeyRows() {
  const rows = [];
  for (let i = 0; i < 600; i += 1) rows.push({ id: `${String(i).padStart(6, '0')}${'x'.repeat(1000)}` });
  return rows;
}

export const VECTORS = [
  {
    name: 'string-row',
    blockSize: 4096,
    meta: {
      key: [{ name: 'id', type: 'string' }],
      payload: 'row-json/1',
      columns: [
        { name: 'id', type: 'string' },
        { name: 'name', type: 'string' },
        { name: 'price', type: 'decimal' },
        { name: 'stock', type: 'int' },
        { name: 'active', type: 'bool' },
        { name: 'opened', type: 'date' },
        { name: 'checked', type: 'datetime' },
        { name: 'extra', type: 'json' },
      ],
      tag: 'vectors/string-row',
    },
    rows: [
      {
        id: 'a',
        name: 'Alpha',
        price: '1.50',
        stock: 3,
        active: true,
        opened: '2024-02-29',
        checked: '2026-12-14T10:00Z',
        extra: null,
      },
      {
        id: 'b',
        name: 'Bäckerei',
        price: '-0.05',
        stock: -7,
        active: false,
        opened: null,
        checked: '2026-12-14T10:00:05.123+04:00',
        extra: { z: [1, 2.5, 'x'], a: { b: null } },
      },
      {
        id: 'ab',
        name: '',
        price: '1000',
        stock: 9007199254740991,
        active: null,
        opened: '1999-12-31',
        checked: null,
        extra: 1e21,
      },
      {
        id: 'Ω',
        name: 'line\nbreak "quoted" \u0001',
        price: null,
        stock: null,
        active: true,
        opened: null,
        checked: null,
        extra: '😀',
      },
      {
        id: 'a\u0000',
        name: 'nul in key',
        price: '0',
        stock: 0,
        active: false,
        opened: null,
        checked: null,
        extra: [],
      },
    ],
  },
  {
    name: 'hash64-bytes',
    blockSize: 4096,
    meta: { key: [{ name: 'position', type: 'hash64' }], payload: 'bytes', tag: 'vectors/hash64-bytes' },
    records: hashRecords(),
  },
  {
    name: 'stored-fallback',
    blockSize: 4096,
    meta: { key: [{ name: 'k', type: 'u32' }], payload: 'bytes', tag: 'vectors/stored-fallback' },
    records: [
      { key: '00000001', payload: incompressible() },
      { key: '00000002', payload: '00' },
    ],
  },
  {
    name: 'composite-timetable',
    blockSize: 4096,
    meta: {
      key: [
        { name: 'stop', type: 'string' },
        { name: 'day', type: 'u32' },
        { name: 'time', type: 'i64' },
        { name: 'trip', type: 'string' },
      ],
      payload: 'row-json/1',
      columns: [
        { name: 'stop', type: 'string' },
        { name: 'day', type: 'int' },
        { name: 'time', type: 'int' },
        { name: 'trip', type: 'string' },
      ],
      tag: 'vectors/composite',
    },
    rows: [
      { stop: 'S1', day: 20261214, time: 540, trip: 't1' },
      { stop: 'S1', day: 20261214, time: -60, trip: 't0' },
      { stop: 'S1', day: 20261215, time: 0, trip: 't9' },
      { stop: 'S10', day: 0, time: 9007199254740991, trip: 'a' },
      { stop: 'S1\u0000x', day: 4294967295, time: -9007199254740991, trip: 'b' },
      { stop: 'S', day: 1, time: 1, trip: '' },
    ],
  },
  {
    name: 'u64-fixed',
    blockSize: 4096,
    meta: {
      key: [{ name: 'n', type: 'u64' }],
      payload: 'row-json/1',
      columns: [
        { name: 'n', type: 'int' },
        { name: 'label', type: 'string' },
      ],
      tag: 'vectors/u64',
    },
    rows: [0, 1, 255, 256, 65536, 2 ** 32, 9007199254740991].map((n) => ({ n, label: `n${n}` })),
  },
  {
    name: 'bytes-key',
    blockSize: 4096,
    meta: { key: [{ name: 'k', type: 'bytes', width: 4 }], payload: 'bytes', tag: 'vectors/bytes-key' },
    records: [
      { key: '00000000', payload: '' },
      { key: '0000ff00', payload: '00' },
      { key: 'ffffffff', payload: 'deadbeef' },
    ],
  },
  {
    name: 'geo-stores',
    blockSize: 4096,
    meta: {
      key: [
        { name: 'cell', type: 'geo', scheme: 'geohash-bits/1', bits: 28, lat: 'lat', lng: 'lng' },
        { name: 'id', type: 'string' },
      ],
      payload: 'row-json/1',
      columns: [
        { name: 'id', type: 'string' },
        { name: 'lat', type: 'decimal' },
        { name: 'lng', type: 'decimal' },
      ],
      tag: 'vectors/geo',
    },
    rows: [
      { id: 'tbilisi', lat: '41.7151', lng: '44.8271' },
      { id: 'north-pole', lat: '90', lng: '0' },
      { id: 'south-pole', lat: '-90', lng: '0' },
      { id: 'east-edge', lat: '0', lng: '180' },
      { id: 'west-edge', lat: '0', lng: '-180' },
      { id: 'origin', lat: '0', lng: '0' },
      { id: 'origin-2', lat: '0.0000001', lng: '-0.0000001' },
      { id: 'below-180', lat: '89.99999999999999', lng: '179.99999999999997' },
    ],
  },
  {
    name: 'group',
    blockSize: 4096,
    meta: {
      key: [{ name: 'city', type: 'string' }],
      payload: 'row-json-group/1',
      columns: [
        { name: 'city', type: 'string' },
        { name: 'id', type: 'int' },
        { name: 'name', type: 'string' },
      ],
      primaryKey: ['id'],
      tag: 'vectors/group',
    },
    rows: [
      { city: 'Batumi', id: 7, name: 'Seven' },
      { city: 'Tbilisi', id: 3, name: 'Three' },
      { city: 'Batumi', id: -2, name: 'Minus two' },
      { city: 'Tbilisi', id: 1, name: 'One' },
      { city: 'Kutaisi', id: 5, name: 'Five' },
    ],
  },
  {
    name: 'empty',
    blockSize: 16384,
    meta: {
      key: [{ name: 'id', type: 'string' }],
      payload: 'row-json/1',
      columns: [{ name: 'id', type: 'string' }],
      tag: 'vectors/empty',
    },
    rows: [],
  },
  {
    name: 'two-levels',
    blockSize: 4096,
    meta: {
      key: [{ name: 'id', type: 'string' }],
      payload: 'row-json/1',
      columns: [{ name: 'id', type: 'string' }],
      tag: 'vectors/two-levels',
    },
    rows: longKeyRows(),
  },
];
