// Broken and hostile files for the rules of the header, the gzip members, the index pages, the blocks and the
// payloads (docs/contracts/indexed-file.md §2 to §8). Each case is refused with its code by the whole check, and,
// unless the rule is one only the whole check sees, by opening, by a full scan and, where a probe key is given,
// by get(). Every read stays within the request cap of its section; the 4 GiB case also bounds allocations.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import {
  decodeHeader,
  encodeBlockEntry,
  gzipBound,
  MAX_BLOCK_MEMBER,
  encodePage,
  gzipMember,
  IndexedFileError,
  openIndexedFile,
  verifyIndexedFile,
} from '@foliwake/indexed-file';

import { bytesSource, canonical, enc, fixHeaderCrc, oneLevel, rawBlock, row, STRING_META, twoLevels } from './craft.js';

const T = { timeout: 30_000 };

const GOOD_BLOCKS = [
  [row('a'), row('b')],
  [row('c'), row('d')],
];

/** The largest request the format allows: a data block at its cap. The open read is at most 65 536. */
const MAX_REQUEST = 1_048_679;

/** The cap of a request at `offset`: the open read, a leaf page, or a block, from the file's own header. */
function requestCap(bytes, offset) {
  if (offset === 0) return 65_536;
  try {
    const h = decodeHeader(bytes);
    const leafStart = 96 + h.metaBytes + h.rootBytes;
    const inLeaves = offset >= leafStart && offset < leafStart + h.leafBytes;
    return inLeaves ? gzipBound(h.blockSize) : MAX_REQUEST;
  } catch {
    return MAX_REQUEST;
  }
}

/** A source that fails the test on a request past the cap of its section, so every case also checks the caps. */
function cappedSource(bytes) {
  return {
    size: bytes.length,
    read: async (offset, length) => {
      assert.ok(length <= requestCap(bytes, offset), 'a read past the largest request of its section');
      return bytes.subarray(offset, offset + length);
    },
  };
}

async function errorOf(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof IndexedFileError, 'not an IndexedFileError');
    return error;
  }
  return null;
}

async function openAndScan(bytes, options) {
  const file = await openIndexedFile(cappedSource(bytes), options);
  for await (const record of file.scan()) assert.ok(record.key.length > 0);
}

async function openAndGet(bytes, options, probe) {
  const file = await openIndexedFile(cappedSource(bytes), options);
  await file.get(enc.encode(probe));
}

/** Checks a refusal without printing its message (messages are value-free by design; diagnostics stay so too). */
function expectRefusal(error, code, pattern, who) {
  assert.ok(error !== null, `${who} accepted the file`);
  assert.ok(error.code === code, `${who}: another refusal code than ${code}`);
  assert.ok(pattern.test(error.message), `${who}: the refusal does not name the expected rule`);
}

/**
 * The file is refused by the whole check and, unless `wholeOnly` (rules only the whole check sees: the record
 * count and the longest key), by the lookup reader: when it opens, by `get(probe)` when a probe key is given, or
 * by a full scan.
 */
async function refused(bytes, code, pattern, options = {}) {
  const { wholeOnly = false, probe, ...open } = options;
  const whole = await errorOf(verifyIndexedFile(cappedSource(bytes), open));
  expectRefusal(whole, code, pattern, 'the whole check');
  if (wholeOnly) return whole;
  expectRefusal(await errorOf(openAndScan(bytes, open)), code, pattern, 'a scan');
  if (probe !== undefined) expectRefusal(await errorOf(openAndGet(bytes, open, probe)), code, pattern, 'get()');
  return whole;
}

function setU32(bytes, offset, value) {
  new DataView(bytes.buffer, bytes.byteOffset).setUint32(offset, value, true);
  return bytes;
}

function setU16(bytes, offset, value) {
  new DataView(bytes.buffer, bytes.byteOffset).setUint16(offset, value, true);
  return bytes;
}

