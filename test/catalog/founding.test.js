// The record that a catalog was begun in a storage (src/catalog/founding.ts, docs/contracts/media-catalog.md §2.4): it
// is about that storage only, and a reset of another storage of the site keeps it, since the site may move back.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { recordFounding } from '../../dist/catalog/founding.js';
import { hasFounding } from '../../dist/catalog/index.js';
import { clearStateTables } from '../../dist/operations/storage-reset.js';

test('a founding is recorded for its storage, and outlives a reset of the state', () => {
  const db = new DatabaseSync(':memory:');
  assert.equal(hasFounding(db, 'file:///one'), false, 'a state without the table');
  for (let n = 0; n < 2; n += 1) recordFounding(db, 'file:///one');
  db.exec('CREATE TABLE operations (id TEXT)');
  assert.deepEqual(clearStateTables(db), ['operations']);
  assert.deepEqual([hasFounding(db, 'file:///one'), hasFounding(db, 'file:///two')], [true, false]);
  db.close();
});
