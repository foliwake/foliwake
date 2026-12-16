// `foliwake data restore --replace` with an archive it refuses (src/server/data-backup.ts): whatever is wrong with the
// archive, and also when it cannot be unpacked for another reason, the data folder is as it was, byte for byte and
// mode for mode. The old data goes only when the new data stands complete beside it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';

import { DataBackupError, backupDataDir, restoreDataDir } from '../../dist/server/data-backup.js';

const T = { timeout: 60_000 };
const SNAPSHOTS = '.backup-snapshots';
const WORK = '.foliwake-restore';
const DATABASE = 'state/mytest/state.sqlite';
process.umask(0o022);
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-restore-order-'));
after(() => rmSync(tmp, { recursive: true, force: true }));
const fresh = (name) => mkdtempSync(path.join(tmp, `${name}-`));

/** A data folder whose files say `text`, with a database, private and open files, and a folder of its own mode. */
function dataFolder(text) {
  const data = fresh('data');
  mkdirSync(path.join(data, 'state/mytest'), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(data, DATABASE));
  db.exec('CREATE TABLE t (v TEXT)');
  db.prepare('INSERT INTO t VALUES (?)').run(text);
  db.close();
  chmodSync(path.join(data, DATABASE), 0o600);
  writeFileSync(path.join(data, 'foliwake.env'), text, { mode: 0o600 });
  mkdirSync(path.join(data, 'storage'), { mode: 0o750 });
  writeFileSync(path.join(data, 'storage/big'), Buffer.alloc(300_000, text));
  writeFileSync(path.join(data, 'page.md'), text, { mode: 0o644 });
  chmodSync(data, 0o711);
  return data;
}

/** Everything in a folder, itself included: its mode and, of a file, its bytes. */
function contentsOf(root) {
  const entries = ['.', ...readdirSync(root, { recursive: true }).sort()];
  return entries.map((name) => {
    const full = path.join(root, name);
    const stats = lstatSync(full);
    return [name, (stats.mode & 0o7777).toString(8), stats.isFile() ? readFileSync(full, 'base64') : null];
  });
}

/** An archive of other data than the folder holds; `change(folder)` changes what is in it. */
async function archiveWith(change) {
  const archive = path.join(fresh('archive'), 'backup.tar.gz');
  await backupDataDir(dataFolder('new'), archive);
  if (!change) return archive;
  const unpacked = fresh('unpacked');
  execFileSync('tar', ['-xzpf', archive], { cwd: unpacked });
  change(unpacked);
  execFileSync('tar', ['-czf', archive, ...readdirSync(unpacked)], { cwd: unpacked });
  return archive;
}

/** The archive with its bytes changed by `change`. */
async function archiveBytes(change) {
  const archive = await archiveWith();
  writeFileSync(archive, change(readFileSync(archive)));
  return archive;
}

function flipped(bytes, place) {
  bytes[place] ^= 0xff;
  return bytes;
}

const manifestOf = (value) => (folder) =>
  writeFileSync(path.join(folder, SNAPSHOTS, 'foliwake-backup.json'), JSON.stringify(value));

const REFUSED = {
  'a file that is no archive': () => archiveBytes(() => Buffer.from('not an archive')),
  'an empty file': () => archiveBytes(() => Buffer.alloc(0)),
  'damaged in the middle': () => archiveBytes((bytes) => flipped(bytes, Math.floor(bytes.length / 2))),
  'a wrong checksum at its end': () => archiveBytes((bytes) => flipped(bytes, bytes.length - 8)),
  'cut off in the middle': () => archiveBytes((bytes) => bytes.subarray(0, Math.floor(bytes.length / 2))),
  'cut off in its last bytes': () => archiveBytes((bytes) => bytes.subarray(0, bytes.length - 4)),
  'an archive of something else': () =>
    archiveWith((folder) => rmSync(path.join(folder, SNAPSHOTS), { recursive: true })),
  'a manifest that is not JSON': () =>
    archiveWith((folder) => writeFileSync(path.join(folder, SNAPSHOTS, 'foliwake-backup.json'), '{')),
  'a manifest that is null': () => archiveWith(manifestOf(null)),
  'a manifest that names a file outside': () => archiveWith(manifestOf({ version: 1, databases: ['../escape'] })),
  'a manifest that names a missing database': () =>
    archiveWith(manifestOf({ version: 1, databases: [DATABASE, 'state/gone.sqlite'] })),
  'a manifest that names a file that is no database': () =>
    archiveWith((folder) => writeFileSync(path.join(folder, SNAPSHOTS, DATABASE), 'only text')),
  'a database that is a link': () =>
    archiveWith((folder) => {
      rmSync(path.join(folder, SNAPSHOTS, DATABASE));
      symlinkSync('/etc/hosts', path.join(folder, SNAPSHOTS, DATABASE));
    }),
};

