// The cleaning of `foliwake operation gc --apply` itself on a state database, for the tests of whoever reads it
// afterwards: the engine's own rule decides what loses its lists.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { cleanSite } from '../../dist/operations/detail-removal/cleaning.js';

/** Long after everything that a test does: all of it is old enough. */
const MUCH_LATER = '2099-01-01T00:00:00.000Z';
const KEEP_DAYS = 7;

/** Cleans the database of the site `id`; how many operations lost their lists. */
export async function cleanDatabase(dbPath, id = 'local') {
  const folder = `${dbPath}.cleaning`; // a configuration of its own, and no record of another site
  mkdirSync(folder, { recursive: true });
  const configFile = path.join(folder, 'foliwake.config.json');
  writeFileSync(configFile, JSON.stringify({ sites: [{ id, operationDetails: { keepDays: KEEP_DAYS } }] }));
  const site = { id, dbPath, configFile, stateDir: folder, storageTarget: null };
  const shown = { keepDays: { value: KEEP_DAYS, from: 'site' }, scannedAt: MUCH_LATER };
  const result = await cleanSite({ site, shown, by: 'operator:test', pauseMs: 0 });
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
