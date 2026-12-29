// The check of a whole archive before a restore touches anything (src/server/backup/archive-check.ts), on archives
// written by hand: names and entries that lead out of the folder, special files, files that are not the ones the
// manifest lists. Each is refused by `data restore` with the folders as they were.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';

import { DataBackupError, backupDataDir, restoreDataDir } from '../../dist/server/data-backup.js';
import { dir, end, file, gzip, header, longName, pax, symlink } from '../acquisition/tarbuild.js';

const T = { timeout: 60_000 };
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-archive-check-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const DATABASE = 'state/a.sqlite';
const databaseBytes = (() => {
  const at = path.join(tmp, 'made.sqlite');
  const db = new DatabaseSync(at);
  db.exec('CREATE TABLE t (v TEXT)');
  db.close();
  return readFileSync(at);
})();

const entryOf = (bytes) => ({ size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
const FILES = {
  'foliwake.env': Buffer.from('FOLIWAKE_PREVIEW_SECRET=test-value\n'),
  [`.backup-snapshots/${DATABASE}`]: databaseBytes,
  '.backup-snapshots/.instance/.env': Buffer.from('FOLIWAKE_IMAGE=example\n'),
  '.backup-snapshots/.instance/compose.yaml': Buffer.from('name: mytest\n'),
  '.backup-snapshots/.instance/include/proxy.conf': Buffer.from('proxy\n'),
};

const instanceManifest = () => ({
  version: 2,
  databases: [DATABASE],
  madeAt: '2026-01-01T00:00:00.000Z',
  engine: { version: '1.0.0', build: null },
  server: null,
  image: { ref: null, digest: null },
  sites: [],
  discarded: [],
  include: [{ path: '/etc/proxy.conf', name: 'proxy.conf' }],
  totals: { files: 5, bytes: 1 },
  files: Object.fromEntries(Object.entries(FILES).map(([name, bytes]) => [name, entryOf(bytes)])),
});

const filesOf = (files) => Object.entries(files).map(([name, bytes]) => file(name, bytes));
const manifestEntry = (manifest) => file('.backup-snapshots/foliwake-backup.json', JSON.stringify(manifest));

/** An archive of these entries (Buffers), the usual files and the manifest, in this order. */
function archiveOf({ first = [], files = FILES, last = [], manifest = instanceManifest() }) {
  const at = path.join(mkdtempSync(path.join(tmp, 'archive-')), 'backup.tar.gz');
  writeFileSync(at, gzip(Buffer.concat([...first, ...filesOf(files), manifestEntry(manifest), ...last, end()])));
  return at;
}

/** Restores into new folders, with `outside` beside them; what the restore said and what is there afterwards. */
async function restoreOf(archive, { settings = true } = {}) {
  const root = mkdtempSync(path.join(tmp, 'root-'));
  const data = path.join(root, 'data');
  mkdirSync(data);
  writeFileSync(path.join(root, 'outside'), 'kept');
  const settingsDir = settings ? path.join(root, 'settings') : null;
  const result = await restoreDataDir(data, archive, { settingsDir }).then(
    () => null,
    (error) => error,
  );
  return { root, data, settingsDir, error: result };
}

async function assertRefused(archive, message, options) {
  const { root, data, settingsDir, error } = await restoreOf(archive, options);
  assert.ok(error instanceof DataBackupError, String(error));
  assert.match(error.message, message);
  assert.deepEqual(readdirSync(data), []);
  if (settingsDir) assert.equal(existsSync(settingsDir), false);
  assert.deepEqual(readdirSync(root).sort(), ['data', 'outside']);
  assert.equal(readFileSync(path.join(root, 'outside'), 'utf8'), 'kept');
}

/** Entries that an archive must not have, whichever version its manifest is of. */
const HOSTILE = {
  'a step up': [[file('../outside', 'x')], /"\.\.\/outside" is not a place in the folder/],
  'a step up in the middle': [[file('state/../../outside', 'x')], /is not a place in the folder/],
  'an absolute name': [[file('/tmp/foliwake-outside', 'x')], /is not a place in the folder/],
  'a step up in a pax name': [[pax({ path: '../outside' }), file('ok', 'x')], /is not a place in the folder/],
  'a step up in a GNU long name': [[longName('../outside'), file('ok', 'x')], /is not a place in the folder/],
  'a symbolic link': [[symlink('escape', '../outside')], /"escape" is a link or a special file/],
  'a file below a symbolic link': [
    [symlink('escape', '..'), file('escape/outside', 'x')],
    /"escape" is a link or a special file/,
  ],
  'a hard link to a file outside': [
    [header({ name: 'escape', type: '1', linkname: '../outside' })],
    /"escape" is a link or a special file/,
  ],
  'a device': [[header({ name: 'device', type: '3' })], /"device" is a link or a special file/],
  'a FIFO': [[header({ name: 'fifo', type: '6' })], /"fifo" is a link or a special file/],
  'one name twice': [[file('twice', 'a'), file('twice', 'b')], /duplicate path "twice"/],
  'a file below a file': [[file('a', 'x'), file('a/b', 'x')], /"a\/b" lies below something that is not a folder/],
};

describe('an archive with a hostile entry is refused, and nothing is touched', () => {
  for (const [what, [entries, message]] of Object.entries(HOSTILE)) {
    test(what, T, async () => {
      const dataOnly = { version: 1, databases: [DATABASE] };
      await assertRefused(archiveOf({ first: entries, manifest: dataOnly }), message, { settings: false });
      await assertRefused(archiveOf({ last: entries, manifest: dataOnly }), message, { settings: false });
      await assertRefused(archiveOf({ last: entries }), message);
    });
  }
});

describe('the manifest of an instance and the files must agree', () => {
  test('the archive as it was made is restored', T, async () => {
    const { data, settingsDir, error } = await restoreOf(archiveOf({ first: [dir('state')] }));
    assert.ifError(error);
    assert.deepEqual(readdirSync(data).sort(), ['foliwake.env', 'state']);
    assert.deepEqual(readdirSync(settingsDir).sort(), ['.env', 'compose.yaml', 'include']);
    // The archive written here gives every file the mode 644.
    for (const name of ['.env', 'compose.yaml', 'include/proxy.conf']) {
      assert.equal(statSync(path.join(settingsDir, name)).mode & 0o777, 0o600, name);
    }
  });

  test('a file that is changed, missing, added or cut off', T, async () => {
    const changed = { ...FILES, 'foliwake.env': Buffer.from('FOLIWAKE_PREVIEW_SECRET=evil-value\n') };
    await assertRefused(archiveOf({ files: changed }), /"foliwake\.env" is not as it was archived/);
    const { 'foliwake.env': _gone, ...fewer } = FILES;
    await assertRefused(archiveOf({ files: fewer }), /"foliwake\.env" is missing/);
    await assertRefused(archiveOf({ last: [file('added', 'x')] }), /manifest does not list "added"/);
    const whole = archiveOf({});
    writeFileSync(whole, readFileSync(whole).subarray(0, -40));
    await assertRefused(whole, /backup is damaged/);
  });

  test('settings that the manifest does not have, or that lead out of their folder', T, async () => {
    const { '.backup-snapshots/.instance/.env': _gone, ...files } = FILES;
    const without = instanceManifest();
    delete without.files['.backup-snapshots/.instance/.env'];
    await assertRefused(archiveOf({ files, manifest: without }), /settings that it names are missing/);
    const escaping = { ...instanceManifest(), include: [{ path: '/x', name: '../../outside' }] };
    await assertRefused(archiveOf({ manifest: escaping }), /manifest is damaged/);
  });

  test('a manifest of a later version is refused with a clear text', T, async () => {
    await assertRefused(archiveOf({ manifest: { ...instanceManifest(), version: 3 } }), /A newer Foliwake made this/);
  });
});

describe('where an instance is restored', () => {
  test('never over data, never over settings', T, async () => {
    const archive = archiveOf({});
    const root = mkdtempSync(path.join(tmp, 'taken-'));
    const [data, settingsDir] = ['data', 'settings'].map((name) => path.join(root, name));
    mkdirSync(data);
    writeFileSync(path.join(data, 'mine'), 'kept');
    await assert.rejects(restoreDataDir(data, archive, { settingsDir }), /is not empty/);
    await assert.rejects(restoreDataDir(data, archive, { settingsDir, replace: true }), /empty folder only/);
    assert.equal(readFileSync(path.join(data, 'mine'), 'utf8'), 'kept');
    rmSync(path.join(data, 'mine'));
    for (const name of ['.env', 'compose.yaml', 'include']) {
      mkdirSync(settingsDir);
      writeFileSync(path.join(settingsDir, name), 'mine');
      await assert.rejects(restoreDataDir(data, archive, { settingsDir }), /exists already/);
      assert.equal(readFileSync(path.join(settingsDir, name), 'utf8'), 'mine');
      assert.deepEqual(readdirSync(data), []);
      rmSync(settingsDir, { recursive: true });
    }
  });

  test('without --settings only the data is restored, and no setting stays in it', T, async () => {
    const { data, error } = await restoreOf(archiveOf({}), { settings: false });
    assert.ifError(error);
    assert.deepEqual(readdirSync(data).sort(), ['foliwake.env', 'state']);
  });

  test('an archive of the data alone has no settings to restore', T, async () => {
    const source = mkdtempSync(path.join(tmp, 'source-'));
    writeFileSync(path.join(source, 'foliwake.env'), 'FOLIWAKE_PREVIEW_SECRET=test-value\n');
    const archive = path.join(tmp, 'data-only.tar.gz');
    await backupDataDir(source, archive);
    await assertRefused(archive, /holds the data alone, no settings/);
    assert.ifError((await restoreOf(archive, { settings: false })).error);
  });
});
