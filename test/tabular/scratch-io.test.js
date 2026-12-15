// The I/O of `foliwake index build` that tests through the CLI cannot reach: short writes, damaged run files,
// and the secret matcher of the site configuration's credential values.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { RunReader } from '../../dist/tabular/run-reader.js';
import { SortBuffer } from '../../dist/tabular/sort-buffer.js';
import { readStoredSites } from '../../dist/tabular/stored-sites.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { secretMatcher } from '../../dist/tabular/site-secrets.js';
import { encodeEntry } from '../../dist/tabular/run-writer.js';
import { writeAll } from '../../dist/tabular/write-all.js';

const T = { timeout: 30_000 };

test('writeAll finishes short writes and refuses a write without progress', T, async () => {
  const written = [];
  const trickle = {
    write: async (bytes, offset, length) => {
      const n = Math.min(3, length);
      written.push(...bytes.subarray(offset, offset + n));
      return { bytesWritten: n };
    },
  };
  const bytes = Uint8Array.from({ length: 50 }, (_, i) => i);
  await writeAll(trickle, bytes);
  assert.ok(written.length === 50 && written.every((b, i) => b === i), 'every byte, in order');
  const stuck = { write: async () => ({ bytesWritten: 0 }) };
  await assert.rejects(writeAll(stuck, bytes), /no progress/);
});

async function withRun(bytes, run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-run-test-'));
  try {
    const file = path.join(dir, 'run.bin');
    await writeFile(file, bytes);
    const reader = await RunReader.open(file);
    try {
      return await run(reader);
    } finally {
      await reader.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const entry = (n) => ({
  key: Uint8Array.of(n),
  primaryKey: new Uint8Array(0),
  row: Uint8Array.of(1, 2, n),
  ordinal: n,
});
const runBytes = (entries) => Buffer.concat(entries.flatMap(encodeEntry));

test('a run reader reads whole entries and refuses damaged runs at once', T, async () => {
  const good = runBytes([entry(1), entry(2), entry(3)]);
  const read = await withRun(good, async (reader) => {
    const out = [];
    for (let e = await reader.next(); e !== null; e = await reader.next()) out.push(e.ordinal);
    return out;
  });
  assert.ok(read.join() === '1,2,3', 'entries');
  await assert.rejects(
    withRun(good.subarray(0, good.length - 2), (r) =>
      r
        .next()
        .then(() => r.next())
        .then(() => r.next()),
    ),
    /ends inside an entry/,
  );
  const tooLong = Buffer.concat([Buffer.from([0x81, 0x10]), Buffer.alloc(10)]);
  await assert.rejects(
    withRun(tooLong, (r) => r.next()),
    /a field longer than its cap/,
  );
  const endless = Buffer.alloc(20, 0xff);
  await assert.rejects(
    withRun(endless, (r) => r.next()),
    /longer than 8 bytes/,
  );
});

test('the secret matcher: the engine secret set, and values under 3 characters as whole scalars', T, () => {
  // The engine's secret set: 3 characters or more anywhere; shorter values only as whole scalars.
  const leaks = secretMatcher(['LONG-CREDENTIAL-VALUE', 'abc', 'xy']);
  assert.ok(leaks('x LONG-CREDENTIAL-VALUE y') && leaks('zabcz') && leaks('xy'), 'found');
  assert.ok(!leaks('xyz') && !leaks('ab') && !leaks('LONG-CREDENTIAL'), 'not found');
});

test('the sort buffer allocates within its budget, arena and entry arrays together', T, () => {
  for (const [budget, size] of [
    [1 << 20, 8],
    [1 << 20, 3000],
    [4 << 20, 100],
  ]) {
    const buffer = new SortBuffer(budget);
    let n = 0;
    const next = () => ({
      key: Uint8Array.of(n % 256, n >> 8),
      primaryKey: new Uint8Array(0),
      row: new Uint8Array(size),
      ordinal: ++n,
    });
    for (let entry = next(); buffer.fits(entry); entry = next()) buffer.add(entry);
    const allocated = buffer.arena.length + buffer.columns.capacity * 28;
    assert.ok(buffer.count > 1 && allocated <= budget, `budget ${budget}, rows of ${size} bytes`);
    // Doubling, then one last step: a few dozen reallocations at most, never one per row.
    assert.ok(buffer.growths <= 40, `budget ${budget}, rows of ${size} bytes: ${buffer.growths} reallocations`);
  }
});

test('stored sites are read without touching the store; an unrelated or missing database is refused', T, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-store-test-'));
  try {
    const file = path.join(dir, 'accounts.sqlite');
    // The engine makes the store; the test adds one row directly (no organization rules to satisfy here).
    new SqliteSiteStore(file);
    const db0 = new DatabaseSync(file);
    db0.exec('PRAGMA foreign_keys = OFF');
    const entry = JSON.stringify({ id: 'demo', previewTokenEnv: 'DEMO_TOKEN' });
    db0.prepare('INSERT INTO sites VALUES (?, ?, ?, 1, 0, 0)').run('demo', 'default', entry);
    db0.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db0.close();
    const digest = async (f) =>
      createHash('sha256')
        .update(await readFile(f))
        .digest('hex');
    const before = await digest(file);
    const sites = readStoredSites(file);
    assert.ok(sites.length === 1 && sites[0].previewTokenEnv === 'DEMO_TOKEN', 'the stored site');
    assert.ok((await digest(file)) === before, 'reading changed the store');
    const other = path.join(dir, 'other.sqlite');
    const db = new DatabaseSync(other);
    db.exec('CREATE TABLE things (a TEXT)');
    db.close();
    assert.throws(() => readStoredSites(other), /not an initialized Foliwake site store/);
    assert.throws(() => readStoredSites(path.join(dir, 'missing.sqlite')), /does not exist/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
