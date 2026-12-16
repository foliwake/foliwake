// The file modes of a data folder after `foliwake data backup` and `restore` (src/server/data-backup.ts): a database
// stays private to its owner, so the store of a site on the data volume opens after a restore. Archives made before
// the backup kept that mode hold databases that everyone may read; they restore to a working store too. A store opens
// only in the folder it was made in, so each test restores in place, as `foliwake docker restore --replace` does.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { DATABASE_FILE, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { backupDataDir, restoreDataDir } from '../../dist/server/data-backup.js';

const T = { timeout: 60_000 };
const STORE = 'storage/foliwake-default-mytest';
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-backup-modes-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const modeOf = (file) => (statSync(file).mode & 0o777).toString(8);

/** A data folder with the store of one site, and beside it a private file and one that everyone may read. */
async function dataFolder() {
  const data = mkdtempSync(path.join(tmp, 'data-'));
  mkdirSync(path.join(data, 'storage'), { mode: 0o700 });
  const store = createFilesystemStore({ root: path.join(data, STORE) });
  await store.putCreateOnly('site.json', Buffer.from('{"live":1}'));
  store.close();
  writeFileSync(path.join(data, 'foliwake.env'), 'FOLIWAKE_PREVIEW_SECRET=test-value\n', { mode: 0o600 });
  writeFileSync(path.join(data, 'page.md'), '# Page\n', { mode: 0o644 });
  return data;
}

async function assertStoreReads(data) {
  const store = createFilesystemStore({ root: path.join(data, STORE) });
  try {
    const object = await store.get('site.json');
    assert.equal(Buffer.from(object.body).toString(), '{"live":1}');
  } finally {
    store.close();
  }
}

/** The modes of every file and folder below `root`, by their relative paths. */
function modesBelow(root) {
  const names = readdirSync(root, { recursive: true }).sort();
  return Object.fromEntries(names.map((name) => [name, modeOf(path.join(root, name))]));
}

/** `archive` as an earlier version wrote it: its databases may be read by everyone. */
function asWrittenBefore(archive) {
  const unpacked = mkdtempSync(path.join(tmp, 'unpacked-'));
  execFileSync('tar', ['-xzf', archive], { cwd: unpacked });
  chmodSync(path.join(unpacked, '.backup-snapshots', STORE, DATABASE_FILE), 0o644);
  const older = `${archive}.older.tar.gz`;
  execFileSync('tar', ['-czf', older, ...readdirSync(unpacked)], { cwd: unpacked });
  return older;
}

describe('file modes after a backup and a restore', () => {
  test('a restored site store opens, and every file and folder has the mode it had', T, async () => {
    const data = await dataFolder();
    const archive = path.join(tmp, 'modes.tar.gz');
    await backupDataDir(data, archive);
    const before = modesBelow(data);
    await restoreDataDir(data, archive, { replace: true });
    assert.deepEqual(modesBelow(data), before);
    await assertStoreReads(data);
  });

  test('the archive itself holds its databases as private files', T, async () => {
    const archive = path.join(tmp, 'private.tar.gz');
    await backupDataDir(await dataFolder(), archive);
    const unpacked = mkdtempSync(path.join(tmp, 'look-'));
    execFileSync('tar', ['-xzf', archive], { cwd: unpacked });
    assert.equal(modeOf(path.join(unpacked, '.backup-snapshots', STORE, DATABASE_FILE)), '600');
  });

  test('an archive of an earlier version, with databases everyone may read, restores to a store that opens', T, async () => {
    const data = await dataFolder();
    const archive = path.join(tmp, 'earlier.tar.gz');
    await backupDataDir(data, archive);
    await restoreDataDir(data, asWrittenBefore(archive), { replace: true });
    assert.equal(modeOf(path.join(data, STORE, DATABASE_FILE)), '600');
    await assertStoreReads(data);
  });
});
