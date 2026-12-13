// Properties of format 2: write → read gives the input back for random records, key types, payload sizes and
// block sizes; the bytes depend only on the records; composite keys sort as their tuples; the decoder matches
// zlib; the writer refuses what the format cannot hold.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import zlib from 'node:zlib';

import * as lib from '@foliwake/indexed-file';

import { bytesSource, enc } from './craft.js';

const T = { timeout: 120_000 };

/** A small seeded generator (mulberry32), so every run sees the same cases. */
function random(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  const bytes = (n) => Uint8Array.from({ length: n }, () => int(256));
  return { next, int, bytes, pick: (list) => list[int(list.length)] };
}

const KEY_SPECS = [
  { key: [{ name: 'k', type: 'bytes', width: 8 }], make: (r) => r.bytes(8) },
  { key: [{ name: 'k', type: 'bytes', width: 3 }], make: (r) => r.bytes(3) },
  { key: [{ name: 'k', type: 'string' }], make: (r) => enc.encode(`k${r.int(1e9)}${'x'.repeat(r.int(40))}`) },
  {
    key: [
      { name: 'a', type: 'string' },
      { name: 'b', type: 'u32' },
    ],
    make: (r) =>
      lib.encodeKey(
        [
          { name: 'a', type: 'string' },
          { name: 'b', type: 'u32' },
        ],
        [`s\u0000${r.int(50)}`, r.int(2 ** 32)],
      ),
  },
];

function sortUnique(records) {
  records.sort((a, b) => lib.compareBytes(a.key, b.key));
  return records.filter((r, i) => i === 0 || lib.compareBytes(records[i - 1].key, r.key) !== 0);
}

function randomRecords(r, spec, count) {
  const records = [];
  for (let i = 0; i < count; i += 1) {
    const size = r.next() < 0.02 ? 20_000 + r.int(60_000) : r.int(200);
    records.push({ key: spec.make(r), payload: r.bytes(size) });
  }
  return sortUnique(records);
}

async function collect(iterable) {
  const out = [];
  for await (const item of iterable) out.push(item);
  return out;
}

function sameRecords(actual, expected) {
  assert.equal(actual.length, expected.length);
  actual.forEach((record, i) => {
    assert.deepEqual(record.key, expected[i].key);
    assert.deepEqual(record.payload, expected[i].payload);
  });
}

test('write then read gives every record back: random keys, payloads and block sizes', T, async () => {
  for (let seed = 1; seed <= 24; seed += 1) {
    const r = random(seed);
    const spec = r.pick(KEY_SPECS);
    const records = randomRecords(r, spec, r.pick([0, 1, 2, 50, 700, 3000]));
    const blockSize = r.pick([4096, 8192, 16384, 65536]);
    const meta = { key: spec.key, payload: 'bytes', tag: 'prop/1' };
    const bytes = await lib.writeIndexedFile(meta, records, blockSize);
    const report = await lib.verifyIndexedFile(bytesSource(bytes));
    assert.equal(report.records, records.length, `seed ${seed}`);
    const file = await lib.openIndexedFile(bytesSource(bytes));
    sameRecords(await collect(file.scan()), records);
    for (const record of records.filter(() => r.next() < 0.2)) {
      assert.deepEqual((await file.get(record.key)).payload, record.payload);
    }
    const missing = spec.make(r);
    if (!records.some((x) => lib.compareBytes(x.key, missing) === 0)) assert.equal(await file.get(missing), null);
    if (records.length > 2) {
      const [i, j] = [r.int(records.length), r.int(records.length)].sort((a, b) => a - b);
      const range = await collect(file.scan({ from: records[i].key, to: records[j].key }));
      sameRecords(range, records.slice(i, j));
      sameRecords(await collect(file.scan({ from: records[i].key, limit: 2 })), records.slice(i, i + 2));
    }
  }
});

