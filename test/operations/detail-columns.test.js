// The column that marks an operation whose lists were removed: added to databases from before it, also by several
// processes at once, and what core's own table does with a marked row.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { openOperationTable } from '../../dist/core/operations/table.js';
import { openDatabase } from '../../dist/publish/db.js';
import { reportSite } from '../../dist/operations/detail-removal/site-report.js';
import { NOW, addCore, addIntent, intentOf, makeState, project } from './detail-removal-site.js';
import { REMOVED_AT, reduceRows } from './reduced-rows.js';

const T = { timeout: 120_000 };
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-detail-columns-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const LATER_COLUMNS = [
  ['operations', 'details_removed_at'],
  ['core_operations', 'details_removed_at'],
  ['core_operations', 'trace_id'],
  ['invalidations', 'all_mutable'],
  ['invalidations', 'target'],
  ['purge_log', 'purger'],
  ['code_provenance', 'source_repository'],
];

function columnCount(db, table, column) {
  return db.prepare('SELECT COUNT(*) AS n FROM pragma_table_info(?) WHERE name = ?').get(table, column).n;
}

/** A site whose database has one operation in each table, and none of the later columns. */
async function oldSite() {
  const { sites } = await project(mkdtempSync(path.join(tmp, 'site-')));
  const site = sites.get('docs');
  const db = await makeState(site);
  addIntent(db, { id: 'op_old', intent: intentOf({ site: 'docs' }) });
  addCore(db, { id: 'co_old' });
  for (const [table, column] of LATER_COLUMNS) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  db.close();
  return site;
}

const ENGINE = fileURLToPath(new URL('../../dist/', import.meta.url));
// For each database that it is told: `<moment> <file>`. All processes wait for the same moment, then open it.
const OPENER = `
  import { createInterface } from 'node:readline';
  const [engine] = process.argv.slice(1);
  const { openDatabase } = await import(engine + 'publish/db.js');
  const { openOperationTable } = await import(engine + 'core/operations/table.js');
  const { openBranchDatabase } = await import(engine + 'branches/db.js');
  const opened = async (file) => {
    const db = openDatabase(file);
    const table = await openOperationTable(file);
    const branches = openBranchDatabase(file);
    const states = [db.loadIntent('op_old').state, table.get('docs', 'co_old').operation.state];
    states.push(branches.inStates(['done']).length);
    for (const one of [branches, table, db]) one.close();
    return states.join(' ');
  };
  console.log('ready');
  for await (const line of createInterface({ input: process.stdin })) {
    const [moment, file] = line.split('\\t');
    while (Date.now() < Number(moment));
    console.log(await opened(file).catch((error) => 'failed: ' + error.message));
  }`;

/** What each of four processes says when all of them open these databases, one after the other, at the same moments. */
async function openedTogether(files) {
  const args = ['--no-warnings', '--input-type=module', '-e', OPENER, ENGINE];
  const children = Array.from({ length: 4 }, () =>
    spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] }),
  );
  try {
    const lines = children.map((child) => createInterface({ input: child.stdout })[Symbol.asyncIterator]());
    const next = async () => (await Promise.all(lines.map((line) => line.next()))).map(({ value }) => value);
    assert.deepEqual(await next(), ['ready', 'ready', 'ready', 'ready']);
    const answers = [];
    for (const file of files) {
      const moment = Date.now() + 20;
      for (const child of children) child.stdin.write(`${moment}\t${file}\n`);
      answers.push(...(await next()));
    }
    return answers;
  } finally {
    for (const child of children) child.kill('SIGKILL');
  }
}

function assertOneOfEach(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const [table, column] of LATER_COLUMNS) assert.equal(columnCount(db, table, column), 1, `${table}.${column}`);
  } finally {
    db.close();
  }
}

test('several processes open an old database at once: each works, and each column is there once', T, async () => {
  const { dbPath } = await oldSite();
  assert.deepEqual(new Set(await openedTogether([dbPath])), new Set(['done succeeded 0']));
  assertOneOfEach(dbPath);
});

/** As a backup has it: a copy without a write-ahead log, which the first connection has to turn on. */
function restoredCopy(from, to) {
  const db = new DatabaseSync(from, { readOnly: true });
  db.prepare('VACUUM INTO ?').run(to);
  db.close();
  const copy = new DatabaseSync(to, { readOnly: true });
  assert.equal(copy.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  copy.close();
  return to;
}

test('several processes open a database that was just restored: none finds it locked', T, async () => {
  const { dbPath, stateDir } = await oldSite();
  const copies = Array.from({ length: 24 }, (_, i) =>
    restoredCopy(dbPath, path.join(stateDir, `restored-${i}.sqlite`)),
  );
  assert.deepEqual(new Set(await openedTogether(copies)), new Set(['done succeeded 0']));
  for (const copy of copies) assertOneOfEach(copy);
});

test('an old row is whole: nothing says that its lists were removed', T, async () => {
  const { dbPath } = await oldSite();
  const db = openDatabase(dbPath);
  assert.ok(db.loadIntent('op_old').snapshot.length > 0);
  assert.equal(db.allOperations()[0].details_removed_at, null);
  db.close();
  const table = await openOperationTable(dbPath);
  assert.equal('detailsRemovedAt' in table.get('docs', 'co_old').operation, false);
  table.close();
});

test('a reader of an old database does not add the column', T, async () => {
  const site = await oldSite();
  const report = await reportSite(site, () => NOW);
  assert.equal(report.blocked, null);
  assert.equal(report.removable.syncs.operations, 1);
  const db = new DatabaseSync(site.dbPath, { readOnly: true });
  assert.equal(columnCount(db, 'operations', 'details_removed_at'), 0);
  db.close();
});

test('the report of what could go does not count a reduced row again', T, async () => {
  const site = await oldSite();
  openDatabase(site.dbPath).close();
  (await openOperationTable(site.dbPath)).close();
  reduceRows(site.dbPath);
  const report = await reportSite(site, () => NOW);
  assert.equal(report.blocked, null);
  assert.deepEqual(
    report.byAge.map(({ bytes }) => bytes),
    [0, 0, 0, 0],
  );
  assert.equal(report.withoutLists, 2);
});

test('a worker that comes late does not write its result over a reduced one', T, async () => {
  const site = await oldSite();
  openDatabase(site.dbPath).close();
  const table = await openOperationTable(site.dbPath);
  try {
    reduceRows(site.dbPath);
    const before = table.get('docs', 'co_old');
    assert.equal(before.operation.detailsRemovedAt, REMOVED_AT);
    const outcome = { state: 'failed', result: { results: [] } };
    assert.equal(table.finish('co_old', before.claimGeneration, outcome, new Date()), false);
    assert.deepEqual(table.get('docs', 'co_old'), before);
  } finally {
    table.close();
  }
});
