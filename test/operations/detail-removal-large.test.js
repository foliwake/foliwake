// `foliwake operation gc` on a large state database: it reads one stored body at a time, so a process whose JavaScript
// heap is far smaller than the database gets through it, and a server goes on writing meanwhile. The same holds for
// `--apply`.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { fillLarge, makeState, project } from './detail-removal-site.js';

const MEASURE = fileURLToPath(new URL('./detail-removal-measure.mjs', import.meta.url));
const DATABASE_MB = 200;
/** Limits the old space of the heap; the memory of the whole process, SQLite's included, is larger. */
const HEAP_MB = 64;

const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-detail-large-'));
after(() => rmSync(dir, { recursive: true, force: true }));

let made;
let file;
let site;
before(async () => {
  const written = await project(dir);
  file = written.file;
  site = written.sites.get('docs');
  const db = await makeState(site);
  made = fillLarge(db, DATABASE_MB);
  db.close();
});

/** Runs the report in a process of its own; its answer. */
async function measured(...more) {
  const args = [`--max-old-space-size=${HEAP_MB}`, '--no-warnings', MEASURE, file, ...more];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'], timeout: 90_000 });
  const [stdout, code] = await Promise.all([text(child.stdout), once(child, 'exit').then(([status]) => status)]);
  assert.equal(code, 0);
  return JSON.parse(stdout);
}

test('a database of three times the heap of the process', { timeout: 120_000 }, async (t) => {
  assert.ok(statSync(site.dbPath).size > 0.9 * DATABASE_MB * 1024 ** 2);
  const { report, startMB, peakMB } = await measured();
  t.diagnostic(`${DATABASE_MB} MB in ${report.scanMs} ms; memory ${startMB} MB at the start, ${peakMB} MB at most`);
  assert.equal(report.blocked, null);
  assert.equal(report.removable.syncs.operations, made.syncs);
  assert.equal(report.removable.previews.operations, made.previews - 1);
});

/** Commits a small finished operation every few milliseconds, and prints when. */
const WRITER = `
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.argv[1]);
  db.exec('PRAGMA busy_timeout = ' + (process.argv[2] ?? 0));
  const insert = db.prepare(\`INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at)
    VALUES (?, 'code_prepare', 'done', '{}', ?, ?)\`);
  let count = 0;
  setInterval(() => {
    const now = new Date();
    insert.run('op_written_' + process.pid + '_' + count++, now.toISOString(), now.toISOString());
    console.log(Date.now());
  }, 5);`;

test('a server commits while the report reads, and the report is of one moment', { timeout: 120_000 }, async () => {
  const args = ['--no-warnings', '-e', WRITER, site.dbPath];
  const writer = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const written = text(writer.stdout);
  try {
    await once(writer.stdout, 'readable');
    const { report } = await measured();
    writer.kill();
    const commits = (await written).trim().split('\n').map(Number);
    const started = Date.parse(report.scannedAt);
    const during = commits.filter((at) => at > started && at < started + report.scanMs);
    assert.equal(report.blocked, null);
    assert.ok(during.length > 1, `${during.length} commits during ${report.scanMs} ms`);
    assert.ok(report.withoutLists > 0 && report.withoutLists < commits.length, String(report.withoutLists));
  } finally {
    writer.kill('SIGKILL');
  }
});

test('the lists are removed in batches, and a server commits between them', { timeout: 120_000 }, async (t) => {
  const args = ['--no-warnings', '-e', WRITER, site.dbPath, '5000']; // a server waits so long for its turn
  const writer = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  const written = text(writer.stdout);
  try {
    await once(writer.stdout, 'readable');
    const { cleaning, cleaningMs, firstBatchAt, lastBatchAt, peakMB } = await measured('apply');
    assert.deepEqual([writer.exitCode, writer.signalCode], [null, null], 'the writer still runs');
    writer.kill();
    const commits = (await written).trim().split('\n').map(Number);
    const during = commits.filter((at) => at >= firstBatchAt && at <= lastBatchAt);
    const waits = [...during, lastBatchAt].map((at, i) => at - (during[i - 1] ?? firstBatchAt));
    const longest = Math.max(...waits);
    const { batches, syncs, previews } = cleaning.removed;
    t.diagnostic(`${batches} batches in ${cleaningMs} ms, ${peakMB} MB of memory`);
    t.diagnostic(`${during.length} commits of the writer between them, which waited ${longest} ms at most`);
    assert.equal(cleaning.ended, 'done', cleaning.reason);
    assert.deepEqual([syncs, previews], [made.syncs, made.previews - 1]);
    assert.ok(batches > 10 && during.length > batches, `${during.length} commits beside ${batches} batches`);
    assert.ok(longest < 5_000, `a server's write would have failed after ${longest} ms`);
  } finally {
    writer.kill('SIGKILL');
  }
});
