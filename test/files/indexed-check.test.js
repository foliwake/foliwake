// The `indexed` kind's checks (src/files/indexed.ts, check-format.ts, byte-source.ts): the head check refuses early and
// never stands for the file; the whole check reads every block in bounded pieces; a file over the whole check's bound
// is refused at any site limit; a small file that unpacks to more than the bound is refused; a read that fails is an
// error, not a fault of the file; a refusal names no key or value.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { bytesReader, bytesToCheck } from '../../dist/files/byte-reader.js';
import { memorySource, windowedSource } from '../../dist/files/byte-source.js';
import { checkFile, checkFormat, checkHandle, sizeProblem } from '../../dist/files/check-format.js';
import { checkIndexedFile } from '../../dist/files/indexed.js';
import { fileKindById, kindFor } from '../../dist/files/kinds.js';
import { WHOLE_VALIDATION_MAX } from '../../dist/files/limits.js';
import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { INDEXED_DATA, indexedFile, withBrokenHead, withBrokenTail } from './indexed-helpers.js';

const T = { timeout: 60_000 };
const MB = 1024 * 1024;
const kind = fileKindById('indexed');
const [fwix] = kind.formats;

let dir;
let good;
let broken;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-indexed-'));
  good = await indexedFile();
  broken = withBrokenTail(good);
});
after(() => rm(dir, { recursive: true, force: true }));

const headOf = (bytes) => bytesReader(bytes.subarray(0, bytesToCheck(fwix, bytes.length)), bytes.length);
const check = (bytes, source = memorySource(bytes)) => checkFormat(fwix, headOf(bytes), source, '"a.fwix"');

test('a site names the kind in files.allow; without it .fwix is no data file', T, () => {
  assert.equal(kindFor('.fwix', resolveDataSettings({ files: {} })), null);
  assert.equal(kindFor('.fwix', INDEXED_DATA)?.id, 'indexed');
  assert.deepEqual([kind.maxBytes, kind.ceilingBytes], [100 * MB, 2048 * MB]);
});

test('the head check passes a file with a broken tail; only the whole check refuses it', T, async () => {
  assert.deepEqual(fwix.check(headOf(broken), '"a.fwix"'), { ok: true }, 'the head says nothing of the tail');
  assert.deepEqual(await check(good), { ok: true });
  const refused = await check(broken);
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'CONTENT_DATA_INVALID');
  assert.match(refused.message, /^"a\.fwix" is not a valid indexed file \(DAMAGED\): block \d+/);
  assert.match(refused.fix, /foliwake index verify/);
});

test('a broken head is refused before the rest is read', T, async () => {
  const unread = { size: good.length, read: async () => assert.fail('the whole file was read') };
  for (const bytes of [withBrokenHead(good), Buffer.concat([Buffer.from('PK'), good]), Buffer.from('short')]) {
    const refused = await check(bytes, unread);
    assert.equal(refused.code, 'CONTENT_DATA_INVALID');
  }
});

test('bytes after the last block, and a cut file, are refused by the size in the header', T, async () => {
  for (const bytes of [Buffer.concat([good, Buffer.alloc(1)]), good.subarray(0, good.length - 1)]) {
    assert.match((await check(bytes)).message, /file size/);
  }
});

test('without a source of the whole file the check throws: a head alone never accepts', T, async () => {
  await assert.rejects(checkFormat(fwix, headOf(good), null, '"a.fwix"'), /the whole file must be checked/);
});

test('over the bound of a whole check a file is refused at any site limit, before its bytes are read', T, async () => {
  const raised = resolveDataSettings({ files: { allow: ['indexed'], limits: { indexed: { maxBytes: 2048 * MB } } } });
  const file = { kind, format: fwix, label: '"a.fwix"' };
  assert.equal(sizeProblem(file, raised, WHOLE_VALIDATION_MAX), null);
  for (const size of [WHOLE_VALIDATION_MAX + 1, 2048 * MB]) {
    const problem = sizeProblem(file, raised, size);
    assert.equal(problem.code, 'CONTENT_DATA_TOO_LARGE');
    assert.match(problem.message, /accepted only after a check of the whole file, today at most 64 MB/);
  }
  const reader = bytesReader(good.subarray(0, 65_536), WHOLE_VALIDATION_MAX + 1);
  const refused = await checkFormat(fwix, reader, null, '"a.fwix"');
  assert.equal(refused.code, 'CONTENT_DATA_TOO_LARGE');
});