test('the same records give the same bytes: runs, sink timing and a streaming writer agree', T, async () => {
  const r = random(99);
  const records = randomRecords(r, KEY_SPECS[2], 2000);
  const meta = { key: KEY_SPECS[2].key, payload: 'bytes', tag: 'prop/1' };
  const first = await lib.writeIndexedFile(meta, records, 4096);
  const second = await lib.writeIndexedFile(
    meta,
    records.map((x) => ({ key: x.key.slice(), payload: x.payload.slice() })),
    4096,
  );
  assert.deepEqual(second, first);
  const data = [];
  const leaves = [];
  const slowSink = (list) => async (chunk) => {
    await new Promise((resolve) => setImmediate(resolve));
    list.push(chunk);
  };
  const writer = new lib.IndexedFileWriter({ meta, blockSize: 4096, onData: slowSink(data), onLeaf: slowSink(leaves) });
  for (const record of records) await writer.add(record.key, record.payload);
  const { head, header } = await writer.finish();
  const streamed = Buffer.concat([head, ...(header.levels === 2 ? leaves : []), ...data]);
  assert.deepEqual(new Uint8Array(streamed), first);
});

test('two levels when the root outgrows one page, and an error when it outgrows the opening window', T, async () => {
  const meta = { key: [{ name: 'id', type: 'string' }], payload: 'bytes', tag: 'prop/1' };
  const pad = 'x'.repeat(1000);
  const compressible = Array.from({ length: 600 }, (_, i) => ({
    key: enc.encode(`${String(i).padStart(6, '0')}${pad}`),
    payload: new Uint8Array(1000),
  }));
  const two = await lib.writeIndexedFile(meta, compressible, 4096);
  assert.equal(lib.decodeHeader(two).levels, 2);
  assert.equal((await lib.verifyIndexedFile(bytesSource(two))).records, 600);
  const r = random(7);
  const noisy = sortUnique(
    Array.from({ length: 1500 }, () => ({
      key: enc.encode(Buffer.from(r.bytes(750)).toString('base64')),
      payload: new Uint8Array(1500),
    })),
  );
  await assert.rejects(lib.writeIndexedFile(meta, noisy, 4096), {
    code: 'INVALID_INPUT',
    message: /larger block size/,
  });
  const roomier = await lib.writeIndexedFile(meta, noisy, 65536);
  assert.ok(lib.decodeHeader(roomier).metaBytes + lib.decodeHeader(roomier).rootBytes + 96 <= 65536);
});

test('composite keys sort as their tuples, strings with NUL and prefixes included', T, () => {
  const key = [
    { name: 's', type: 'string' },
    { name: 'n', type: 'i64' },
    { name: 't', type: 'string' },
  ];
  const r = random(5);
  const strings = ['', 'a', 'a\u0000', 'a\u0000\u0000', 'a\u0001', 'ab', 'b', '\u0000', 'é', 'zÿ'];
  const tuples = Array.from({ length: 400 }, () => [
    r.pick(strings.filter(Boolean)),
    r.int(2001) - 1000,
    r.pick(strings),
  ]);
  const cmpText = (a, b) => lib.compareBytes(enc.encode(a), enc.encode(b));
  const byTuple = [...tuples].sort((a, b) => cmpText(a[0], b[0]) || a[1] - b[1] || cmpText(a[2], b[2]));
  const byBytes = [...tuples].sort((a, b) => lib.compareBytes(lib.encodeKey(key, a), lib.encodeKey(key, b)));
  assert.deepEqual(byBytes, byTuple);
});

