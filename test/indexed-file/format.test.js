// Properties of format 2: write → read gives the input back for random records, key types, payload sizes and
// block sizes; the bytes depend only on the records; composite keys sort as their tuples; the decoder matches
// zlib; the writer refuses what the format cannot hold.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import zlib from 'node:zlib';

import * as lib from '@foliwake/indexed-file';

// The raw-deflate decoder itself, below the format's member bound (zlib's own output may pass that bound).
import { inflateRawExact } from '../../packages/indexed-file/dist/inflate.js';

import { bytesSource, enc } from './craft.js';

/** Byte equality without printing the bytes (test output carries no keys or payloads). */
const same = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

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
    assert.ok(same(record.key, expected[i].key) && same(record.payload, expected[i].payload), `record ${i}`);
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
      assert.ok(same((await file.get(record.key)).payload, record.payload), `seed ${seed}: get`);
    }
    const missing = spec.make(r);
    if (!records.some((x) => lib.compareBytes(x.key, missing) === 0)) {
      assert.ok((await file.get(missing)) === null, `seed ${seed}: a missing key was found`);
    }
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
  assert.ok(same(second, first), 'a second run wrote other bytes');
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
  assert.ok(same(streamed, first), 'the streaming writer wrote other bytes');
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
  const strings = ['', 'a', 'a\u0000', 'a\u0000\u0000', 'a\u0001', 'ab', 'b', '\u0000', 'é', 'z\u00ff'];
  const tuples = Array.from({ length: 400 }, () => [
    r.pick(strings.filter(Boolean)),
    r.int(2001) - 1000,
    r.pick(strings),
  ]);
  const cmpText = (a, b) => lib.compareBytes(enc.encode(a), enc.encode(b));
  const byTuple = [...tuples].sort((a, b) => cmpText(a[0], b[0]) || a[1] - b[1] || cmpText(a[2], b[2]));
  const byBytes = [...tuples].sort((a, b) => lib.compareBytes(lib.encodeKey(key, a), lib.encodeKey(key, b)));
  assert.ok(JSON.stringify(byBytes) === JSON.stringify(byTuple), 'encoded order differs from tuple order');
});

test('integer and geo key components keep numeric order', T, () => {
  const values = [-9007199254740991, -65536, -1, 0, 1, 255, 256, 9007199254740991];
  const keys = values.map((v) => lib.encodeKey([{ name: 'n', type: 'i64' }], [v]));
  for (let i = 1; i < keys.length; i += 1) assert.ok(lib.compareBytes(keys[i - 1], keys[i]) < 0);
  assert.throws(() => lib.encodeKey([{ name: 'n', type: 'u32' }], [2 ** 32]), { code: 'INVALID_INPUT' });
  assert.throws(() => lib.encodeKey([{ name: 'n', type: 'hash64' }], ['ABCDEF0123456789']), { code: 'INVALID_INPUT' });
  assert.ok(lib.geoCell(90, 180, 2) === lib.geoCell(90, -180, 2), 'longitude 180 is -180');
  assert.ok(lib.geoCell(-90, -180, 4) === 0n, 'the south-west corner is cell 0');
  assert.ok(lib.geoCell(90, 179.9999, 4) === 15n, 'the north-east corner is the last cell');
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
  const written = lib.canonicalJson({ b: 1, a: [true, null, 'x'], é: 1e21, c: 0.1, d: -5e-7 });
  assert.ok(written === '{"a":[true,null,"x"],"b":1,"c":0.1,"d":-5e-7,"é":1e+21}', 'JCS order and numbers');
  const sorted = lib.canonicalJson({ '\u{1f600}': 1, '\uff61': 2 });
  assert.ok(sorted === '{"\u{1f600}":1,"\uff61":2}', 'keys sorted by UTF-16 code units');
  for (const bad of [-0, 'e\u0301', '\ud800', Number.NaN, Infinity, { k: undefined }, new Date(0)]) {
    assert.throws(() => lib.canonicalJson({ v: bad }), { code: 'INVALID_INPUT' });
  }
  const parsed = lib.parseCanonicalJson(enc.encode('{"a":[1,"b"]}'), 't', 4);
  assert.ok(JSON.stringify(parsed) === '{"a":[1,"b"]}', 'a canonical text parses back to itself');
  for (const text of ['{"a":1,"a":1}', ' {}', '{"a":1.0}', '{"a":"\\u0041"}', '\ufeff{}', '{"b":1,"a":2}']) {
    assert.throws(() => lib.parseCanonicalJson(enc.encode(text), 't', 4), { code: 'DAMAGED' });
  }
});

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
        const deflated = zlib.deflateRawSync(input, { level, strategy });
        const out = inflateRawExact(deflated, 0, deflated.length, input.length);
        assert.ok(same(out, input), `level ${level} strategy ${strategy}`);
      }
    }
    assert.ok(same(lib.gunzipMember(lib.gzipMember(input), 1 << 20, 't'), input), 'gzipMember round trip');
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
  const text = new TextDecoder().decode(payload);
  assert.ok(text === '[{"city":"a","id":-1,"on":"2024-02-29"},{"city":"a","id":2,"on":null}]', 'group order');
  const ids = lib.checkRowPayload(meta, enc.encode('a'), payload, 't').map((r) => r.id);
  assert.ok(ids.length === 2 && ids[0] === -1 && ids[1] === 2, 'group rows read back in order');
  assert.ok(lib.isDatetime('2026-12-14T23:59:59.123456789-12:00'), 'a date-time with a fraction and an offset');
  assert.ok(!lib.isDatetime('2026-12-14T24:00Z'), 'hour 24');
  assert.ok(lib.isDecimal('-0.50') && !lib.isDecimal('1e5') && !lib.isDecimal('.5'), 'the decimal grammar');
});

