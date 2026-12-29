// The file modes of a data folder after `foliwake data backup` and `restore` (src/server/data-backup.ts): a database
// stays private to its owner, so the store of a site on the data volume opens after a restore. Archives made before
// the backup kept that mode hold databases that everyone may read; they restore to a working store too. A store opens
// only in the folder it was made in, so each test restores in place, as `foliwake docker restore --replace` does.
// An archive may come from anywhere: all of it is checked before anything is
// unpacked or deleted.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { DATABASE_FILE, createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { DataBackupError, backupDataDir, restoreDataDir } from '../../dist/server/data-backup.js';

const T = { timeout: 60_000 };
const STORE = 'storage/foliwake-default-mytest';
const DATABASE = `${STORE}/${DATABASE_FILE}`;
const SNAPSHOTS = '.backup-snapshots';
const IS_WINDOWS = process.platform === 'win32';
// The modes below do not depend on who runs the tests (this file has a process of its own).
process.umask(0o022);
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-backup-modes-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** What is in a data folder but for the lock file of the backups, which stays. */
const contentOf = (data) => readdirSync(data).filter((name) => !/^\.(backup|first-start)\.lock$/.test(name));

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
  const names = readdirSync(root, { recursive: true }).filter((name) => !/^\.(backup|first-start)\.lock$/.test(name));
  return Object.fromEntries(names.sort().map((name) => [name, modeOf(path.join(root, name))]));
}

/** The content of `archive` in a new folder, with the modes the archive holds. */
function unpack(archive) {
  const unpacked = mkdtempSync(path.join(tmp, 'unpacked-'));
  execFileSync('tar', ['-xzpf', archive], { cwd: unpacked });
  return unpacked;
}

/** `archive` with its content changed by `change(folder)`. */
function changed(archive, change) {
  const unpacked = unpack(archive);
  change(unpacked);
  const result = `${unpacked}.tar.gz`;
  const env = { ...process.env, COPYFILE_DISABLE: '1' }; // no files of macOS's own
  execFileSync('tar', ['-czf', result, ...readdirSync(unpacked)], { cwd: unpacked, env });
  return result;
}