test('the crafted good file passes, so each case below breaks one rule', T, async () => {
  const report = await verifyIndexedFile(bytesSource(oneLevel(STRING_META, GOOD_BLOCKS)));
  assert.equal(report.records, 4);
  const two = twoLevels(STRING_META, [[[row('a')], [row('b')]], [[row('c')]]]);
  assert.equal((await verifyIndexedFile(bytesSource(two))).records, 3);
});

test('header: magic, version, fixed fields, reserved bytes and CRC', T, async () => {
  const good = () => oneLevel(STRING_META, GOOD_BLOCKS);
  const magic = good();
  magic[0] = 0x58;
  await refused(magic, 'NOT_FWIX', /magic/);
  await refused(fixHeaderCrc(setU16(good(), 8, 3)), 'UNSUPPORTED_VERSION', /version 3/);
  await refused(fixHeaderCrc(setU16(good(), 12, 2)), 'DAMAGED', /compression/);
  await refused(fixHeaderCrc(setU16(good(), 18, 1)), 'DAMAGED', /flags/);
  const reserved = good();
  reserved[85] = 1;
  await refused(fixHeaderCrc(reserved), 'DAMAGED', /reserved/);
  const crc = good();
  crc[92] ^= 0xff;
  await refused(crc, 'DAMAGED', /header: CRC-32/);
  await refused(fixHeaderCrc(setU16(good(), 16, 3)), 'DAMAGED', /levels/);
  await refused(new Uint8Array(40), 'NOT_FWIX', /shorter than a header/);
  await refused(fixHeaderCrc(setU16(good(), 10, 97)), 'DAMAGED', /header bytes must be 96/);
});

test('header arithmetic: unsafe integers, window, sums, counts, sizes, the empty file', T, async () => {
  const good = () => oneLevel(STRING_META, GOOD_BLOCKS);
  await refused(fixHeaderCrc(setU32(good(), 52, 0x00200000)), 'DAMAGED', /record count is above 2\^53/);
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { header: { rootBytes: 65_536 } }), 'DAMAGED', /fit 65 536/);
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { header: { fileSize: 10 } }), 'DAMAGED', /sum of its sections/);
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { header: { blockCount: 5 } }), 'DAMAGED', /per block/);
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { header: { blockSize: 5000 } }), 'DAMAGED', /block size/);
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { header: { longestKey: 2000 } }), 'DAMAGED', /longest key/);
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { header: { metaBytes: 1 } }), 'DAMAGED', /meta bytes/);
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { header: { leafCount: 1 } }), 'DAMAGED', /leaf/);
  const emptyWithCount = oneLevel(STRING_META, [], { header: { recordCount: 1 } });
  await refused(emptyWithCount, 'DAMAGED', /fits the blocks/);
  const blocksWithoutRecords = oneLevel(STRING_META, GOOD_BLOCKS, { header: { recordCount: 0 } });
  await refused(blocksWithoutRecords, 'DAMAGED', /block count|empty file/);
});

test('the source: a file size other than the real size, short and long reads', T, async () => {
  const bytes = oneLevel(STRING_META, GOOD_BLOCKS);
  const grown = new Uint8Array(bytes.length + 1);
  grown.set(bytes);
  await refused(grown, 'DAMAGED', /file size/);
  const short = { size: bytes.length, read: async (o, l) => bytes.subarray(o, o + Math.max(0, l - 1)) };
  await assert.rejects(verifyIndexedFile(short), { code: 'DAMAGED', message: /read \d+ bytes, asked for/ });
  const long = { size: bytes.length, read: async (o, l) => new Uint8Array(l + 1) };
  await assert.rejects(verifyIndexedFile(long), { code: 'DAMAGED', message: /read \d+ bytes, asked for/ });
});