test('an empty file: one level, nothing to get or scan', T, async () => {
  const meta = { key: [{ name: 'id', type: 'string' }], payload: 'bytes', tag: 'e/1' };
  const bytes = await lib.writeIndexedFile(meta, []);
  const file = await lib.openIndexedFile(bytesSource(bytes));
  assert.equal(file.header.recordCount, 0);
  assert.ok((await file.get(enc.encode('a'))) === null, 'an empty file found a key');
  assert.ok((await collect(file.scan())).length === 0, 'an empty file scanned records');
});

test('incompressible members stay within the bound: stored blocks instead of a larger deflate', T, async () => {
  const r = random(11);
  for (const size of [0, 1, 4096, 65_535, 65_536, 1 << 20]) {
    const raw = r.bytes(size);
    const member = lib.gzipMember(raw);
    assert.ok(member.length <= lib.gzipBound(size), `size ${size}: member over the bound`);
    assert.ok(same(lib.gunzipMember(member, 1 << 20, 't'), raw), `size ${size}: round trip`);
  }
  const meta = { key: [{ name: 'k', type: 'bytes', width: 1 }], payload: 'bytes', tag: 'w/1' };
  const records = [{ key: Uint8Array.of(1), payload: r.bytes((1 << 20) - 8) }];
  const bytes = await lib.writeIndexedFile(meta, records, 4096);
  assert.equal((await lib.verifyIndexedFile(bytesSource(bytes))).records, 1);
});

test('the writer refuses row payloads its reader would refuse, and keys that break the key spec', T, async () => {
  const meta = {
    key: [{ name: 'id', type: 'string' }],
    payload: 'row-json/1',
    columns: [{ name: 'id', type: 'string' }],
    tag: 'w/1',
  };
  const write = (key, payload) => lib.writeIndexedFile(meta, [{ key: enc.encode(key), payload: enc.encode(payload) }]);
  await assert.rejects(write('a', '{"id":"b"}'), { code: 'INVALID_INPUT', message: /does not match its payload/ });
  await assert.rejects(write('a', '{ "id":"a"}'), { code: 'INVALID_INPUT', message: /not canonical/ });
  await assert.rejects(write('a', '{"id":1}'), { code: 'INVALID_INPUT', message: /does not hold a string/ });
  const bytesMeta = { key: [{ name: 'id', type: 'string' }], payload: 'bytes', tag: 'w/1' };
  const notText = [{ key: Uint8Array.of(0xc3), payload: new Uint8Array(0) }];
  await assert.rejects(lib.writeIndexedFile(bytesMeta, notText), { code: 'INVALID_INPUT', message: /not text/ });
  await assert.rejects(lib.writeIndexedFile(bytesMeta, [], 4096.5), { code: 'INVALID_INPUT', message: /power of two/ });
});

