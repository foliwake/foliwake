// Golden vectors (docs/contracts/indexed-file.md §11): the writer rebuilds every checked-in file byte for byte,
// the reader and the whole check accept it, and the independent Python decoder reads the same records.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import * as lib from '@foliwake/indexed-file';

import { VECTORS } from '../../packages/indexed-file/vectors/inputs.mjs';
import { buildVector, recordsDigest, vectorRecords } from '../../packages/indexed-file/vectors/records.mjs';
import { bytesSource } from './craft.js';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../packages/indexed-file/vectors');
const MANIFEST = JSON.parse(readFileSync(path.join(DIR, 'vectors.json'), 'utf8'));
const T = { timeout: 60_000 };
const run = promisify(execFile);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function python() {
  try {
    await run('python3', ['--version']);
    return true;
  } catch {
    return false;
  }
}

test('the manifest lists every vector input, for the current writer profile', () => {
  assert.equal(MANIFEST.writer, lib.WRITER_PROFILE);
  assert.deepEqual(
    MANIFEST.vectors.map((v) => v.name),
    VECTORS.map((v) => v.name),
  );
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
    for (const record of records) assert.deepEqual((await file.get(record.key))?.payload, record.payload);
  });
}

test('the independent decoder reads every vector to the same records', T, async (t) => {
  if (!(await python())) {
    t.skip('python3 is not installed');
    return;
  }
  const decoder = path.join(DIR, 'fwix2_decode.py');
  for (const entry of MANIFEST.vectors) {
    const { stdout } = await run('python3', ['-I', decoder, path.join(DIR, entry.file)]);
    const out = JSON.parse(stdout);
    assert.deepEqual(
      [out.records, out.levels, out.recordsDigest],
      [entry.records, entry.levels, entry.recordsDigest],
      entry.name,
    );
  }
});

test('the independent decoder refuses what the reader refuses', T, async (t) => {
  if (!(await python())) {
    t.skip('python3 is not installed');
    return;
  }
  const decoder = path.join(DIR, 'fwix2_decode.py');
  const stored = new Uint8Array(readFileSync(path.join(DIR, 'string-row.fwix')));
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const os = await import('node:os');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fwix-decoder-'));
  try {
    for (const offset of [5, 92, 120, stored.length - 3]) {
      const broken = stored.slice();
      broken[offset] ^= 0x01;
      const file = path.join(dir, `broken-${offset}.fwix`);
      await writeFile(file, broken);
      await assert.rejects(run('python3', ['-I', decoder, file]), { code: 1 });
      await assert.rejects(lib.verifyIndexedFile(bytesSource(broken)));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