test('meta: CRC, canonical form, duplicate keys, unknown fields, key width, tag', T, async () => {
  const meta = canonical(STRING_META);
  const metaCrc = oneLevel(STRING_META, GOOD_BLOCKS, { header: { metaCrc: 1 } });
  await refused(metaCrc, 'DAMAGED', /meta: CRC-32/);
  const spaced = enc.encode(meta.replace(':', ': '));
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { metaBytes: spaced }), 'DAMAGED', /meta: not canonical/);
  const duplicate = enc.encode(meta.replace('{', '{"format":"fwix/2",'));
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { metaBytes: duplicate }), 'DAMAGED', /meta: not canonical/);
  const unknown = { ...STRING_META, extra: 1 };
  await refused(oneLevel(unknown, GOOD_BLOCKS), 'DAMAGED', /unknown field "extra"/);
  const fixed = oneLevel(STRING_META, GOOD_BLOCKS, { header: { keyWidth: 8 } });
  await refused(fixed, 'DAMAGED', /key width|longest key/);
  const noColumns = { ...STRING_META, columns: undefined };
  await refused(oneLevel(JSON.parse(JSON.stringify(noColumns)), GOOD_BLOCKS), 'DAMAGED', /columns/);
  await refused(oneLevel(STRING_META, GOOD_BLOCKS), 'INCOMPATIBLE_TAG', /tag/, { accept: ['other/1'] });
  const badKeyType = { ...STRING_META, columns: [{ name: 'id', type: 'json' }] };
  await refused(oneLevel(badKeyType, GOOD_BLOCKS), 'DAMAGED', /string key cannot come from a json column/);
});

function withMember(change) {
  const blocks = GOOD_BLOCKS.map((records) => gzipMember(rawBlock(records)));
  blocks[0] = change(blocks[0]);
  return oneLevel(STRING_META, GOOD_BLOCKS, { blockMembers: blocks });
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

test('gzip members: header bytes, two members, trailing bytes, CRC, size, caps', T, async () => {
  await refused(
    withMember((m) => concat(m.subarray(0, 4), Uint8Array.of(1), m.subarray(5))),
    'DAMAGED',
    /gzip header/,
  );
  await refused(
    withMember((m) => concat(m, m)),
    'DAMAGED',
    /larger than the bound of its size/,
  );
  // Two members of a compressible block fit the bound of the stated size: the first stream ends early.
  const zeros = gzipMember(new Uint8Array(1000));
  await refused(
    withMember(() => concat(zeros, zeros)),
    'DAMAGED',
    /bytes follow its end/,
  );
  const trailing = (m) => concat(m.subarray(0, m.length - 8), Uint8Array.of(0), m.subarray(m.length - 8));
  await refused(withMember(trailing), 'DAMAGED', /bytes follow its end/);
  await refused(
    withMember((m) => concat(m.subarray(0, m.length - 8), new Uint8Array(4), m.subarray(m.length - 4))),
    'DAMAGED',
    /gzip CRC-32/,
  );
  const bigger = (m) => {
    const out = m.slice();
    setU32(out, out.length - 4, new DataView(m.buffer, m.byteOffset).getUint32(m.length - 4, true) + 1);
    return out;
  };
  await refused(withMember(bigger), 'DAMAGED', /fewer bytes than stated/);
  const tooLong = (m) => setU32(m.slice(), m.length - 4, 1);
  await refused(withMember(tooLong), 'DAMAGED', /larger than the bound of its size/);
  // 1 000 zero bytes compress to a few bytes; stated as 500 the member fits the bound and inflates past it.
  await refused(
    withMember(() => setU32(zeros.slice(), zeros.length - 4, 500)),
    'DAMAGED',
    /past its stated size/,
  );
  const huge = (m) => setU32(m.slice(), m.length - 4, 0xffffffff);
  await refused(withMember(huge), 'DAMAGED', /more than its cap of 1048576/);
  await refused(
    withMember((m) => m.subarray(0, 19)),
    'DAMAGED',
    /shorter than 20|child size/,
  );
  const rootOverCap = gzipMember(new Uint8Array(262_145));
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { root: rootOverCap }), 'DAMAGED', /root index: inflates to 262145/);
});

/** Runs `work` with every `new Uint8Array(n)` recorded; returns the largest `n`. */
async function largestAllocation(work) {
  const Original = globalThis.Uint8Array;
  let largest = 0;
  globalThis.Uint8Array = class extends Original {
    constructor(...args) {
      super(...args);
      if (typeof args[0] === 'number') largest = Math.max(largest, args[0]);
    }
  };
  try {
    await work();
  } finally {
    globalThis.Uint8Array = Original;
  }
  return largest;
}