test('a lower limit of the site holds too', T, () => {
  const lowered = resolveDataSettings({ files: { allow: ['indexed'], limits: { indexed: { maxBytes: 1000 } } } });
  const problem = sizeProblem({ kind, format: fwix, label: '"a.fwix"' }, lowered, 1001);
  assert.match(problem.message, /this site's indexed limit/);
});

test('a small file that unpacks to more than the bound is refused while it is read', T, async () => {
  const bomb = await indexedFile({ records: 12, payload: new Uint8Array(MB - 100) });
  assert.ok(bomb.length < MB / 4, `${bomb.length} bytes hold 12 MB`);
  assert.deepEqual(await checkIndexedFile(memorySource(bomb), '"a.fwix"', 12 * MB), { ok: true });
  let reads = 0;
  const read = async (offset, length) => {
    reads += 1;
    return bomb.subarray(offset, offset + length);
  };
  const refused = await checkIndexedFile({ size: bomb.length, read }, '"a.fwix"', 3 * MB);
  assert.equal(refused.code, 'CONTENT_DATA_TOO_LARGE');
  assert.match(refused.message, /unpacks to more than/);
  assert.equal(reads, 1 + 4, 'the head, then the blocks up to the one past the bound');
});

test('a read that fails is an error, never a refusal of the file', T, async () => {
  const failing = { size: good.length, read: async () => Promise.reject(new Error('disk gone')) };
  await assert.rejects(check(good, failing), /disk gone/);
});

test('the whole check lets other work of the process run between its reads', T, async () => {
  let turns = 0;
  const timer = setInterval(() => (turns += 1), 0);
  try {
    await check(good);
  } finally {
    clearInterval(timer);
  }
  assert.ok(turns > 0, 'no other work ran during the check');
});

test('a windowed source gives exact bytes across windows and holds two of them', T, async () => {
  const bytes = good.subarray(0, 10_000);
  const reads = [];
  const source = windowedSource(
    bytes.length,
    async (offset, length) => {
      reads.push([offset, length]);
      return bytes.subarray(offset, offset + length);
    },
    4096,
  );
  assert.deepEqual(Buffer.from(await source.read(4000, 5000)), bytes.subarray(4000, 9000));
  assert.deepEqual(reads, [
    [0, 4096],
    [4096, 4096],
    [8192, 1808],
  ]);
  await source.read(4096, 10);
  assert.equal(reads.length, 3, 'the window before the last is still held');
  await source.read(0, 1);
  assert.equal(reads.length, 4, 'the oldest was let go');
  await assert.rejects(source.read(9999, 2), RangeError);
  const short = windowedSource(100, async () => bytes.subarray(0, 99));
  await assert.rejects(short.read(0, 1), /99 of 100 bytes/);
});

test(
  'a file on disk is checked whole; one that changes meanwhile is neither accepted nor called broken',
  T,
  async () => {
    const file = path.join(dir, 'a.fwix');
    await writeFile(file, good);
    assert.deepEqual(await checkFile(file, good.length, fwix, '"a.fwix"'), { ok: true });
    assert.equal(await checkFile(file, good.length + 1, fwix, '"a.fwix"'), null);
    const handle = await open(file, 'r');
    const changing = { ...fwix };
    changing.checkWhole = async (source, label) => {
      const checked = await fwix.checkWhole(source, label);
      await writeFile(file, broken); // the same size, other bytes
      return checked;
    };
    try {
      assert.equal(await checkHandle(handle, good.length, changing, '"a.fwix"'), null);
    } finally {
      await handle.close();
    }
  },
);
