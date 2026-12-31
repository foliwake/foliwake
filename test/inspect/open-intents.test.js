// The open operations of an inspection (src/inspect/local-reads.ts): one statement over one snapshot, the row and
// byte limits decided in it, and the deadline checked on every row the statement scans.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { openInspection } from '../../dist/inspect/boundary.js';
import { RequestBudget } from '../../dist/inspect/budget.js';
import { systemClock } from '../../dist/inspect/clock.js';
import { Lanes } from '../../dist/inspect/lanes.js';
import { DEFAULT_LIMITS } from '../../dist/inspect/limits.js';
import { createMemoryStore } from '../../dist/store/memory.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'inspect-intents-'));
after(() => rm(ROOT, { recursive: true, force: true }));

const DDL =
  'CREATE TABLE operations (operation_id TEXT PRIMARY KEY, kind TEXT, state TEXT, intent TEXT, ' +
  'created_at TEXT, updated_at TEXT, message TEXT)';

function database(file, rows, intentOf = (i) => JSON.stringify({ operation_id: `op_${i}` })) {
  const db = new DatabaseSync(file);
  db.exec(DDL);
  db.exec('BEGIN');
  const insert = db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < rows; i += 1) {
    insert.run(`op_${i}`, 'k', i % 2 ? 'prepared' : 'done', intentOf(i), String(i).padStart(8, '0'), '', null);
  }
  db.exec('COMMIT');
  db.close();
}

function intents(file, limits = {}) {
  const budget = new RequestBudget({ ...DEFAULT_LIMITS, ...limits }, systemClock);
  const lanes = new Lanes({ concurrency: 8, clock: systemClock, deadline: budget.deadline });
  const site = { store: { endpoint: 'https://s3.example.com', bucket: 'b' }, stateDir: ROOT, dbPath: file };
  const storage = openInspection({ site, budget, store: createMemoryStore() }).forPhase(lanes.queue('intents'));
  const read = storage.openIntents();
  lanes.close();
  return { read, budget };
}

test('the row and byte limits are decided in the statement, in order, and charged as admitted', async () => {
  const file = path.join(ROOT, 'small.sqlite');
  database(file, 10);
  const all = intents(file).read;
  assert.deepEqual(
    all.intents.map((i) => [i.operation_id, i.state]),
    [1, 3, 5, 7, 9].map((i) => [`op_${i}`, 'prepared']),
  );
  const rows = intents(file, { intentRows: 2 });
  assert.deepEqual([rows.read.status, rows.read.intents.length, rows.read.stoppedBy], ['incomplete', 2, 'database']);
  assert.equal(rows.budget.used('intentRows'), 2);
  const bytes = intents(file, { intentBytes: 50 });
  assert.deepEqual([bytes.read.status, bytes.read.intents.length], ['incomplete', 2]);
  assert.equal(bytes.budget.used('intentBytes'), 46, 'the two admitted intents, measured in the same snapshot');
});

test('an open operation that says its lists were removed is not read as if it had none', async () => {
  const file = path.join(ROOT, 'reduced.sqlite');
  database(file, 4);
  const db = new DatabaseSync(file);
  db.exec('ALTER TABLE operations ADD COLUMN details_removed_at TEXT');
  assert.deepEqual([intents(file).read.status, intents(file).read.intents.length], ['complete', 2]);
  db.exec("UPDATE operations SET details_removed_at = '2026-12-01T03:00:00.000Z' WHERE operation_id = 'op_3'");
  db.close();
  const { status, intents: read, stoppedBy } = intents(file).read;
  assert.deepEqual([status, read, stoppedBy], ['incomplete', [], 'database']);
});

test('a large operations table with a short deadline: the statement stops at the deadline', async () => {
  const file = path.join(ROOT, 'large.sqlite');
  database(file, 300_000);
  const started = performance.now();
  const { read } = intents(file, { timeMs: 20 });
  const took = performance.now() - started;
  assert.deepEqual([read.status, read.stoppedBy], ['incomplete', 'time']);
  assert.ok(took < 1000, `answered after ${Math.round(took)} ms`);
});

/** A clock that moves one millisecond each time it is read: each deadline check is one step. */
function steppingClock() {
  let now = 0;
  return { now: () => now++, after: () => () => {}, reads: () => now };
}

function steppedIntents(file, timeMs, rows = 5) {
  const clock = steppingClock();
  const budget = new RequestBudget({ ...DEFAULT_LIMITS, timeMs, intentRows: rows }, clock);
  const lanes = new Lanes({ concurrency: 8, clock, deadline: budget.deadline });
  const site = { store: { endpoint: 'https://s3.example.com', bucket: 'b' }, stateDir: ROOT, dbPath: file };
  const read = openInspection({ site, budget, store: createMemoryStore() }).forPhase(lanes.queue('i')).openIntents();
  return { read, reads: clock.reads() };
}

test('a deadline that passes after the scan, while rows are returned, ends the statement', async () => {
  const empty = path.join(ROOT, 'empty.sqlite');
  database(empty, 0);
  const before = steppedIntents(empty, 1_000_000).reads; // clock reads outside the statement
  const file = path.join(ROOT, 'stepped.sqlite');
  database(file, 2000, () => '{}'); // every row is scanned once by the deadline check
  const read = steppedIntents(file, before + 2000).read; // passes exactly when the scan is over
  assert.deepEqual([read.status, read.stoppedBy, read.intents.length], ['incomplete', 'time', 0]);
});

/** The time of one statement that only scans the table with the same per-row function. */
function scanOnly(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  db.function('inspect_in_time', { deterministic: false }, () => 1);
  const started = performance.now();
  db.prepare("SELECT count(*) FROM operations WHERE inspect_in_time() AND state IN ('prepared')").get();
  const took = performance.now() - started;
  db.close();
  return took;
}

test('the work after the scan is bounded by the row limit, not by the number of open operations', async () => {
  const file = path.join(ROOT, 'many-open.sqlite');
  database(file, 400_000);
  const scan = Math.min(scanOnly(file), scanOnly(file));
  const started = performance.now();
  const { read } = intents(file, { intentRows: 2, timeMs: 60_000 });
  const took = performance.now() - started;
  assert.deepEqual([read.status, read.intents.length], ['incomplete', 2]);
  assert.ok(took < scan * 2.5 + 50, `${Math.round(took)} ms against a scan of ${Math.round(scan)} ms`);
});