test('a stated size of 4 GiB is refused before anything is allocated', T, async () => {
  const huge = (m) => setU32(m.slice(), m.length - 4, 0xfffffff0);
  const file = withMember(huge);
  const largest = await largestAllocation(() => refused(file, 'DAMAGED', /more than its cap/, { probe: 'a' }));
  // The stated size is checked before the output buffer is allocated: nothing near 4 GiB, nor 1 MiB, is made.
  assert.ok(largest > 0, 'the allocation spy saw nothing');
  assert.ok(largest < 1 << 20, 'a buffer of 1 MiB or more was allocated for a refused member');
});

test('deflate streams: invalid block type, a distance before the start, a stored length mismatch', T, async () => {
  const header = Uint8Array.of(0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff);
  const trailer = (crc, size) => {
    const t = new Uint8Array(8);
    setU32(t, 0, crc);
    setU32(t, 4, size);
    return t;
  };
  const member = (deflate, size) => concat(header, deflate, trailer(0, size));
  // BFINAL=1, BTYPE=11.
  await refused(
    withMember(() => concat(member(Uint8Array.of(0x07, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0), 100))),
    'DAMAGED',
    /invalid block type/,
  );
  // A fixed block whose first code is a match of distance 1 with nothing written yet.
  await refused(
    withMember(() => member(Uint8Array.of(0x03, 0x02, 0x00, 0, 0, 0, 0, 0, 0, 0, 0), 100)),
    'DAMAGED',
    /distance before the start/,
  );
  // A stored block whose length and its complement disagree.
  await refused(
    withMember(() => member(Uint8Array.of(0x01, 0x05, 0x00, 0x00, 0x00, 1, 2, 3, 4, 5), 100)),
    'DAMAGED',
    /stored block length/,
  );
});

test('index pages: counts, sums, overlapping and gapped spans, child sizes, varints, leftovers', T, async () => {
  const members = GOOD_BLOCKS.map((records) => gzipMember(rawBlock(records)));
  const entries = GOOD_BLOCKS.map((records, i) => ({ key: records[0].key, size: members[i].length }));
  const shifted = [
    { ...entries[0], size: entries[0].size + 1 },
    { ...entries[1], size: entries[1].size - 1 },
  ];
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { entries: shifted }), 'DAMAGED', /block 0|block 1/);
  const longer = [{ ...entries[0], size: entries[0].size + 1 }, entries[1]];
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { entries: longer }), 'DAMAGED', /sum to|sum of its sections/);
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { entries: [entries[0]] }), 'DAMAGED', /entries, expected 2/);
  const tiny = [entries[0], { ...entries[1], size: 19 }];
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { entries: tiny }), 'DAMAGED', /child size outside/);
  const swapped = [entries[1], entries[0]];
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { entries: swapped }), 'DAMAGED', /keys do not rise/);
  const page = encodePage(entries.map((e) => encodeBlockEntry(e, 0)));
  await refused(
    oneLevel(STRING_META, GOOD_BLOCKS, { rawRoot: concat(page, Uint8Array.of(0)) }),
    'DAMAGED',
    /left over/,
  );
  const longVarint = concat(Uint8Array.of(0x82, 0x00), page.subarray(1));
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { rawRoot: longVarint }), 'DAMAGED', /shortest form/);
  const nineBytes = concat(Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01), page.subarray(1));
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { rawRoot: nineBytes }), 'DAMAGED', /longer than 8 bytes/);
  const emptyKey = concat(Uint8Array.of(2, 0), page.subarray(3));
  await refused(oneLevel(STRING_META, GOOD_BLOCKS, { rawRoot: emptyKey }), 'DAMAGED', /key length/);
});