test('the writer keeps its own copy of each key: a producer may reuse its buffer', T, async () => {
  const meta = { key: [{ name: 'n', type: 'u32' }], payload: 'bytes', tag: 'w/1' };
  for (const make of [(n) => new Uint8Array(n), (n) => Buffer.alloc(n)]) {
    const shared = make(4);
    async function* reused() {
      for (let i = 0; i < 3000; i += 1) {
        new DataView(shared.buffer, shared.byteOffset).setUint32(0, i);
        yield { key: shared, payload: Uint8Array.of(i & 0xff) };
      }
    }
    const bytes = await lib.writeIndexedFile(meta, reused(), 4096);
    const file = await lib.openIndexedFile(bytesSource(bytes));
    const keys = (await collect(file.scan())).map((r) => new DataView(r.key.buffer, r.key.byteOffset).getUint32(0));
    assert.ok(keys.length === 3000 && keys.every((k, i) => k === i), 'keys changed with the shared buffer');
  }
});

test('text: unassigned code points, sparse arrays; geo below 180; frozen meta and header', T, async () => {
  assert.throws(() => lib.canonicalJson({ v: '\uffff' }), { code: 'INVALID_INPUT', message: /not assigned/ });
  assert.throws(() => lib.encodeKey([{ name: 'k', type: 'string' }], ['\uffff']), { code: 'INVALID_INPUT' });
  assert.throws(() => lib.canonicalJson({ v: [1, , 2] }), { code: 'INVALID_INPUT', message: /sparse/ });
  const east = lib.geoCell(0, 179.99999999999997, 28);
  assert.ok(east !== lib.geoCell(0, -180, 28), 'the largest double below 180 is not in the westmost column');
  assert.ok(east === lib.geoCell(0, 179.999, 28), 'the largest double below 180 is in the eastmost column');
  const meta = { key: [{ name: 'id', type: 'string' }], payload: 'bytes', tag: 'w/1' };
  const file = await lib.openIndexedFile(bytesSource(await lib.writeIndexedFile(meta, [])));
  assert.throws(() => {
    file.meta.payload = 'row-json/1';
  }, TypeError);
  assert.throws(() => {
    file.header.blockSize = 1;
  }, TypeError);
});

test('a bounded scan reads no leaf page and no block at or past its end', T, async () => {
  const meta = { key: [{ name: 'id', type: 'string' }], payload: 'bytes', tag: 'w/1' };
  const pad = 'x'.repeat(1000);
  const records = Array.from({ length: 600 }, (_, i) => ({
    key: enc.encode(`${String(i).padStart(6, '0')}${pad}`),
    payload: new Uint8Array(1000),
  }));
  const bytes = await lib.writeIndexedFile(meta, records, 4096);
  const reads = [];
  const source = {
    size: bytes.length,
    read: async (o, l) => {
      reads.push(o);
      return bytes.subarray(o, o + l);
    },
  };
  const file = await lib.openIndexedFile(source);
  const first = await collect(file.scan({ to: records[1].key }));
  assert.equal(first.length, 1);
  // The open read, the first leaf page and the first block: nothing past the end key.
  assert.equal(reads.length, 3);
  assert.ok((await collect(file.scan({ from: records[5].key, to: records[5].key }))).length === 0, 'empty range');
  assert.equal(reads.length, 3);
});

/** Writes bits least significant first, as deflate does; Huffman codes most significant first. */
class Bits {
  bytes = [];
  current = 0;
  count = 0;

  put(value, n) {
    for (let i = 0; i < n; i += 1) this.bit((value >> i) & 1);
  }

  code(value, length) {
    for (let i = length - 1; i >= 0; i -= 1) this.bit((value >> i) & 1);
  }

  bit(b) {
    this.current |= b << this.count;
    this.count += 1;
    if (this.count === 8) this.flush();
  }

  flush() {
    this.bytes.push(this.current);
    this.current = 0;
    this.count = 0;
  }

  done() {
    if (this.count > 0) this.flush();
    return Uint8Array.from(this.bytes);
  }
}

const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * A final dynamic block whose literal/length code gives the listed lengths (others 0) and whose distance code has
 * `dist` lengths; the code-length code gives symbols 0 to 15 four bits each. Then `symbols` are written.
 */