describe('file modes after a backup and a restore', () => {
  test('a restored site store opens, and every file and folder has the mode it had', T, async () => {
    const data = await dataFolder();
    const archive = path.join(tmp, 'modes.tar.gz');
    const before = modesBelow(data);
    await backupDataDir(data, archive);
    await restoreDataDir(data, archive, { replace: true });
    assert.deepEqual(modesBelow(data), before);
    await assertStoreReads(data);
  });

  test('the archive itself holds its databases as private files', T, async () => {
    const archive = path.join(tmp, 'private.tar.gz');
    await backupDataDir(await dataFolder(), archive);
    assert.equal(modeOf(path.join(unpack(archive), SNAPSHOTS, DATABASE)), '600');
  });

  test(
    'an archive of an earlier version, whose databases have mode 644, restores to a store that opens',
    T,
    async () => {
      const data = await dataFolder();
      const archive = path.join(tmp, 'earlier.tar.gz');
      await backupDataDir(data, archive);
      const earlier = changed(archive, (folder) => chmodSync(path.join(folder, SNAPSHOTS, DATABASE), 0o644));
      assert.equal(modeOf(path.join(unpack(earlier), SNAPSHOTS, DATABASE)), '644');
      await restoreDataDir(data, earlier, { replace: true });
      assert.equal(modeOf(path.join(data, DATABASE)), '600');
      await assertStoreReads(data);
    },
  );

  // Each makes the manifest's database something else; `outside` is a folder beside the data with one file of its own.
  const MANIPULATIONS = {
    'a link to a file outside': (folder, outside) => {
      rmSync(path.join(folder, SNAPSHOTS, DATABASE));
      symlinkSync(path.join(outside, DATABASE_FILE), path.join(folder, SNAPSHOTS, DATABASE));
    },
    'a file below a link to a folder outside': (folder, outside) => {
      rmSync(path.join(folder, SNAPSHOTS, STORE), { recursive: true });
      symlinkSync(outside, path.join(folder, SNAPSHOTS, STORE));
    },
    'a database whose place is below a link to a folder outside': (folder, outside) => {
      rmSync(path.join(folder, STORE), { recursive: true });
      symlinkSync(outside, path.join(folder, STORE));
    },
    'a database whose place is taken by a link': (folder, outside) => {
      mkdirSync(path.join(folder, STORE), { recursive: true });
      symlinkSync(path.join(outside, DATABASE_FILE), path.join(folder, DATABASE));
    },
    'a folder': (folder) => {
      rmSync(path.join(folder, SNAPSHOTS, DATABASE));
      mkdirSync(path.join(folder, SNAPSHOTS, DATABASE));
    },
    'a second name of another file': (folder) => {
      renameSync(path.join(folder, SNAPSHOTS, DATABASE), path.join(folder, 'other.sqlite'));
      linkSync(path.join(folder, 'other.sqlite'), path.join(folder, SNAPSHOTS, DATABASE));
      chmodSync(path.join(folder, 'other.sqlite'), 0o644);
    },
    'a file that is no database': (folder) => {
      writeFileSync(path.join(folder, SNAPSHOTS, DATABASE), 'only text', { mode: 0o644 });
    },
    'a file that is missing': (folder) => rmSync(path.join(folder, SNAPSHOTS, DATABASE)),
  };

  for (const [what, manipulate] of Object.entries(MANIPULATIONS)) {
    test(`refused before anything is unpacked or deleted: ${what}`, T, async () => {
      const data = await dataFolder();
      const archive = path.join(mkdtempSync(path.join(tmp, 'archive-')), 'backup.tar.gz');
      await backupDataDir(data, archive);
      const outside = mkdtempSync(path.join(tmp, 'outside-'));
      // A real database, so that only the link can be the reason.
      await restoreDataDir(path.join(outside, 'copy'), archive);
      renameSync(path.join(outside, 'copy', DATABASE), path.join(outside, DATABASE_FILE));
      rmSync(path.join(outside, 'copy'), { recursive: true });
      chmodSync(path.join(outside, DATABASE_FILE), 0o644);
      const before = { folder: modeOf(outside), files: modesBelow(outside) };
      const bad = changed(archive, (folder) => manipulate(folder, outside));
      const kept = modesBelow(data);

      await assert.rejects(restoreDataDir(data, bad, { replace: true }), (error) => {
        assert.ok(error instanceof DataBackupError, String(error));
        assert.match(
          error.message,
          /backup is damaged: "storage\/foliwake-default-mytest\/.*" is not a database of it/,
        );
        return true;
      });
      assert.deepEqual({ folder: modeOf(outside), files: modesBelow(outside) }, before);
      assert.deepEqual(modesBelow(data), kept, 'the data that was to be replaced is still there');
      await assertStoreReads(data);
    });
  }

  test('a good database before a damaged one is not restored either', T, async () => {
    const data = await dataFolder();
    const archive = path.join(tmp, 'two.tar.gz');
    await backupDataDir(data, archive);
    const second = 'storage/second.sqlite';
    const bad = changed(archive, (folder) => {
      chmodSync(path.join(folder, SNAPSHOTS, DATABASE), 0o644);
      writeFileSync(path.join(folder, SNAPSHOTS, second), 'only text');
      const manifest = JSON.stringify({ version: 1, databases: [DATABASE, second] });
      writeFileSync(path.join(folder, SNAPSHOTS, 'foliwake-backup.json'), manifest);
    });
    const into = mkdtempSync(path.join(tmp, 'into-'));
    await assert.rejects(restoreDataDir(into, bad), /"storage\/second.sqlite" is not a database/);
    assert.deepEqual(contentOf(into), []);
  });

  test('a database with a backslash in its name, outside Windows', { ...T, skip: IS_WINDOWS }, async () => {
    const data = await dataFolder();
    const name = 'storage/a\\b.sqlite';
    copyFileSync(path.join(data, DATABASE), path.join(data, name));
    const archive = path.join(tmp, 'backslash.tar.gz');
    await backupDataDir(data, archive);
    const into = mkdtempSync(path.join(tmp, 'into-'));
    await restoreDataDir(into, archive);
    assert.equal(modeOf(path.join(into, name)), '600');
  });

  test('a manifest that names a database twice, or the folder of the copies, is damaged', T, async () => {
    const data = await dataFolder();
    const archive = path.join(tmp, 'names.tar.gz');
    await backupDataDir(data, archive);
    const damaged = [[DATABASE, DATABASE], [`${SNAPSHOTS}/x`], ['storage/./x'], ['a\0b']];
    if (IS_WINDOWS) damaged.push(['..\\x.sqlite']);
    for (const databases of damaged) {
      const manifest = JSON.stringify({ version: 1, databases });
      const bad = changed(archive, (folder) => {
        writeFileSync(path.join(folder, SNAPSHOTS, 'foliwake-backup.json'), manifest);
      });
      const into = mkdtempSync(path.join(tmp, 'into-'));
      await assert.rejects(restoreDataDir(into, bad), /manifest is damaged/, manifest);
      assert.deepEqual(contentOf(into), []);
    }
  });
});