test('integer and geo key components keep numeric order', T, () => {
  const values = [-9007199254740991, -65536, -1, 0, 1, 255, 256, 9007199254740991];
  const keys = values.map((v) => lib.encodeKey([{ name: 'n', type: 'i64' }], [v]));
  for (let i = 1; i < keys.length; i += 1) assert.ok(lib.compareBytes(keys[i - 1], keys[i]) < 0);
  assert.throws(() => lib.encodeKey([{ name: 'n', type: 'u32' }], [2 ** 32]), { code: 'INVALID_INPUT' });
  assert.throws(() => lib.encodeKey([{ name: 'n', type: 'hash64' }], ['ABCDEF0123456789']), { code: 'INVALID_INPUT' });
  assert.equal(lib.geoCell(90, 180, 2), lib.geoCell(90, -180, 2));
  assert.equal(lib.geoCell(-90, -180, 4), 0n);
  assert.equal(lib.geoCell(90, 179.9999, 4), 15n);
  assert.throws(() => lib.geoCell(91, 0, 28), { code: 'INVALID_INPUT' });
});

test('varints: round trip, shortest form, at most 8 bytes and 2^53 − 1', T, () => {
  for (const n of [0, 1, 127, 128, 16383, 16384, 2 ** 32, 2 ** 53 - 1]) {
    assert.equal(lib.readVarint(lib.encodeVarint(n), 0, 't').value, n);
  }
  assert.throws(() => lib.readVarint(Uint8Array.of(0x80, 0x00), 0, 't'), /shortest/);
  assert.throws(() => lib.readVarint(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f), 0, 't'), /2\^53/);
  assert.throws(() => lib.readVarint(Uint8Array.of(0x80), 0, 't'), /past the end/);
  assert.throws(() => lib.encodeVarint(2 ** 53), { code: 'INVALID_INPUT' });
});

test('canonical JSON: JCS order and numbers; refuses -0, non-NFC, lone surrogates, non-finite numbers', T, () => {
  assert.equal(
    lib.canonicalJson({ b: 1, a: [true, null, 'x'], é: 1e21, c: 0.1, d: -5e-7 }),
    '{"a":[true,null,"x"],"b":1,"c":0.1,"d":-5e-7,"é":1e+21}',
  );
  assert.equal(lib.canonicalJson({ '\u{1f600}': 1, '｡': 2 }), '{"\u{1f600}":1,"｡":2}');
  for (const bad of [-0, 'é', '\ud800', Number.NaN, Infinity, { k: undefined }, new Date(0)]) {
    assert.throws(() => lib.canonicalJson({ v: bad }), { code: 'INVALID_INPUT' });
  }
  assert.deepEqual(lib.parseCanonicalJson(enc.encode('{"a":[1,"b"]}'), 't', 4), { a: [1, 'b'] });
  for (const text of ['{"a":1,"a":1}', ' {}', '{"a":1.0}', '{"a":"\\u0041"}', '﻿{}', '{"b":1,"a":2}']) {
    assert.throws(() => lib.parseCanonicalJson(enc.encode(text), 't', 4), { code: 'DAMAGED' });
  }
});

function zlibMember(raw, options) {
  const deflated = zlib.deflateRawSync(raw, options);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(lib.crc32(raw), 0);
  trailer.writeUInt32LE(raw.length, 4);
  return new Uint8Array(Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]), deflated, trailer]));
}

test('the strict decoder inflates what zlib writes, every strategy and level, and matches CRC-32', T, () => {
  const r = random(3);
  const inputs = [
    new Uint8Array(0),
    r.bytes(1),
    r.bytes(70_000),
    enc.encode('abc'.repeat(30_000)),
    Uint8Array.from({ length: 50_000 }, (_, i) => (i * 7) % 13),
  ];
  const strategies = [
    zlib.constants.Z_DEFAULT_STRATEGY,
    zlib.constants.Z_FIXED,
    zlib.constants.Z_HUFFMAN_ONLY,
    zlib.constants.Z_RLE,
    zlib.constants.Z_FILTERED,
  ];
  for (const input of inputs) {
    assert.equal(lib.crc32(input), zlib.crc32(input));
    for (const level of [0, 1, 6, 9]) {
      for (const strategy of strategies) {
        const out = lib.gunzipMember(zlibMember(input, { level, strategy }), 1 << 20, 't');
        assert.deepEqual(out, input);
      }
    }
    assert.deepEqual(lib.gunzipMember(lib.gzipMember(input), 1 << 20, 't'), input);
  }
});