function dynamicBlock(litLengths, dist, symbols) {
  const bits = new Bits();
  bits.put(1, 1);
  bits.put(2, 2);
  bits.put(0, 5);
  bits.put(dist.length - 1, 5);
  bits.put(15, 4);
  for (const symbol of CODE_LENGTH_ORDER) bits.put(symbol < 16 ? 4 : 0, 3);
  const lit = Array.from({ length: 257 }, (_, i) => litLengths[i] ?? 0);
  for (const length of [...lit, ...dist]) bits.code(length, 4);
  const codes = canonicalCodes(lit);
  for (const symbol of symbols) bits.code(codes[symbol], lit[symbol]);
  return bits.done();
}

function canonicalCodes(lengths) {
  const codes = [];
  let code = 0;
  for (let length = 1; length <= 15; length += 1) {
    lengths.forEach((l, symbol) => {
      if (l === length) codes[symbol] = code++;
    });
    code <<= 1;
  }
  return codes;
}

test('deflate code sets: the decoder and zlib agree on complete, incomplete and over-subscribed codes', T, () => {
  const accepted = [
    ['a literal and the end, no distance codes', dynamicBlock({ 65: 1, 256: 1 }, [0], [65, 256]), 'A'],
    ['only the end code (one code of length 1)', dynamicBlock({ 256: 1 }, [0], [256]), ''],
  ];
  for (const [name, deflate, text] of accepted) {
    assert.ok(Buffer.from(zlib.inflateRawSync(deflate)).toString() === text, `zlib: ${name}`);
    assert.ok(Buffer.from(inflateRawExact(deflate, 0, deflate.length, text.length)).toString() === text, name);
  }
  const refused = [
    ['an over-subscribed literal code', dynamicBlock({ 65: 1, 66: 1, 256: 1 }, [0], [256])],
    ['an incomplete literal code of two codes', dynamicBlock({ 65: 2, 256: 2 }, [0], [256])],
    ['an incomplete distance code of two codes', dynamicBlock({ 65: 1, 256: 1 }, [2, 2], [256])],
  ];
  for (const [name, deflate] of refused) {
    assert.throws(() => zlib.inflateRawSync(deflate), undefined, `zlib accepted ${name}`);
    assert.throws(() => inflateRawExact(deflate, 0, deflate.length, 0), { code: 'DAMAGED' }, name);
  }
});

test('the writer: frozen meta, one call at a time, sinks that take their buffers', T, async () => {
  const meta = { key: [{ name: 'n', type: 'u32' }], payload: 'bytes', tag: 'w/1' };
  const writer = new lib.IndexedFileWriter({ meta, onData: () => {}, onLeaf: () => {} });
  assert.throws(() => {
    writer.meta.payload = 'row-json/1';
  }, TypeError);
  const key = (n) => Uint8Array.of(0, 0, 0, n);
  const first = writer.add(key(1), new Uint8Array(1));
  await assert.rejects(writer.add(key(2), new Uint8Array(1)), { code: 'INVALID_INPUT', message: /still running/ });
  await first;
  await writer.add(key(2), new Uint8Array(1));
  await writer.finish();
  for (const blockSize of [4096]) {
    const pad = 'x'.repeat(1000);
    const strings = { key: [{ name: 'id', type: 'string' }], payload: 'bytes', tag: 'w/1' };
    const records = Array.from({ length: 600 }, (_, i) => ({
      key: enc.encode(`${String(i).padStart(6, '0')}${pad}`),
      payload: new Uint8Array(500),
    }));
    const data = [];
    const leaves = [];
    // A sink that transfers each buffer away, as one that posts it to a worker does.
    const transfer = (list) => (chunk) => {
      list.push(structuredClone(chunk, { transfer: [chunk.buffer] }));
    };
    const transferring = new lib.IndexedFileWriter({
      meta: strings,
      blockSize,
      onData: transfer(data),
      onLeaf: transfer(leaves),
    });
    for (const record of records) await transferring.add(record.key, record.payload);
    const { head, header } = await transferring.finish();
    assert.equal(header.levels, 2);
    const bytes = new Uint8Array(Buffer.concat([head, ...leaves, ...data]));
    assert.equal((await lib.verifyIndexedFile(bytesSource(bytes))).records, 600);
  }
});

test('public values cannot change the format: frozen lists, no exported gzip header', T, async () => {
  assert.ok(Object.isFrozen(lib.COLUMN_TYPES) && Object.isFrozen(lib.PAYLOAD_KINDS));
  assert.equal(lib.GZIP_HEADER, undefined);
  const before = lib.gzipMember(enc.encode('abc'));
  assert.equal(before[9], 0xff);
});