test(
  'keys and intervals: a first key other than the listed one, a key past the next block, duplicates',
  T,
  async () => {
    const lower = [{ key: enc.encode('0'), size: 0 }];
    const members = GOOD_BLOCKS.map((records) => gzipMember(rawBlock(records)));
    lower[0].size = members[0].length;
    const entries = [lower[0], { key: GOOD_BLOCKS[1][0].key, size: members[1].length }];
    await refused(
      oneLevel(STRING_META, GOOD_BLOCKS, { entries }),
      'DAMAGED',
      /first key is not the key its parent lists/,
    );
    const overlapping = [[row('a'), row('d')], [row('c')]];
    await refused(oneLevel(STRING_META, overlapping), 'DAMAGED', /block 0: a key is outside its interval/);
    await refused(oneLevel(STRING_META, [[row('a'), row('a')]]), 'DAMAGED', /keys do not rise/);
    await refused(oneLevel(STRING_META, [[row('b'), row('a')]]), 'DAMAGED', /keys do not rise/);
  },
);

test('blocks: an empty block, a truncated record, leftover bytes', T, async () => {
  const empty = gzipMember(new Uint8Array(0));
  const entries = [{ key: enc.encode('a'), size: empty.length }];
  await refused(oneLevel(STRING_META, [[row('a')]], { blockMembers: [empty], entries }), 'DAMAGED', /empty/);
  const raw = rawBlock([row('a')]);
  const truncated = gzipMember(raw.subarray(0, raw.length - 1));
  await refused(oneLevel(STRING_META, [[row('a')]], { blockMembers: [truncated] }), 'DAMAGED', /runs past its end/);
});

function payloadFile(payloads, meta = STRING_META) {
  const blocks = [payloads.map(([id, payload]) => ({ key: enc.encode(id), payload: enc.encode(payload) }))];
  return oneLevel(meta, blocks);
}

test('payloads: canonical form, duplicate keys, types, columns, key agreement, depth, UTF-8', T, async () => {
  await refused(payloadFile([['a', '{ "id":"a"}']]), 'DAMAGED', /not canonical/);
  await refused(payloadFile([['a', '{"id":"a","id":"a"}']]), 'DAMAGED', /not canonical/);
  await refused(payloadFile([['a', '{"id":"b"}']]), 'DAMAGED', /key does not match its payload/);
  await refused(payloadFile([['a', '{"id":1}']]), 'DAMAGED', /does not hold a string/);
  await refused(payloadFile([['a', '{"id":"a","x":1}']]), 'DAMAGED', /exactly the columns/);
  await refused(payloadFile([['a', '{}']]), 'DAMAGED', /exactly the columns/);
  await refused(payloadFile([['a', '{"id":null}']]), 'DAMAGED', /null/);
  await refused(payloadFile([['a', '[{"id":"a"}]']]), 'DAMAGED', /must be an object/);
  await refused(payloadFile([['é', '{"id":"e\u0301"}']]), 'DAMAGED', /NFC/);
  const meta = {
    ...STRING_META,
    columns: [
      { name: 'id', type: 'string' },
      { name: 'j', type: 'json' },
    ],
  };
  const deep = `{"id":"a","j":${'['.repeat(17)}${']'.repeat(17)}}`;
  await refused(payloadFile([['a', deep]], meta), 'DAMAGED', /deeper than 17/);
  await refused(payloadFile([['a', '{"id":"a","j":1.0}']], meta), 'DAMAGED', /not canonical/);
  await refused(payloadFile([['a', '{"id":"a","j":-0}']], meta), 'DAMAGED', /not canonical|-0/);
  await refused(payloadFile([['a', '{"id":"a","j":"\\ud800"}']], meta), 'DAMAGED', /surrogate|not canonical/);
  const blocks = [[{ key: enc.encode('a'), payload: Uint8Array.of(0x7b, 0xff, 0x7d) }]];
  await refused(oneLevel(STRING_META, blocks), 'DAMAGED', /not UTF-8/);
});

