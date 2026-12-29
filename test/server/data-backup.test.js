// `foliwake data backup|restore` (src/server/data-backup.ts): consistent database copies taken while the
// database is open with uncommitted-to-file WAL pages, no caches, private archive, restore into an empty
// folder only (or --replace).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { writeArchive } from '../../dist/server/backup/archive.js';
import { withBackupLock } from '../../dist/server/backup/data-locks.js';
import { backupDataDir, isRebuiltCache, restoreDataDir } from '../../dist/server/data-backup.js';

const MODULE = fileURLToPath(new URL('../../dist/server/data-backup.js', import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-data-backup-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** What is in a data folder but for the lock file of the backups, which stays. */
const contentOf = (data) => readdirSync(data).filter((name) => !/^\.(backup|first-start)\.lock$/.test(name));

function put(root, rel, text) {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}

/** A data folder like a server's, with one database open in WAL mode while it is backed up. */
function dataFolder() {
  const data = mkdtempSync(path.join(tmp, 'data-'));
  put(data, 'foliwake.env', 'FOLIWAKE_PREVIEW_SECRET=test-value\n');
  put(data, 'storage/bucket/objects/ab', 'object bytes');
  put(data, 'state/mytest/cache/media/x.webp', 'variant');
  put(data, 'state/mytest/cache/purge-token', 'token-file');
  put(data, 'state/mytest/sources/content/acquisition/objects/1', 'cached');
  put(data, '.first-start.lock', '');
  put(data, '.foliwake.config.json.auth/secret', 'sign-in secret');
  chmodSync(path.join(data, '.foliwake.config.json.auth'), 0o700);
  const db = new DatabaseSync(path.join(data, 'state/mytest/state.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v TEXT);');
  db.prepare('INSERT INTO t VALUES (?)').run('kept in the WAL');
  return { data, db };
}

describe('data backup and restore', () => {
  test('what counts as a cache: exact places in the state of a site, no name alone', () => {
    const caches = ['cache/media', 'cache/originals', 'cache/pages', 'sources/c/acquisition', 'sources/c/item-cache'];
    for (const cache of caches) assert.equal(isRebuiltCache(`state/s/${cache}`), true, cache);
    const kept = [
      'state/s/cache',
      'sites/s/cache/media',
      'sites/s/frontend/cache/media',
      'cache/media',
      'state/s/archive/x/cache/media',
    ];
    for (const folder of kept) assert.equal(isRebuiltCache(folder), false, folder);
  });

  test('a backup while the database is open, restored into an empty folder', async () => {
    const { data, db } = dataFolder();
    const out = path.join(tmp, 'one.tar.gz');
    try {
      assert.ok(existsSync(path.join(data, 'state/mytest/state.sqlite-wal')), 'the write is still in the WAL');
      const summary = await backupDataDir(data, out);
      assert.equal(summary.databases, 1);
    } finally {
      db.close();
    }
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.equal(existsSync(path.join(data, '.backup-snapshots')), false, 'no staging left behind');
    const { stdout: names } = spawnSync('tar', ['-tzf', out], { encoding: 'utf8' });
    assert.doesNotMatch(names, /\.lock/);
    const target = path.join(tmp, 'restored');
    await restoreDataDir(target, out);
    const copy = new DatabaseSync(path.join(target, 'state/mytest/state.sqlite'), { readOnly: true });
    assert.deepEqual(
      copy
        .prepare('SELECT v FROM t')
        .all()
        .map((row) => row.v),
      ['kept in the WAL'],
    );
    copy.close();
    assert.equal(readFileSync(path.join(target, 'storage/bucket/objects/ab'), 'utf8'), 'object bytes');
    assert.equal(readFileSync(path.join(target, 'state/mytest/cache/purge-token'), 'utf8'), 'token-file');
    for (const gone of [
      'state/mytest/cache/media/x.webp',
      'state/mytest/sources/content/acquisition/objects/1',
      '.backup-snapshots',
    ]) {
      assert.equal(existsSync(path.join(target, gone)), false, gone);
    }
    assert.equal(statSync(target).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(target, '.foliwake.config.json.auth')).mode & 0o777, 0o700, 'folder modes kept');
  });

  // The production volume (2026-11-29): some 110 000 files in source snapshots, 3 folders deep. The old walk
  // spread each folder's files into push(): the call stack overflowed. A small stack (--stack-size=100)
  // overflows the same way at some 15 000 arguments, so 20 000 files reproduce it in a few seconds.
  test('a folder of many files on a small call stack (no spread, no recursion per file)', () => {
    const data = mkdtempSync(path.join(tmp, 'many-'));
    const folder = path.join(data, 'state/site/sources/docs/snapshots/ss_1');
    mkdirSync(folder, { recursive: true });
    for (let i = 0; i < 20_000; i++) writeFileSync(path.join(folder, `f${i}`), '');
    const out = path.join(tmp, 'many.tar.gz');
    const script = [
      `const { backupDataDir } = await import(${JSON.stringify(MODULE)});`,
      `const summary = await backupDataDir(${JSON.stringify(data)}, ${JSON.stringify(out)});`,
      'console.log(JSON.stringify(summary));',
    ].join('\n');
    const args = ['--stack-size=100', '--input-type=module', '-e', script];
    const ran = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout), { files: 20_000, databases: 0 });
  });

  test('an archive that is refused changes nothing, not even the mode of the folder', async () => {
    const source = mkdtempSync(path.join(tmp, 'other-'));
    put(source, 'foliwake.env', 'FOLIWAKE_PREVIEW_SECRET=test-value\n');
    const archive = path.join(tmp, 'no-manifest.tar.gz');
    assert.equal(spawnSync('tar', ['-czf', archive, 'foliwake.env'], { cwd: source }).status, 0);
    const target = mkdtempSync(path.join(tmp, 'open-'));
    chmodSync(target, 0o711); // an empty /data of the image
    await assert.rejects(restoreDataDir(target, archive), /not a Foliwake data backup/);
    assert.deepEqual(contentOf(target), []);
    assert.equal(statSync(target).mode & 0o777, 0o711);
  });

  /** Runs `work` with a `tar` that runs `script` first (`$count`: which call it is), then the real one. */
  async function withTar(script, work) {
    const bin = mkdtempSync(path.join(tmp, 'bin-'));
    const tar = spawnSync('/bin/sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).stdout.trim();
    const count = `count=$(( $(cat '${bin}/count' 2>/dev/null || echo 0) + 1 )); echo $count > '${bin}/count'`;
    writeFileSync(path.join(bin, 'tar'), `#!/bin/sh\n${count}\n${script}\nexec '${tar}' "$@"\n`, { mode: 0o755 });
    const { PATH } = process.env;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      return await work();
    } finally {
      process.env.PATH = PATH;
    }
  }

  test('the data is unpacked in a private folder, and a full disk leaves nothing of it', async () => {
    const { data, db } = dataFolder();
    db.close();
    const archive = path.join(tmp, 'fails.tar.gz');
    await backupDataDir(data, archive);
    const target = mkdtempSync(path.join(tmp, 'open-'));
    chmodSync(target, 0o711);
    const real = fs.utimesSync;
    let seen = null;
    fs.utimesSync = () => {
      seen = statSync(path.join(target, '.restore')).mode & 0o777;
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(restoreDataDir(target, archive), /disk full/);
    } finally {
      fs.utimesSync = real;
      syncBuiltinESMExports();
    }
    assert.equal(seen, 0o700);
    assert.deepEqual(contentOf(target), []);
  });

  test('the archive is private while it is written, also over a file that others could read', async () => {
    const { data, db } = dataFolder();
    db.close();
    const out = path.join(tmp, 'open.tar.gz');
    writeFileSync(out, 'older', { mode: 0o644 });
    const seen = path.join(tmp, 'archive-mode');
    await withTar(`ls -l '${out}' | cut -c1-10 > '${seen}'`, () => backupDataDir(data, out));
    assert.equal(readFileSync(seen, 'utf8').trim(), '-rw-------');
  });

  test('two backups of one folder exclude each other', async () => {
    const { data, db } = dataFolder();
    db.close();
    let end;
    const isHeld = Promise.withResolvers();
    const first = withBackupLock(data, () => {
      isHeld.resolve();
      return new Promise((resolve) => (end = resolve));
    });
    await isHeld.promise;
    const second = path.join(tmp, 'second.tar.gz');
    await assert.rejects(backupDataDir(data, second), /Another backup or restore of this data runs/);
    assert.equal(existsSync(second), false);
    end();
    await first;
    await backupDataDir(data, second);
  });

  test('files whose names only begin like those of the locks are data', async () => {
    const { data, db } = dataFolder();
    db.close();
    const names = ['.backup.lock.notes', '.first-start.lock.d/file', '.backup-snapshots.left-overs'];
    for (const name of names) put(data, name, name);
    const left = '.backup.lock.123.0123456789ab.tmp';
    put(data, left, '');
    const out = path.join(tmp, 'names.tar.gz');
    await backupDataDir(data, out);
    const target = path.join(tmp, 'names');
    await restoreDataDir(target, out);
    for (const name of names) assert.equal(readFileSync(path.join(target, name), 'utf8'), name);
    assert.equal(existsSync(path.join(target, left)), false);
  });

  test('links as site creation and the engine make them, chains too, are kept', async () => {
    const { data, db } = dataFolder();
    db.close();
    const links = {
      'sites/s/frontend/assets': 'version', // through which the next one goes
      'sites/s/frontend/logo.svg': 'assets/logo.svg',
      'sites/s/frontend/docs/logo.svg': '../logo.svg',
      'sites/s/frontend/nothing': 'not-there',
      'sites/s/frontend/loop': 'loop',
      'state/s/pushed/content': 'v-0123', // the current version of pushed pages
    };
    put(data, 'sites/s/frontend/version/logo.svg', '<svg/>');
    put(data, 'sites/s/frontend/docs/page.md', '# Page');
    put(data, 'state/s/pushed/v-0123/index.md', '# Pushed');
    for (const [name, target] of Object.entries(links)) symlinkSync(target, path.join(data, name));
    const out = path.join(tmp, 'links.tar.gz');
    await backupDataDir(data, out);
    const target = path.join(tmp, 'links');
    await restoreDataDir(target, out);
    for (const [name, to] of Object.entries(links)) assert.equal(readlinkSync(path.join(target, name)), to);
    assert.equal(readFileSync(path.join(target, 'sites/s/frontend/docs/logo.svg'), 'utf8'), '<svg/>');
    assert.equal(readFileSync(path.join(target, 'state/s/pushed/content/index.md'), 'utf8'), '# Pushed');
  });

  test('a link that leaves the data, also through another link, is named with what to do', async () => {
    for (const [name, to] of Object.entries({ out: 'up/../../x', there: '/etc/hosts' })) {
      const { data, db } = dataFolder();
      db.close();
      symlinkSync('state/..', path.join(data, 'up'));
      symlinkSync(to, path.join(data, name));
      const message = new RegExp(`The link "${name}" .* Remove it.* docker update --no-backup`);
      await assert.rejects(backupDataDir(data, path.join(tmp, 'leaves.tar.gz')), message);
    }
  });

  test('an archive that no restore would take is no backup', async () => {
    const { data, db } = dataFolder();
    db.close();
    const out = path.join(tmp, 'unusable.tar.gz');
    const cut = `for last in "$@"; do :; done; '/usr/bin/tar' "$@" && : > '${out}'; exit 0`;
    await assert.rejects(
      withTar(cut, () => backupDataDir(data, out)),
      /damaged/,
    );
    assert.equal(existsSync(out), false);
    const files = Array.from({ length: 1_000_001 }, (_, i) => `f${i}`);
    const content = { databases: [], plain: { folders: [], files, links: [] }, stage: () => ['foliwake-backup.json'] };
    await assert.rejects(writeArchive(data, out, content), /more than 1000000 files and folders/);
  });

  test('an archive that release 0.29.0 made is restored', async () => {
    const released = fileURLToPath(new URL('../fixtures/backup/data-backup-0.29.0.tar.gz', import.meta.url));
    const target = path.join(tmp, 'released');
    assert.deepEqual(await restoreDataDir(target, released), { files: 4, databases: 3, instance: null });
    const databases = {
      '.foliwake.config.json.auth/accounts.sqlite': 'accounts',
      'state/mytest/publisher.sqlite': 'state',
      'storage/mytest/foliwake-store.sqlite': 'storage',
    };
    for (const [name, value] of Object.entries(databases)) {
      const copy = new DatabaseSync(path.join(target, name), { readOnly: true });
      assert.equal(copy.prepare('SELECT v FROM t').get().v, value);
      copy.close();
      assert.equal(statSync(path.join(target, name)).mode & 0o777, 0o600);
    }
    assert.deepEqual(contentOf(target).sort(), [
      '.foliwake.config.json.auth',
      'foliwake.config.json',
      'foliwake.env',
      'sites',
      'state',
      'storage',
    ]);
    assert.equal(readFileSync(path.join(target, 'sites/mytest/frontend/site.yaml'), 'utf8'), 'title: Example\n');
  });

  test('a checkout that is cleaned during the backup: the backup looks again, once', async () => {
    const { data, db } = dataFolder();
    db.close();
    const objects = path.join(data, 'sites/mytest/frontend/.git/objects/pack');
    put(objects, 'pack-1.pack', 'old');
    put(objects, 'pack-2.pack', 'old');
    const out = path.join(tmp, 'cleaned.tar.gz');
    const cleaning = `[ $count = 1 ] && rm '${objects}'/pack-1.pack && echo new > '${objects}'/pack-3.pack`;
    await withTar(cleaning, () => backupDataDir(data, out));
    const target = path.join(tmp, 'cleaned');
    await restoreDataDir(target, out);
    const names = readdirSync(path.join(target, 'sites/mytest/frontend/.git/objects/pack')).sort();
    assert.deepEqual(names, ['pack-2.pack', 'pack-3.pack']);
  });

  test('a backup that fails for another reason, or that never stands still, fails', async () => {
    const { data, db } = dataFolder();
    db.close();
    const objects = path.join(data, 'sites/mytest/frontend/.git/objects/pack');
    for (const name of ['1', '2', '3']) put(objects, name, 'old');
    const out = path.join(tmp, 'never.tar.gz');
    await assert.rejects(
      withTar(`rm '${objects}'/$count`, () => backupDataDir(data, out)),
      /tar failed/,
    );
    assert.equal(existsSync(path.join(objects, '3')), true, 'it was tried twice, not more');
    await assert.rejects(
      withTar(`rm '${data}'/foliwake.env`, () => backupDataDir(data, out)),
      /tar failed/,
    );
  });

  test('restore refuses a folder with data unless it replaces it; a damaged manifest is refused', async () => {
    const { data, db } = dataFolder();
    db.close();
    const out = path.join(tmp, 'two.tar.gz');
    await backupDataDir(data, out);
    put(data, 'extra', 'written after the backup');
    await assert.rejects(restoreDataDir(data, out), /not empty/);
    await restoreDataDir(data, out, { replace: true });
    assert.equal(existsSync(path.join(data, 'extra')), false);
    assert.equal(existsSync(path.join(data, 'foliwake.env')), true);
    const empty = mkdtempSync(path.join(tmp, 'empty-'));
    put(empty, '.backup-snapshots/foliwake-backup.json', JSON.stringify({ version: 1, databases: ['../escape'] }));
    const bad = path.join(tmp, 'bad.tar.gz');
    const { execFileSync } = await import('node:child_process');
    execFileSync('tar', ['-czf', bad, '.backup-snapshots'], { cwd: empty });
    await assert.rejects(restoreDataDir(mkdtempSync(path.join(tmp, 'into-')), bad), /manifest is damaged/);
  });
});