test('text outside Unicode 15.1 is refused everywhere, whatever the runtime knows', T, () => {
  // U+1FAE9 was assigned in Unicode 16.0.
  assert.equal(lib.PINNED_UNICODE, '15.1');
  assert.throws(() => lib.canonicalJson({ v: '\u{1fae9}' }), { code: 'INVALID_INPUT', message: /15\.1/ });
  assert.throws(() => lib.encodeKey([{ name: 'k', type: 'string' }], ['\u{1fae9}']), { code: 'INVALID_INPUT' });
  assert.equal(lib.nameProblem('a\u{1fae9}') !== null, true);
  assert.ok(lib.canonicalJson({ v: '\u{1fae8}' }).length > 0, 'U+1FAE8 (Unicode 15.0) is text');
});

test('records returned by a scan own their bytes: transferring one leaves the next intact', T, async () => {
  const meta = { key: [{ name: 'n', type: 'u32' }], payload: 'bytes', tag: 'w/1' };
  const records = [1, 2, 3].map((n) => ({ key: Uint8Array.of(0, 0, 0, n), payload: Uint8Array.of(n, n, n) }));
  const file = await lib.openIndexedFile(bytesSource(await lib.writeIndexedFile(meta, records)));
  const seen = [];
  for await (const record of file.scan()) {
    seen.push(record.payload.slice());
    structuredClone(record.payload, { transfer: [record.payload.buffer] });
  }
  assert.ok(seen.length === 3 && seen.every((p, i) => p.length === 3 && p[0] === i + 1), 'records after a transfer');
});

test('geo bits and sparse lists are refused as input errors, and a long key before it is copied', T, async () => {
  for (const bits of [0, 3, 62, 64, 2.5]) assert.throws(() => lib.geoCell(0, 0, bits), { code: 'INVALID_INPUT' });
  const geo = [{ name: 'c', type: 'geo', scheme: 'geohash-bits/1', bits: 3, lat: 'y', lng: 'x' }];
  assert.throws(() => lib.encodeKey(geo, [{ lat: 0, lng: 0 }]), { code: 'INVALID_INPUT' });
  const sparse = ['key', 'columns'].map((field) => {
    const meta = {
      key: [{ name: 'id', type: 'string' }],
      payload: 'row-json/1',
      columns: [{ name: 'id', type: 'string' }],
      tag: 'w/1',
    };
    meta[field] = [meta[field][0], , meta[field][0]];
    return meta;
  });
  for (const meta of sparse) {
    await assert.rejects(lib.writeIndexedFile(meta, []), { code: 'INVALID_INPUT', message: /hole/ });
  }
  const meta = { key: [{ name: 'id', type: 'string' }], payload: 'bytes', tag: 'w/1' };
  const huge = [{ key: new Uint8Array(1 << 20), payload: new Uint8Array(0) }];
  await assert.rejects(lib.writeIndexedFile(meta, huge), { code: 'INVALID_INPUT', message: /1 to 1 024 bytes/ });
});

test('a root that fits 256 KiB but not the opening window makes two levels; header window bounds', T, async () => {
  const meta = { key: [{ name: 'k', type: 'bytes', width: 64 }], payload: 'bytes', tag: 'w/1' };
  const r = random(21);
  const records = sortUnique(Array.from({ length: 2000 }, () => ({ key: r.bytes(64), payload: new Uint8Array(4000) })));
  const bytes = await lib.writeIndexedFile(meta, records, 4096);
  const header = lib.decodeHeader(bytes);
  assert.equal(header.levels, 2, 'incompressible entries of 132 KB cannot be one compressed root');
  assert.equal((await lib.verifyIndexedFile(bytesSource(bytes))).records, records.length);
  const fields = { ...header, levels: 1, leafBytes: 0, leafCount: 0 };
  const exact = { ...fields, rootBytes: 65_536 - 96 - header.metaBytes };
  const sized = (h) => lib.encodeHeader({ ...h, fileSize: 96 + h.metaBytes + h.rootBytes + h.dataBytes });
  assert.equal(lib.decodeHeader(sized(exact)).rootBytes, exact.rootBytes);
  assert.throws(() => lib.decodeHeader(sized({ ...exact, rootBytes: exact.rootBytes + 1 })), /fit 65 536/);
});

