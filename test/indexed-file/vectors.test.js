// Golden vectors (docs/contracts/indexed-file.md §11): the writer rebuilds every checked-in file byte for byte,
// the reader and the whole check accept it, and the independent Python decoder reads the same records.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import * as lib from '@foliwake/indexed-file';

import { VECTORS } from '../../packages/indexed-file/vectors/inputs.mjs';
import { buildVector, recordsDigest, vectorRecords } from '../../packages/indexed-file/vectors/records.mjs';
import { bytesSource, oneLevel, row, STRING_META } from './craft.js';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../packages/indexed-file/vectors');
const MANIFEST = JSON.parse(readFileSync(path.join(DIR, 'vectors.json'), 'utf8'));
const T = { timeout: 60_000 };
const run = promisify(execFile);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const DECODER = path.join(DIR, 'fwix2_decode.py');

/** The independent decoder is part of T0's acceptance: a missing python3 fails the test, it is not skipped. */
async function requirePython() {
  try {
    await run('python3', ['--version']);
  } catch {
    assert.fail('python3 is needed for the independent decoder of the golden vectors');
  }
}

test('the manifest lists every vector input, for the current writer profile', T, () => {
  assert.equal(MANIFEST.writer, lib.WRITER_PROFILE);
  assert.deepEqual(
    MANIFEST.vectors.map((v) => v.name),
    VECTORS.map((v) => v.name),
  );
  const table = JSON.parse(readFileSync(path.join(DIR, 'unicode-assigned.json'), 'utf8'));
  assert.ok(table.unicode === lib.PINNED_UNICODE && table.assigned === lib.ASSIGNED_RANGES, 'the two Unicode tables');
  const levels = new Set(MANIFEST.vectors.map((v) => v.levels));
  assert.deepEqual([...levels].sort(), [1, 2]);
  assert.ok(MANIFEST.vectors.some((v) => v.records === 0));
});

for (const vector of VECTORS) {
  const entry = MANIFEST.vectors.find((v) => v.name === vector.name);

  test(`vector ${vector.name}: rebuilt byte for byte, read back, checked whole`, T, async () => {
    const stored = new Uint8Array(readFileSync(path.join(DIR, entry.file)));
    assert.equal(sha256(stored), entry.sha256);
    const rebuilt = await buildVector(vector, lib);
    assert.equal(sha256(rebuilt), entry.sha256, 'the writer no longer produces the golden bytes');
    const records = vectorRecords(vector, lib);
    assert.equal(recordsDigest(records), entry.recordsDigest);
    const report = await lib.verifyIndexedFile(bytesSource(stored));
    assert.equal(report.records, entry.records);
    assert.equal(report.header.levels, entry.levels);
    const file = await lib.openIndexedFile(bytesSource(stored), { accept: [vector.meta.tag] });
    const scanned = [];
    for await (const record of file.scan()) scanned.push(record);
    assert.equal(recordsDigest(scanned), entry.recordsDigest);
    for (const [i, record] of records.entries()) {
      const found = await file.get(record.key);
      assert.ok(found !== null && Buffer.from(found.payload).equals(Buffer.from(record.payload)), `record ${i}`);
    }
  });
}

test('the independent decoder reads every vector to the same records', T, async () => {
  await requirePython();
  for (const entry of MANIFEST.vectors) {
    const { stdout } = await run('python3', ['-I', DECODER, path.join(DIR, entry.file)]);
    const out = JSON.parse(stdout);
    assert.deepEqual(
      [out.records, out.levels, out.recordsDigest],
      [entry.records, entry.levels, entry.recordsDigest],
      entry.name,
    );
  }
});

/** Runs the decoder on `bytes`; resolves with its refusal line, or null when it accepted the file. */
async function decoderRefusal(dir, name, bytes) {
  const file = path.join(dir, `${name}.fwix`);
  await writeFile(file, bytes);
  try {
    await run('python3', ['-I', DECODER, file]);
    return null;
  } catch (error) {
    assert.equal(error.code, 1, `${name}: exit status`);
    assert.ok(!/Traceback/.test(error.stderr), `${name}: the decoder crashed`);
    assert.ok(/^refused: /.test(error.stderr), `${name}: no refusal line`);
    return error.stderr;
  }
}

async function withTempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fwix-decoder-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('the independent decoder refuses what the reader refuses, with a refusal, never a crash', T, async () => {
  await requirePython();
  const stored = new Uint8Array(readFileSync(path.join(DIR, 'string-row.fwix')));
  const plain = (meta) => JSON.parse(JSON.stringify(meta));
  const cases = {};
  for (const offset of [5, 92, 120, stored.length - 3]) {
    cases[`flip-${offset}`] = stored.slice();
    cases[`flip-${offset}`][offset] ^= 0x01;
  }
  const blocks = [[row('a'), row('b')]];
  cases['key-type-list'] = oneLevel({ ...STRING_META, key: [{ name: 'id', type: ['string'] }] }, blocks);
  cases['column-type-object'] = oneLevel({ ...STRING_META, columns: [{ name: 'id', type: { a: 1 } }] }, blocks);
  const group = { ...STRING_META, payload: 'row-json-group/1', primaryKey: [{ n: 1 }] };
  cases['primary-key-object'] = oneLevel(group, blocks);
  const bytesKey = plain({ ...STRING_META, payload: 'bytes', columns: undefined });
  cases['key-not-text'] = oneLevel(bytesKey, [[{ key: Uint8Array.of(0xff), payload: new Uint8Array(0) }]]);
  await withTempDir(async (dir) => {
    for (const [name, bytes] of Object.entries(cases)) {
      assert.ok((await decoderRefusal(dir, name, bytes)) !== null, `${name}: the decoder accepted it`);
      await assert.rejects(lib.verifyIndexedFile(bytesSource(bytes)), { name: 'IndexedFileError' }, name);
    }
  });
});