test('group payloads: order, duplicates, empty, the key of every row', T, async () => {
  const meta = {
    ...STRING_META,
    payload: 'row-json-group/1',
    columns: [
      { name: 'id', type: 'string' },
      { name: 'n', type: 'int' },
    ],
    primaryKey: ['n'],
  };
  const good = payloadFile([['a', '[{"id":"a","n":1},{"id":"a","n":2}]']], meta);
  assert.equal((await verifyIndexedFile(bytesSource(good))).records, 1);
  await refused(payloadFile([['a', '[{"id":"a","n":2},{"id":"a","n":1}]']], meta), 'DAMAGED', /out of order/);
  await refused(payloadFile([['a', '[{"id":"a","n":1},{"id":"a","n":1}]']], meta), 'DAMAGED', /out of order/);
  await refused(payloadFile([['a', '[]']], meta), 'DAMAGED', /list of rows/);
  await refused(payloadFile([['a', '[{"id":"a","n":1},{"id":"b","n":2}]']], meta), 'DAMAGED', /does not match/);
});

test('two levels: leaf totals, the first key of a leaf, a leaf page over its cap', T, async () => {
  const leaves = [[[row('a')], [row('b')]], [[row('c')]]];
  // Block counts moved between the leaves: the root's totals still match, leaf page 0 does not.
  const fourBlocks = [
    [[row('a')], [row('b')]],
    [[row('c')], [row('d')]],
  ];
  const moved = (i, e) => ({ ...e, blocks: i === 0 ? e.blocks + 1 : e.blocks - 1 });
  const movedCounts = twoLevels(STRING_META, fourBlocks, { rootEntry: moved });
  await refused(movedCounts, 'DAMAGED', /leaf page 0: 2 entries, expected 3/);
  const wrongBytes = twoLevels(STRING_META, leaves, {
    rootEntry: (i, e) => (i === 0 ? { ...e, bytes: e.bytes + 1 } : i === 1 ? { ...e, bytes: e.bytes - 1 } : e),
  });
  await refused(wrongBytes, 'DAMAGED', /leaf page 0: child sizes sum to/);
  const wrongKey = twoLevels(STRING_META, leaves, {
    rootEntry: (i, e) => (i === 0 ? { ...e, key: enc.encode('0') } : e),
  });
  await refused(wrongKey, 'DAMAGED', /first key is not the key its parent lists/);
  const bigLeaf = twoLevels(STRING_META, leaves, { leafPage: (i, entries) => (i === 0 ? new Uint8Array(5000) : null) });
  await refused(bigLeaf, 'DAMAGED', /leaf page 0: inflates to 5000 bytes, more than its cap of 4096/);
});

test('lookups refuse a damaged block they read and stay usable for good ones', T, async () => {
  const members = GOOD_BLOCKS.map((records) => gzipMember(rawBlock(records)));
  const broken = members[1].slice();
  broken[broken.length - 6] ^= 0xff;
  const file = await openIndexedFile(
    bytesSource(oneLevel(STRING_META, GOOD_BLOCKS, { blockMembers: [members[0], broken] })),
  );
  assert.ok((await file.get(enc.encode('a'))).rows.length === 1, 'the good block is still read');
  await assert.rejects(file.get(enc.encode('c')), { code: 'DAMAGED', message: /block 1/ });
  assert.ok((await file.get(enc.encode('0'))) === null, 'a key before the first was found');
});

test('no refusal message contains a key or a payload', T, async () => {
  const secret = 'S3CRET-ROW-VALUE';
  const meta = {
    ...STRING_META,
    columns: [
      { name: 'id', type: 'string' },
      { name: 'v', type: 'string' },
    ],
  };
  const cases = [
    payloadFile([[secret, `{"id":"${secret}","v":1}`]], meta),
    payloadFile([[secret, `{"id":"other","v":"${secret}"}`]], meta),
    payloadFile([[secret, `{ "id":"${secret}","v":"${secret}"}`]], meta),
    payloadFile([[secret, `{"id":"${secret}","v":"${secret}`]], meta),
  ];
  for (const bytes of cases) {
    const error = await errorOf(verifyIndexedFile(bytesSource(bytes)));
    assert.ok(error !== null && !error.message.includes(secret), 'a refusal message contains a row value');
  }
});