test('writer.meta cannot be replaced; encodeKey checks the key spec it is given', T, async () => {
  const meta = {
    key: [{ name: 'id', type: 'string' }],
    payload: 'row-json/1',
    columns: [{ name: 'id', type: 'string' }],
    tag: 'w/1',
  };
  const writer = new lib.IndexedFileWriter({ meta, onData: () => {}, onLeaf: () => {} });
  assert.throws(() => {
    writer.meta = { ...writer.meta, payload: 'bytes' };
  }, TypeError);
  await assert.rejects(writer.add(enc.encode('a'), enc.encode('{"id":"b"}')), { code: 'INVALID_INPUT' });
  const string = { name: 's', type: 'string' };
  assert.throws(() => lib.encodeKey([string, , string], ['a', 'b', 'c']), { code: 'INVALID_INPUT', message: /hole/ });
  assert.throws(() => lib.encodeKey([{ name: 'k', type: 'bytes', width: 65 }], [new Uint8Array(65)]), {
    code: 'INVALID_INPUT',
  });
  const nine = Array.from({ length: 9 }, (_, i) => ({ name: `c${i}`, type: 'u32' }));
  assert.throws(
    () =>
      lib.encodeKey(
        nine,
        nine.map(() => 1),
      ),
    { code: 'INVALID_INPUT', message: /1 to 8/ },
  );
  // A decomposed input longer than a key may still normalize into one: 1 200 code units become 900 bytes.
  const decomposed = '\u03b1\u0313\u0301\u0345'.repeat(300);
  assert.ok(lib.encodeKey([string], [decomposed]).length === 900, 'NFC did not shorten the key to 900 bytes');
});

test('lookups and scans copy their keys: a caller may reuse its buffer at once', T, async () => {
  const meta = { key: [{ name: 'n', type: 'u32' }], payload: 'bytes', tag: 'w/1' };
  const records = [1, 2, 3].map((n) => ({ key: Uint8Array.of(0, 0, 0, n), payload: Uint8Array.of(n) }));
  const bytes = await lib.writeIndexedFile(meta, records);
  const slow = {
    size: bytes.length,
    read: async (o, l) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return bytes.subarray(o, o + l);
    },
  };
  const file = await lib.openIndexedFile(slow);
  const query = Uint8Array.of(0, 0, 0, 2);
  const pending = file.get(query);
  query[3] = 3;
  assert.ok((await pending).payload[0] === 2, 'the lookup used the changed buffer');
  const to = Uint8Array.of(0, 0, 0, 2);
  const scan = file.scan({ to });
  to[3] = 9;
  assert.ok((await collect(scan)).length === 1, 'the scan used the changed end key');
});

test('the stored fallback at exact multiples of 65 535; datetime boundaries; length 258 by symbol 284', T, () => {
  for (const [size, blocks] of [
    [0, 1],
    [65_535, 1],
    [65_536, 2],
    [131_070, 2],
  ]) {
    assert.ok(lib.storedDeflate(new Uint8Array(size)).length === size + 5 * blocks, `size ${size}`);
  }
  for (const ok of ['0000-02-29T00:00Z', '9999-12-31T23:59:59.999999999+23:59', '2026-12-14T10:00-00:00']) {
    assert.ok(lib.isDatetime(ok), 'a valid date-time is refused');
  }
  for (const bad of ['2026-12-14T10:60Z', '2026-12-14T10:00:60Z', '2026-12-14T10:00+24:00', '2026-12-14T10:00+05:60']) {
    assert.ok(!lib.isDatetime(bad), 'an invalid date-time is accepted');
  }
  // A fixed block: literal 'a', then length symbol 284 with extra bits 31 (258) at distance 1, then end of block.
  const bits = new Bits();
  bits.put(1, 1);
  bits.put(1, 2);
  bits.code(0x30 + 0x61, 8);
  bits.code(0b11000100, 8);
  bits.put(31, 5);
  bits.code(0, 5);
  bits.code(0, 7);
  const deflate = bits.done();
  const text = 'a'.repeat(259);
  assert.ok(Buffer.from(zlib.inflateRawSync(deflate)).toString() === text, 'zlib reads 284 + 31 as 258');
  assert.ok(Buffer.from(inflateRawExact(deflate, 0, deflate.length, 259)).toString() === text, 'so does the decoder');
});