describe('a refused archive leaves the old data as it was', () => {
  for (const [what, make] of Object.entries(REFUSED)) {
    test(what, T, async () => {
      const data = dataFolder('old');
      const before = contentsOf(data);
      const archive = await make();
      await assert.rejects(restoreDataDir(data, archive, { replace: true }), (error) => {
        assert.ok(error instanceof DataBackupError, String(error));
        assert.match(error.message, /Nothing in .* was changed\.$/);
        return true;
      });
      assert.deepEqual(contentsOf(data), before);
      const empty = fresh('empty');
      await assert.rejects(restoreDataDir(empty, archive), DataBackupError);
      assert.deepEqual(readdirSync(empty), [], 'nothing of it stays in an empty folder either');
    });
  }

  test('an archive that lies in the folder it would replace', T, async () => {
    const data = dataFolder('old');
    const inside = path.join(data, 'storage/backup.tar.gz');
    renameSync(await archiveWith(), inside);
    const before = contentsOf(data);
    await assert.rejects(restoreDataDir(data, inside, { replace: true }), /move it out of the folder first/);
    assert.deepEqual(contentsOf(data), before);
  });

  test('a disk that gets full while the archive is unpacked: said in plain words', T, async () => {
    const data = dataFolder('old');
    const archive = await archiveWith();
    const before = contentsOf(data);
    // What GNU tar says, after it has written a part.
    const bin = fresh('bin');
    const said = ['tar: big: Wrote only 9216 of 10240 bytes', 'tar: k: Cannot write: No space left on device'];
    const script = `#!/bin/sh\necho part > part\nprintf '%s\\n' '${said.join("' '")}' >&2\nexit 2\n`;
    writeFileSync(path.join(bin, 'tar'), script, { mode: 0o755 });
    const { PATH } = process.env;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      const full = /^The disk is full \(tar: big: Wrote only 9216 of 10240 bytes\)\. Nothing in .* was changed\.$/;
      await assert.rejects(restoreDataDir(data, archive, { replace: true }), { message: full });
    } finally {
      process.env.PATH = PATH;
    }
    assert.deepEqual(contentsOf(data), before);
  });

  test('new data that cannot take its place: the old data comes back', T, async () => {
    // The archive brings a folder with the name the restore works under, so the exchange fails half way.
    const archive = await archiveWith((folder) => {
      mkdirSync(path.join(folder, WORK));
      writeFileSync(path.join(folder, WORK, 'x'), 'x');
    });
    const data = dataFolder('old');
    const before = contentsOf(data);
    await assert.rejects(restoreDataDir(data, archive, { replace: true }), DataBackupError);
    assert.deepEqual(contentsOf(data), before);
  });
});

describe('a restore that was stopped', () => {
  // What is in the folder when the process ends at each step: the next restore puts the old data back first.
  const place = (data, work, from, names) => {
    mkdirSync(path.join(data, WORK, work), { recursive: true });
    for (const name of names) renameSync(path.join(from, name), path.join(data, WORK, work, name));
  };
  const STOPPED = {
    'while it unpacked': (data, next) => place(data, 'new', next, ['page.md']),
    'while it put the old data aside': (data, next) => {
      place(data, 'new', next, readdirSync(next));
      place(data, 'old', data, ['page.md', 'state']);
    },
    'while it put the new data in': (data, next) => {
      const old = readdirSync(data);
      place(data, 'old', data, old);
      place(data, 'placing', next, readdirSync(next));
      for (const name of ['page.md', 'storage']) {
        renameSync(path.join(data, WORK, 'placing', name), path.join(data, name));
      }
    },
  };

  for (const [when, stop] of Object.entries(STOPPED)) {
    test(when, T, async () => {
      const data = dataFolder('old');
      const before = contentsOf(data);
      stop(data, dataFolder('next'));
      assert.notDeepEqual(contentsOf(data), before);
      // Any restore does it, also one that is refused.
      const bad = await REFUSED['an archive of something else']();
      await assert.rejects(restoreDataDir(data, bad, { replace: true }), DataBackupError);
      assert.deepEqual(contentsOf(data), before);
    });
  }

  test('while it deleted the old data: the new data stays', T, async () => {
    const data = dataFolder('new');
    const before = contentsOf(data);
    cpSync(dataFolder('old'), path.join(data, WORK, 'old'), { recursive: true });
    await assert.rejects(restoreDataDir(data, await archiveWith()), /not empty/);
    assert.deepEqual(contentsOf(data), before);
  });
});

test('a good archive replaces everything, and nothing of the work stays', T, async () => {
  const data = dataFolder('old');
  writeFileSync(path.join(data, 'extra'), 'only in the old data');
  await restoreDataDir(data, await archiveWith(), { replace: true });
  const expected = dataFolder('new');
  chmodSync(expected, 0o700);
  const textOf = (root) => {
    const db = new DatabaseSync(path.join(root, DATABASE), { readOnly: true });
    const { v } = db.prepare('SELECT v FROM t').get();
    db.close();
    return v;
  };
  assert.equal(textOf(data), 'new');
  const withoutDatabase = (root) => contentsOf(root).filter(([name]) => name !== DATABASE);
  assert.deepEqual(withoutDatabase(data), withoutDatabase(expected));
  assert.equal(existsSync(path.join(data, WORK)), false);
});