test('the writer refuses unsorted, duplicate and oversized input, and a meta the format cannot hold', T, async () => {
  const meta = { key: [{ name: 'id', type: 'string' }], payload: 'bytes', tag: 'w/1' };
  const record = (key, size = 1) => ({ key: enc.encode(key), payload: new Uint8Array(size) });
  const refuse = (m, records, pattern, blockSize) =>
    assert.rejects(lib.writeIndexedFile(m, records, blockSize), { code: 'INVALID_INPUT', message: pattern });
  await refuse(meta, [record('b'), record('a')], /not in key order/);
  await refuse(meta, [record('a'), record('a')], /same key/);
  await refuse(meta, [record('x'.repeat(1025))], /1 024 bytes/);
  await refuse(meta, [{ key: new Uint8Array(0), payload: new Uint8Array(0) }], /1 to 1 024/);
  await refuse(meta, [record('a', 1 << 20)], /larger than 1 MiB/);
  await refuse(meta, [], /power of two/, 5000);
  await refuse({ ...meta, key: [{ name: 'k', type: 'bytes', width: 4 }] }, [record('abc')], /4 bytes/);
  await refuse({ ...meta, tag: 'Upper' }, [], /meta.tag/);
  await refuse({ ...meta, payload: 'row-json/1' }, [], /columns/);
  await refuse({ ...meta, extra: true }, [], /unknown field/);
  const writer = new lib.IndexedFileWriter({ meta, onData: () => {}, onLeaf: () => {} });
  await writer.finish();
  await assert.rejects(writer.add(enc.encode('a'), new Uint8Array(0)), /finished/);
});

test('row helpers: types, groups and the key of a row', T, async () => {
  const meta = {
    format: 'fwix/2',
    writer: 'fwix-writer/1',
    key: [{ name: 'city', type: 'string' }],
    payload: 'row-json-group/1',
    columns: [
      { name: 'city', type: 'string' },
      { name: 'id', type: 'int' },
      { name: 'on', type: 'date' },
    ],
    primaryKey: ['id'],
    tag: 'g/1',
  };
  assert.throws(() => lib.encodeRow(meta, { city: 'a', id: 1.5, on: null }), /does not hold a int/);
  assert.throws(() => lib.encodeRow(meta, { city: 'a', id: 1, on: '2023-02-29' }), /does not hold a date/);
  assert.throws(
    () =>
      lib.encodeGroup(meta, [
        { city: 'a', id: 1, on: null },
        { city: 'a', id: 1, on: null },
      ]),
    /share a primary key/,
  );
  const payload = lib.encodeGroup(meta, [
    { city: 'a', id: 2, on: null },
    { city: 'a', id: -1, on: '2024-02-29' },
  ]);
  assert.equal(
    new TextDecoder().decode(payload),
    '[{"city":"a","id":-1,"on":"2024-02-29"},{"city":"a","id":2,"on":null}]',
  );
  assert.deepEqual(
    lib.checkRowPayload(meta, enc.encode('a'), payload, 't').map((r) => r.id),
    [-1, 2],
  );
  assert.ok(lib.isDatetime('2026-12-14T23:59:59.123456789-12:00'));
  assert.ok(!lib.isDatetime('2026-12-14T24:00Z'));
  assert.ok(lib.isDecimal('-0.50') && !lib.isDecimal('1e5') && !lib.isDecimal('.5'));
});

test('an empty file: one level, nothing to get or scan', T, async () => {
  const meta = { key: [{ name: 'id', type: 'string' }], payload: 'bytes', tag: 'e/1' };
  const bytes = await lib.writeIndexedFile(meta, []);
  const file = await lib.openIndexedFile(bytesSource(bytes));
  assert.equal(file.header.recordCount, 0);
  assert.equal(await file.get(enc.encode('a')), null);
  assert.deepEqual(await collect(file.scan()), []);
});