test('totals only the whole check sees: the record count and the longest key', T, async () => {
  const moreRecords = oneLevel(STRING_META, GOOD_BLOCKS, { header: { recordCount: 5 } });
  await refused(moreRecords, 'DAMAGED', /4 records, the header says 5/, { wholeOnly: true });
  const longer = oneLevel(STRING_META, GOOD_BLOCKS, { header: { longestKey: 2 } });
  await refused(longer, 'DAMAGED', /longest key differs/, { wholeOnly: true });
});

test('a child size over its own cap, even when the sizes sum to the section', T, async () => {
  const blockMembers = [new Uint8Array(1_048_680), new Uint8Array(20)];
  const entries = [
    { key: enc.encode('a'), size: 1_048_680 },
    { key: enc.encode('c'), size: 20 },
  ];
  const file = oneLevel(STRING_META, GOOD_BLOCKS, { blockMembers, entries });
  await refused(file, 'DAMAGED', /child size outside 20\.\.1048679/);
  const leaves = [[[row('a')]], [[row('c')]]];
  const overLeaf = twoLevels(STRING_META, leaves, {
    rootEntry: (i, e) => (i === 0 ? { ...e, blocks: 1, bytes: 1_048_680 } : e),
  });
  await refused(overLeaf, 'DAMAGED', /block bytes under a leaf outside their bounds/);
});

test('intervals: the exclusive end of a block, and the end a last block inherits from its leaf', T, async () => {
  await refused(
    oneLevel(STRING_META, [
      [row('a'), row('c')],
      [row('c'), row('d')],
    ]),
    'DAMAGED',
    /block 0: a key is outside its interval/,
  );
  const inherited = twoLevels(STRING_META, [[[row('a')], [row('b'), row('c')]], [[row('c')]]]);
  await refused(inherited, 'DAMAGED', /block 1 of leaf page 0: a key is outside its interval/);
});

test('keys that break the key spec: text, escapes, ranges, geo bits', T, async () => {
  const bytesMeta = (key) => ({ ...STRING_META, key, payload: 'bytes', columns: undefined });
  const plain = (meta) => JSON.parse(JSON.stringify(meta));
  const one = (meta, key) => oneLevel(plain(meta), [[{ key, payload: new Uint8Array(0) }]]);
  const stringKey = bytesMeta([{ name: 'id', type: 'string' }]);
  await refused(one(stringKey, Uint8Array.of(0xff)), 'DAMAGED', /string key that is not text/);
  await refused(one(stringKey, enc.encode('e\u0301')), 'DAMAGED', /string key that is not text/);
  const composite = bytesMeta([
    { name: 'a', type: 'string' },
    { name: 'b', type: 'string' },
  ]);
  await refused(one(composite, Uint8Array.of(0x61, 0, 1, 0x62)), 'DAMAGED', /without its end/);
  await refused(one(composite, Uint8Array.of(0x61, 0, 2, 0, 1)), 'DAMAGED', /bad escape/);
  await refused(one(composite, Uint8Array.of(0x61, 0, 1, 0x62, 0, 1, 0x63)), 'DAMAGED', /bytes after the last/);
  const u64 = bytesMeta([{ name: 'n', type: 'u64' }]);
  await refused(one(u64, Uint8Array.of(0, 0x20, 0, 0, 0, 0, 0, 0)), 'DAMAGED', /u64 part above/);
  const i64 = bytesMeta([{ name: 'n', type: 'i64' }]);
  await refused(one(i64, new Uint8Array(8)), 'DAMAGED', /i64 part outside/);
  const geo = bytesMeta([{ name: 'c', type: 'geo', scheme: 'geohash-bits/1', bits: 4, lat: 'y', lng: 'x' }]);
  await refused(one(geo, Uint8Array.of(0x10, 0, 0, 0, 0, 0, 0, 1)), 'DAMAGED', /geo part with bits below/);
});

test('a leaf page over its own cap, with every total consistent', T, async () => {
  const leaves = [[[row('a')], [row('b')]], [[row('c')]]];
  const padded = (i, member) => (i === 0 ? concat(member, new Uint8Array(4120 - member.length)) : member);
  await refused(twoLevels(STRING_META, leaves, { leafMember: padded }), 'DAMAGED', /child size outside 20\.\.4119/);
});

