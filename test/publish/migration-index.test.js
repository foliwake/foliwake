// The newest-migration lookup (sites.status without its operation list) reads one row through the
// preview-mode index: no scan of every intent, no sort. A database without the index gains it when opened.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { after, test } from 'node:test';

import { openDatabase } from '../../dist/publish/db.js';

const INDEX = 'operations_by_preview_mode_and_time';
const dirs = [];
after(async () => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const INSERT = `INSERT INTO operations (operation_id, kind, state, intent, created_at, updated_at, message)
  VALUES (?, 'preview', 'done', ?, ?, ?, NULL)`;

function insertRows(raw, count) {
  const insert = raw.prepare(INSERT);
  for (let i = 0; i < count; i++) {
    const mode = i % 3 === 0 ? 'migration' : 'selected';
    const at = new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString();
    insert.run(`op_${i}`, JSON.stringify({ operation_id: `op_${i}`, preview_mode: mode }), at, at);
  }
}

// The statements `fn` ran, by their SQL text.
function statementsOf(fn) {
  const { get } = StatementSync.prototype;
  const statements = [];
  StatementSync.prototype.get = function (...args) {
    statements.push(this.sourceSQL);
    return get.apply(this, args);
  };
  try {
    return { result: fn(), statements };
  } finally {
    StatementSync.prototype.get = get;
  }
}

const indexNames = (raw) =>
  raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'operations'")
    .all()
    .map((row) => row.name);

test('one query, a search through the index, no sort; the newest migration row', () => {
  const db = openDatabase(':memory:');
  try {
    insertRows(db.raw, 30);
    const { result, statements } = statementsOf(() => db.newestMigrationOperation());
    assert.equal(result.operation_id, 'op_27');
    assert.equal(statements.length, 1, 'one query');
    const plan = db.raw
      .prepare(`EXPLAIN QUERY PLAN ${statements[0]}`)
      .all()
      .map((step) => step.detail);
    assert.deepEqual(plan, [`SEARCH operations USING INDEX ${INDEX} (<expr>=?)`]);
  } finally {
    db.close();
  }
});

test('forward-only: a database without the index gains it when opened; reopening is a no-op', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-migration-index-'));
  dirs.push(dir);
  const dbPath = path.join(dir, 'publisher.sqlite');
  const first = openDatabase(dbPath);
  insertRows(first.raw, 4);
  first.close();
  const raw = new DatabaseSync(dbPath);
  raw.exec(`DROP INDEX ${INDEX}`);
  raw.close();

  const reopened = openDatabase(dbPath);
  assert.deepEqual(
    indexNames(reopened.raw).filter((name) => name === INDEX),
    [INDEX],
  );
  assert.equal(reopened.newestMigrationOperation().operation_id, 'op_3');
  reopened.close();
  const again = openDatabase(dbPath);
  assert.equal(indexNames(again.raw).filter((name) => name === INDEX).length, 1);
  again.close();
});
