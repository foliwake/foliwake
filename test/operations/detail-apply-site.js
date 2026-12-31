// What the tests of `foliwake operation gc --apply` share: a site with a history that is due, runs of the cleaning, and
// a look at what they left.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { cleanSite } from '../../dist/operations/detail-removal/cleaning.js';
import { inspectSite, reportSite } from '../../dist/operations/detail-removal/site-report.js';
import { createStateLock } from '../../dist/shared/state-lock.js';
import { NOW, addBranchOperation, addCore, addIntent, intentOf, makeState, project } from './detail-removal-site.js';

const CHILD = fileURLToPath(new URL('./detail-apply-child.mjs', import.meta.url));

/** Six operations that are due: three previews, a publication and two syncs. The others keep their lists. */
export function dueHistory(db) {
  for (const generation of [1, 2, 3, 4]) {
    addIntent(db, { id: `op_p${generation}`, days: 300 - generation, intent: intentOf({ generation }) });
  }
  for (const generation of [1, 2]) {
    const intent = intentOf({ channel: 'live', generation });
    addIntent(db, { id: `op_l${generation}`, kind: 'content_publish', days: 200 - generation, intent });
  }
  addIntent(db, { id: 'op_young', state: 'failed', days: 20, intent: intentOf({ generation: 99 }) });
  addCore(db, { id: 'co_old' });
  addCore(db, { id: 'co_older', days: 200 });
  addCore(db, { id: 'co_young', days: 10 });
  addCore(db, { id: 'co_publish', kind: 'publish', result: { state: 'done' } });
  addBranchOperation(db, { id: 'op_b' });
}
export const DUE = ['co_old', 'co_older', 'op_l1', 'op_p1', 'op_p2', 'op_p3'];

/** A site below `root` whose database `fill` filled. */
export async function filledSite(root, fill = dueHistory) {
  const dir = mkdtempSync(path.join(root, 'site-'));
  const { file, sites } = await project(dir);
  const site = sites.get('docs');
  const db = await makeState(site);
  try {
    fill(db, site);
  } finally {
    db.close();
  }
  return { dir, file, site };
}

/** Changes the setting in the configuration file, as an editor does. */
export function setKeepDays(file, keepDays) {
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.sites[0].operationDetails = { keepDays };
  writeFileSync(file, JSON.stringify(config));
}

export const shownOf = async (site) => reportSite(site, () => NOW);

/** What the person saw of the site, `now` or as of NOW: the report, and which operations it counted. */
export async function seenOf(site, now = NOW) {
  const { report: shown, candidates } = await inspectSite(site, () => now);
  return { shown, candidates };
}

/** Shows the site and cleans it, one operation in each batch; or cleans it after what was `seen` before. */
export async function apply(site, { seen, ...options } = {}) {
  const asked = { by: 'operator:test', pauseMs: 0, limits: { rows: 1, bytes: 1e9 } };
  return cleanSite({ site, ...asked, ...options, ...(seen ?? (await seenOf(site))) });
}

/** What `work` does with the database, on a connection of its own. */
export function withDatabase(site, work) {
  const db = new DatabaseSync(site.dbPath);
  db.exec('PRAGMA busy_timeout = 5000'); // the process that is being watched writes too
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const hasTable = (db, name) =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

const allRows = (db, table) => (hasTable(db, table) ? db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() : []);

/** The approvals and runs that the database remembers. */
export const records = (site) =>
  withDatabase(site, (db) => ({
    approvals: allRows(db, 'operation_retention').map(({ site: id, keep_days: keepDays }) => [id, keepDays]),
    runs: allRows(db, 'operation_cleanings'),
  }));

/** Every row with lists of the database: its times, and its body. */
export const operationRows = (site) =>
  withDatabase(site, (db) => [
    ...db
      .prepare('SELECT operation_id AS id, updated_at AS at, intent AS body, details_removed_at FROM operations')
      .all(),
    ...db.prepare('SELECT id, finished_at AS at, result AS body, details_removed_at FROM core_operations').all(),
  ]);

/** The operations without their lists, sorted. */
export const removedIds = (site) =>
  operationRows(site)
    .filter(({ details_removed_at: at }) => at !== null)
    .map(({ id }) => id)
    .sort();

const hasLists = ({ snapshot, results }) => snapshot !== undefined || (results?.[0].items.length ?? 0) > 0;

/** Holds after any stop: each row is whole or reduced, never between, and the journal counts just the reduced ones. */
export function assertWholeBatches(site) {
  withDatabase(site, (db) => assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'));
  const rows = operationRows(site).filter(({ id, body }) => body !== null && id !== 'co_publish');
  for (const { id, body, details_removed_at: at } of rows) assert.equal(hasLists(JSON.parse(body)), at === null, id);
  const noted = records(site).runs.reduce((sum, run) => sum + run.previews + run.publications + run.syncs, 0);
  assert.equal(noted, removedIds(site).length);
}

/** A cleaning in a process of its own; `blocks`: the largest file that it may write, for a disk without room. */
export async function applyInProcess({ file, seen, ...rest }, { blocks } = {}) {
  const request = JSON.stringify({ file, site: 'docs', ...seen, limits: { rows: 1, bytes: 1e9 }, ...rest });
  const command = [process.execPath, '--no-warnings', CHILD, request];
  const limited = ['/bin/sh', '-c', `ulimit -f ${blocks} && exec "$@"`, 'sh', ...command];
  const [program, ...args] = blocks === undefined ? command : limited;
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000 });
  const [stdout, [code, signal]] = await Promise.all([text(child.stdout), once(child, 'exit')]);
  return { code, signal, result: stdout === '' ? null : JSON.parse(stdout) };
}

/** Holds the site's state lock as a command of this process would, or one elsewhere; the answer gives it back. */
export function holdSite(site, host = os.hostname()) {
  const at = new Date().toISOString();
  withDatabase(site, (db) => {
    createStateLock(db); // makes its table
    const sql = `INSERT INTO state_lock (id, owner, pid, host, command, acquired_at)
      VALUES (1, 'test', ?, ?, 'test', ?)`;
    db.prepare(sql).run(process.pid, host, at);
  });
  return () => withDatabase(site, (db) => db.exec("DELETE FROM state_lock WHERE owner = 'test'"));
}