test('a leaf whose blocks sum past one block cap is valid', T, async () => {
  const meta = JSON.parse(JSON.stringify({ ...STRING_META, payload: 'bytes', columns: undefined }));
  // Incompressible payloads (a SHA-256 chain), so the two blocks of the first leaf really pass one block's cap.
  const big = (id) => {
    const parts = [];
    for (let i = 0; parts.length * 32 < 700_000; i += 1) parts.push(createHash('sha256').update(`${id}${i}`).digest());
    return { key: enc.encode(id), payload: new Uint8Array(Buffer.concat(parts).subarray(0, 700_000)) };
  };
  const [a, b, c] = ['a', 'b', 'c'].map(big);
  const firstLeafBytes = [a, b].reduce((n, r) => n + gzipMember(rawBlock([r])).length, 0);
  assert.ok(firstLeafBytes > MAX_BLOCK_MEMBER, 'the first leaf does not pass one block cap');
  const file = twoLevels(meta, [[[a], [b]], [[c]]]);
  const report = await verifyIndexedFile(cappedSource(file));
  assert.equal(report.records, 3);
  const opened = await openIndexedFile(cappedSource(file));
  assert.ok((await opened.get(enc.encode('b'))).payload.length === 700_000, 'the second block of the first leaf');
});

test('lookups by key refuse the damage they read', T, async () => {
  await refused(payloadFile([['a', '{"id":"b"}']]), 'DAMAGED', /does not match/, { probe: 'a' });
  const overlapping = [[row('a'), row('d')], [row('c')]];
  await refused(oneLevel(STRING_META, overlapping), 'DAMAGED', /outside its interval/, { probe: 'a' });
  const inherited = twoLevels(STRING_META, [[[row('a')], [row('b'), row('c')]], [[row('c')]]]);
  await refused(inherited, 'DAMAGED', /outside its interval/, { probe: 'b' });
});

test('record keys that break the key spec, behind a valid first key of their block', T, async () => {
  const bytesMeta = (key) => JSON.parse(JSON.stringify({ ...STRING_META, key, payload: 'bytes', columns: undefined }));
  const block = (meta, second) =>
    oneLevel(bytesMeta(meta), [
      [
        { key: Uint8Array.of(0x61), payload: new Uint8Array(0) },
        { key: second, payload: new Uint8Array(0) },
      ],
    ]);
  const stringKey = [{ name: 'id', type: 'string' }];
  await refused(block(stringKey, Uint8Array.of(0x62, 0xff)), 'DAMAGED', /block 0: a string key that is not text/);
  const composite = [
    { name: 'a', type: 'string' },
    { name: 'b', type: 'u32' },
  ];
  const goodFirst = oneLevel(bytesMeta(composite), [
    [
      { key: Uint8Array.of(0x61, 0, 1, 0, 0, 0, 1), payload: new Uint8Array(0) },
      { key: Uint8Array.of(0x62, 0, 3, 0, 0, 0, 1), payload: new Uint8Array(0) },
    ],
  ]);
  await refused(goodFirst, 'DAMAGED', /block 0: a string part with a bad escape/);
});

test('geo components name two different coordinates, with row and with bytes payloads', T, async () => {
  const geo = { name: 'c', type: 'geo', scheme: 'geohash-bits/1', bits: 4, lat: 'p', lng: 'p' };
  const bytesMeta = JSON.parse(JSON.stringify({ ...STRING_META, key: [geo], payload: 'bytes', columns: undefined }));
  const cell = [[{ key: new Uint8Array(8), payload: new Uint8Array(0) }]];
  await refused(oneLevel(bytesMeta, cell), 'DAMAGED', /lat and lng must be two different names/);
  const rowMeta = { ...STRING_META, key: [geo], columns: [{ name: 'p', type: 'decimal' }] };
  await refused(oneLevel(rowMeta, cell), 'DAMAGED', /lat and lng must be two different names/);
});
