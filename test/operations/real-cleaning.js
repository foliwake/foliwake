// The cleaning of `foliwake operation gc --apply` itself on a state database, for the tests of whoever reads it
// afterwards: the engine's own rule decides what loses its lists.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { cleanSite } from '../../dist/operations/detail-removal/cleaning.js';
import { inspectSite } from '../../dist/operations/detail-removal/site-report.js';
import { storageTarget } from '../../dist/sites/storage-config.js';

/** Long after everything that a test does: all of it is old enough. */
const MUCH_LATER = '2099-01-01T00:00:00.000Z';
const OPERATION_DETAILS = { keepDays: 7 };
const STORAGE = { endpoint: 'http://127.0.0.1:1', bucket: 'example' };

/** Cleans the database of the site `id`; how many operations lost their lists. */
export async function cleanDatabase(dbPath, id = 'local') {
  const folder = `${dbPath}.cleaning`; // a configuration and a record of the site of its own
  mkdirSync(folder, { recursive: true });
  const configFile = path.join(folder, 'foliwake.config.json');
  const entry = { id, stateDir: '.', storage: STORAGE, operationDetails: OPERATION_DETAILS };
  writeFileSync(configFile, JSON.stringify({ sites: [entry] }));
  const target = storageTarget(STORAGE);
  const record = { schema: 'site-state-binding/1', site: id, storage_target: target, adopted: false };
  writeFileSync(path.join(folder, 'site-binding.json'), JSON.stringify(record));
  const places = { configFile, stateDir: folder, storageTarget: target };
  const site = { id, dbPath, operationDetails: OPERATION_DETAILS, ...places };
  const { report: shown, candidates } = await inspectSite(site, () => new Date(MUCH_LATER));
  const result = await cleanSite({ site, shown, candidates, by: 'operator:test', pauseMs: 0 });
  assert.equal(result.ended, 'done', JSON.stringify(result));
  const { previews, publications, syncs } = result.removed;
  return { operations: previews + publications, core_operations: syncs };
}

/** When each operation lost its lists, by its ID; those that have them are not in it. */
export function removalTimes(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const marked = (table, id) =>
    db.prepare(`SELECT ${id} AS id, details_removed_at AS at FROM ${table} WHERE details_removed_at IS NOT NULL`).all();
  try {
    const rows = [...marked('operations', 'operation_id'), ...marked('core_operations', 'id')];
    return new Map(rows.map(({ id, at }) => [id, at]));
  } finally {
    db.close();
  }
}
