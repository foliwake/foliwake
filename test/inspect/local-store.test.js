// Opening a local folder for an inspection (src/inspect/open-store.ts and the filesystem store's read-only
// opening): only an existing, exact store is opened, read-only. An empty database file, a database of something
// else, a missing one or one that disappears is never created, initialised or migrated.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, renameSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';

import { createFilesystemStore, openFilesystemStoreReadOnly } from '@foliwake/versioned-repository/store/filesystem';

import { openInspection } from '../../dist/inspect/boundary.js';
import { RequestBudget } from '../../dist/inspect/budget.js';
import { Lanes } from '../../dist/inspect/lanes.js';
import { DEFAULT_LIMITS } from '../../dist/inspect/limits.js';
import { createFakeClock } from '../helpers/fake-clock.js';

const ROOT = await mkdtemp(path.join(os.tmpdir(), 'inspect-local-'));
after(() => rm(ROOT, { recursive: true, force: true }));
const DB = 'foliwake-store.sqlite';
const endpoint = pathToFileURL(ROOT).href;
let count = 0;

async function bucket() {
  const name = `bucket-${(count += 1)}`;
  const dir = path.join(ROOT, name);
  await mkdir(dir, { mode: 0o700 });
  return { name, dir, db: path.join(dir, DB) };
}

function inspect(name) {
  const { clock } = createFakeClock();
  const budget = new RequestBudget(DEFAULT_LIMITS, clock);
  const site = { store: { endpoint, bucket: name }, stateDir: ROOT, dbPath: path.join(ROOT, 'none.sqlite') };
  const inspection = openInspection({ site, budget });
  const lanes = new Lanes({ concurrency: 8, clock, deadline: budget.deadline });
  return { inspection, storage: inspection.forPhase(lanes.queue('test')) };
}

const files = async (dir) => (await readdir(dir)).sort();

test('an empty database file is refused and stays empty: no schema is created', async () => {
  const { name, dir, db } = await bucket();
  await writeFile(db, '', { mode: 0o600 });
  assert.throws(() => inspect(name), { code: 'STORE_UNAVAILABLE' });
  assert.equal(statSync(db).size, 0);
  assert.deepEqual(await files(dir), [DB]);
});

test('a database that is not a store is refused and left as it was', async () => {
  const { name, dir, db } = await bucket();
  const other = new DatabaseSync(db);
  other.exec('CREATE TABLE notes (text TEXT)');
  other.close();
  await chmod(db, 0o600);
  const before = statSync(db);
  assert.throws(() => inspect(name), { code: 'STORE_UNAVAILABLE' });
  const after = statSync(db);
  assert.deepEqual([after.size, after.mtimeMs], [before.size, before.mtimeMs]);
  assert.deepEqual(await files(dir), [DB]);
});

test('a missing folder or database is refused, and nothing is created', async () => {
  assert.throws(() => inspect('never-made'), { code: 'STORE_UNAVAILABLE' });
  assert.equal(existsSync(path.join(ROOT, 'never-made')), false);
  const { name, dir } = await bucket();
  assert.throws(() => inspect(name), { code: 'STORE_UNAVAILABLE' });
  assert.deepEqual(await files(dir), []);
});

test('a valid store is read read-only; a database that disappears after opening is not created again', async () => {
  const { name, dir, db } = await bucket();
  const store = createFilesystemStore({ root: dir });
  await store.putCreateOnly('refs/live.json', Buffer.from('{"site_release":"x"}'), 'application/json');
  store.close();
  const { inspection, storage } = inspect(name);
  assert.equal((await storage.ref('live')).status, 'ok');
  await assert.rejects(storage.records.get('refs/../x'), { code: 'INSPECT_KEY_REFUSED' });
  inspection.close();
  const again = inspect(name);
  await unlink(db);
  await Promise.allSettled([again.storage.ref('live')]);
  again.inspection.close();
  assert.equal(existsSync(db), false, 'the read did not create a new database');
});

test('a database replaced while SQLite opens it is refused: identity is taken before the open', async () => {
  const { dir, db } = await bucket();
  const store = createFilesystemStore({ root: dir });
  await store.putCreateOnly('refs/live.json', Buffer.from('{}'), 'application/json');
  store.close();
  const copy = path.join(ROOT, `copy-${count}.sqlite`);
  await copyFile(db, copy);
  await chmod(copy, 0o600);
  const afterOpen = () => renameSync(copy, db); // same bytes, another file
  const opening = { root: dir, databaseFile: DB, busyTimeoutMs: 100, afterOpen };
  assert.throws(() => openFilesystemStoreReadOnly(opening), { problem: 'identity_changed' });
});
