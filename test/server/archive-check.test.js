// The reading of a whole archive before a restore touches anything (src/server/backup/archive-reader.ts), on archives
// written by hand: names and entries that lead out of the folder, special files, files that are not the ones the
// manifest lists. Each is refused by `data restore` with the folders as they were.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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

const { 'foliwake.env': ENV, [`.backup-snapshots/${DATABASE}`]: COPY } = FILES;
const DATA_ONLY = { 'foliwake.env': ENV, [`.backup-snapshots/${DATABASE}`]: COPY };
const dataOnly = () => ({ version: 1, databases: [DATABASE] });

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
});

const listOf = (files) =>
  Buffer.from(
    Object.entries(files)
      .map(([name, bytes]) => `${JSON.stringify({ name, ...entryOf(bytes) })}\n`)
      .join(''),
  );

/** A name that the header has no room for stands in an entry before it. */
const entryFor = (name, bytes) =>
  name.length > 99 ? Buffer.concat([longName(name), file('long', bytes)]) : file(name, bytes);
const filesOf = (files) => Object.entries(files).map(([name, bytes]) => entryFor(name, bytes));

/** The manifest and, with version 2, the list of files `listed` and its hash. */
function aboutEntries(manifest, listed) {
  const named = (name, bytes) => file(`.backup-snapshots/${name}`, bytes);
  if (manifest.version !== 2) return [named('foliwake-backup.json', JSON.stringify(manifest))];
  const list = listOf(listed);
  const text = JSON.stringify({ list: entryOf(list), ...manifest });
  return [named('foliwake-backup.json', text), named('foliwake-files.jsonl', list)];
}

/** An archive of these entries (Buffers), the manifest and the usual files, in this order. */
function archiveOf({ first = [], files = FILES, listed = FILES, last = [], manifest = instanceManifest() }) {
  const at = path.join(mkdtempSync(path.join(tmp, 'archive-')), 'backup.tar.gz');
  const usual = manifest.version === 1 ? DATA_ONLY : files;
  const all = [...first, ...aboutEntries(manifest, listed), ...filesOf(usual), ...last, end()];
  writeFileSync(at, gzip(Buffer.concat(all)));
  return at;
}

/** What is in a data folder but for the lock file of the backups, which stays. */
const contentOf = (data) => readdirSync(data).filter((name) => !/^\.(backup|first-start)\.lock/.test(name));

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
  assert.deepEqual(contentOf(data), []);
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
  'a symbolic link': [[symlink('escape', '../outside')], /the link "escape" leads out of the folder/],
  'a symbolic link to an absolute place': [[symlink('escape', '/tmp')], /"escape" has an absolute target/],
  'a symbolic link out through another one': [
    [dir('a'), symlink('a/up', '..'), symlink('escape', 'a/up/../outside')],
    /"escape" leads out of the folder/,
  ],
  'a file below a symbolic link': [
    [symlink('escape', '.'), file('escape/outside', 'x')],
    /"escape\/outside" lies below something that is not a folder/,
  ],
  'a hard link to a file outside': [
    [header({ name: 'escape', type: '1', linkname: '../outside' })],
    /"escape" is a second name of no file before it/,
  ],
  'a device': [[header({ name: 'device', type: '3' })], /"device" is a special file/],
  'a FIFO': [[header({ name: 'fifo', type: '6' })], /"fifo" is a special file/],
  'one name twice': [[file('twice', 'a'), file('twice', 'b')], /duplicate path "twice"/],
  'a file below a file': [[file('a', 'x'), file('a/b', 'x')], /the place of "a" is taken/],
};

describe('an archive with a hostile entry is refused, and nothing is touched', () => {
  for (const [what, [entries, message]] of Object.entries(HOSTILE)) {
    test(what, T, async () => {
      await assertRefused(archiveOf({ first: entries, manifest: dataOnly() }), message, { settings: false });
      await assertRefused(archiveOf({ last: entries, manifest: dataOnly() }), message, { settings: false });
      await assertRefused(archiveOf({ last: entries }), message);
    });
  }
});

describe('the manifest of an instance and the files must agree', () => {
  test('the archive as it was made is restored', T, async () => {
    const { data, settingsDir, error } = await restoreOf(archiveOf({ first: [dir('state')] }));
    assert.ifError(error);
    assert.deepEqual(contentOf(data).sort(), ['foliwake.env', 'state']);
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
    await assertRefused(archiveOf({ last: [file('added', 'x')] }), /does not list "added"/);
    const whole = archiveOf({});
    writeFileSync(whole, readFileSync(whole).subarray(0, -40));
    await assertRefused(whole, /backup is damaged/);
  });

  test('settings that are not there, that lead out of their folder, or two for one place', T, async () => {
    const { '.backup-snapshots/.instance/.env': _gone, ...files } = FILES;
    await assertRefused(archiveOf({ files, listed: files }), /"\.backup-snapshots\/\.instance\/\.env" is missing/);
    const [proxy] = instanceManifest().include;
    for (const include of [[{ ...proxy, name: '../../outside' }], [proxy, { ...proxy, path: '/other' }]]) {
      await assertRefused(archiveOf({ manifest: { ...instanceManifest(), include } }), /manifest is damaged/);
    }
  });

  test('a copy of a database that the manifest does not name would be lost: refused', T, async () => {
    const without = { ...instanceManifest(), databases: [] };
    await assertRefused(archiveOf({ manifest: without }), /does not name "\.backup-snapshots\/state\/a\.sqlite"/);
    const old = { version: 1, databases: [] };
    await assertRefused(archiveOf({ manifest: old }), /does not name/, { settings: false });
  });

  test('a database whose place is a folder, or below another database', T, async () => {
    const inPlace = [file(`${DATABASE}/x`, 'x')];
    await assertRefused(archiveOf({ last: inPlace, manifest: dataOnly() }), /is not a database/, { settings: false });
  });

  test('a database that SQLite cannot read, although its hash is right', T, async () => {
    const broken = Buffer.from(databaseBytes);
    broken.fill(0xff, 100, 1000);
    const files = { ...FILES, [`.backup-snapshots/${DATABASE}`]: broken };
    await assertRefused(archiveOf({ files, listed: files }), /database "state\/a\.sqlite" cannot be read/);
  });

  test('more than fits on the disk, or a manifest without an end, is refused before the data', T, async () => {
    const huge = { ...instanceManifest(), totals: { files: 1, bytes: Number.MAX_SAFE_INTEGER } };
    await assertRefused(archiveOf({ manifest: huge }), /no room to unpack the backup/);
    const long = { ...instanceManifest(), more: 'x'.repeat(17 * 1024 * 1024) };
    await assertRefused(archiveOf({ manifest: long }), /manifest is too large/);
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
      assert.deepEqual(readdirSync(settingsDir), [name], 'nothing of the archive is left beside it');
      assert.equal(readFileSync(path.join(settingsDir, name), 'utf8'), 'mine');
      assert.deepEqual(contentOf(data), []);
      rmSync(settingsDir, { recursive: true });
    }
  });

  test(
    'a failure among the settings takes away what was written, folders too; the next run goes through',
    T,
    async () => {
      const root = mkdtempSync(path.join(tmp, 'half-'));
      const [data, settingsDir] = ['data', 'settings'].map((name) => path.join(root, name));
      const archive = archiveOf({});
      mkdirSync(settingsDir);
      const real = fs.openSync;
      fs.openSync = (file, ...args) => {
        if (!String(file).includes('settings/include/proxy.conf')) return real(file, ...args);
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      };
      syncBuiltinESMExports();
      try {
        await assert.rejects(restoreDataDir(data, archive, { settingsDir }), /no space/);
      } finally {
        fs.openSync = real;
        syncBuiltinESMExports();
      }
      assert.deepEqual([readdirSync(settingsDir), contentOf(data)], [[], []]);
      writeFileSync(path.join(settingsDir, '.env'), FILES['.backup-snapshots/.instance/.env'], { mode: 0o644 });
      await restoreDataDir(data, archive, { settingsDir }); // the same file, as a run that was killed leaves it
      assert.equal(statSync(path.join(settingsDir, '.env')).mode & 0o777, 0o600);
    },
  );

  test('--json tells chosen facts of the manifest alone', T, () => {
    const root = mkdtempSync(path.join(tmp, 'json-'));
    const archive = archiveOf({ manifest: { ...instanceManifest(), sites: [{ id: 'one', extra: 'x' }], extra: 'x' } });
    const cli = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));
    const args = ['data', 'restore', '--data', path.join(root, 'data'), '--from', archive, '--json'];
    const ran = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(ran.status, 0, ran.stderr);
    const { instance } = JSON.parse(ran.stdout);
    const facts = ['engine', 'image', 'include', 'madeAt', 'server', 'sites', 'totals'];
    assert.deepEqual([Object.keys(instance).sort(), instance.sites], [facts, ['one']]);
  });

  test('places that lie in one another are refused before anything is written or cleaned', T, async () => {
    const root = mkdtempSync(path.join(tmp, 'overlap-'));
    const [data, other] = ['data', 'other'].map((name) => path.join(root, name));
    const kept = path.join(data, '.restore', 'backup.tar.gz');
    mkdirSync(path.dirname(kept), { recursive: true });
    mkdirSync(other);
    copyFileSync(archiveOf({}), kept);
    symlinkSync(data, path.join(other, 'link'));
    const outside = archiveOf({});
    const refused = [
      [kept, {}, /lies in the data folder/],
      [path.join(other, 'link/.restore/backup.tar.gz'), {}, /lies in the data folder/],
      [outside, { settingsDir: path.join(data, 'settings') }, /lie in one another/],
      [outside, { settingsDir: path.join(other, 'link', 'settings') }, /lie in one another/],
      [outside, { settingsDir: root }, /lie in one another/],
    ];
    for (const [archive, options, message] of refused) {
      await assert.rejects(restoreDataDir(data, archive, options), message);
      assert.deepEqual([readdirSync(data), readdirSync(path.dirname(kept))], [['.restore'], ['backup.tar.gz']]);
    }
  });

  /** An archive of an instance with these included files, by their names below `include/`. */
  function archiveWith(included) {
    const { '.backup-snapshots/.instance/include/proxy.conf': _proxy, ...files } = FILES;
    for (const [name, text] of Object.entries(included)) {
      files[`.backup-snapshots/.instance/include/${name}`] = Buffer.from(text);
    }
    const include = Object.keys(included).map((name) => ({ path: `/${name}`, name }));
    return archiveOf({ files, listed: files, manifest: { ...instanceManifest(), include } });
  }

  const foldersIn = (root) => ['data', 'settings', 'outside'].map((name) => path.join(root, name));

  test('no file is removed for its name: neither an included one nor one of the operator', T, async () => {
    const [data, settingsDir] = foldersIn(mkdtempSync(path.join(tmp, 'named-')));
    mkdirSync(settingsDir);
    writeFileSync(path.join(settingsDir, '.env.restoring'), 'mine');
    const archive = archiveWith({ 'x.restoring': 'first', x: 'second' });
    // With a slash at the end, as a shell completes it.
    await restoreDataDir(`${data}/`, archive, { settingsDir: `${settingsDir}/` });
    const read = (name) => readFileSync(path.join(settingsDir, name), 'utf8');
    assert.deepEqual(['.env.restoring', 'include/x.restoring', 'include/x'].map(read), ['mine', 'first', 'second']);
  });

  test('a file whose name is as long as a system allows comes back', T, async () => {
    const [data, settingsDir] = foldersIn(mkdtempSync(path.join(tmp, 'long-')));
    const name = 'n'.repeat(240);
    await restoreDataDir(data, archiveWith({ [name]: 'text' }), { settingsDir });
    assert.equal(readFileSync(path.join(settingsDir, 'include', name), 'utf8'), 'text');
  });

  test('an archive in the settings folder is restored from there, and stays', T, async () => {
    const [data, settingsDir] = foldersIn(mkdtempSync(path.join(tmp, 'beside-')));
    const archive = path.join(settingsDir, 'backups', 'backup.tar.gz');
    mkdirSync(path.dirname(archive), { recursive: true });
    copyFileSync(archiveOf({}), archive);
    await restoreDataDir(data, archive, { settingsDir });
    assert.deepEqual(readdirSync(settingsDir).sort(), ['.env', 'backups', 'compose.yaml', 'include']);
    assert.ok(existsSync(archive));
  });

  test('a file outside, below a link in the settings folder, is not even read', T, async () => {
    const [data, settingsDir, outside] = foldersIn(mkdtempSync(path.join(tmp, 'unread-')));
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'proxy.conf'), 'proxy');
    mkdirSync(path.join(settingsDir, 'include'), { recursive: true });
    symlinkSync(outside, path.join(settingsDir, 'include/deep'));
    const real = fs.readFileSync;
    const reads = [];
    fs.readFileSync = (file, ...rest) => {
      reads.push(String(file));
      return real(file, ...rest);
    };
    syncBuiltinESMExports();
    try {
      const archive = archiveWith({ 'deep/proxy.conf': 'proxy' });
      await assert.rejects(restoreDataDir(data, archive, { settingsDir }), /exists already/);
    } finally {
      fs.readFileSync = real;
      syncBuiltinESMExports();
    }
    assert.deepEqual(
      reads.filter((file) => file.startsWith(path.join(settingsDir, 'include', 'deep'))),
      [],
    );
  });

  test('one folder mounted at two places is one folder', T, async () => {
    const [data, settingsDir] = foldersIn(mkdtempSync(path.join(tmp, 'mounted-')));
    for (const folder of [data, settingsDir]) mkdirSync(folder);
    const real = fs.statSync;
    // As two mounts of a folder answer: other paths, the same device and number.
    fs.statSync = (file, ...rest) => real(String(file).replace(settingsDir, data), ...rest);
    syncBuiltinESMExports();
    try {
      for (const place of [settingsDir, path.join(settingsDir, 'not/there')]) {
        await assert.rejects(restoreDataDir(data, archiveOf({}), { settingsDir: place }), /lie in one another/);
      }
    } finally {
      fs.statSync = real;
      syncBuiltinESMExports();
    }
    assert.deepEqual([readdirSync(data), readdirSync(settingsDir)], [[], []]);
  });

  test('an archive brings no lock and no restore of its own', T, async () => {
    for (const name of ['.first-start.lock', '.backup.lock', '.backup.lock-journal', '.restore/swap.json']) {
      const options = { last: [file(name, 'x')], manifest: dataOnly() };
      await assertRefused(archiveOf(options), /has a reserved name/, { settings: false });
    }
    for (const name of ['.first-start.lock', '.backup.lock', '.restore/swap.json']) {
      const manifest = { ...dataOnly(), databases: [DATABASE, name] };
      const options = { last: [file(`.backup-snapshots/${name}`, databaseBytes)], manifest };
      await assertRefused(archiveOf(options), /the database .* has a reserved name/, { settings: false });
    }
    // An older engine archives the empty lock file of this one as data.
    const [data] = foldersIn(mkdtempSync(path.join(tmp, 'locks-')));
    const archive = archiveOf({ last: [file('.backup.lock', '')], manifest: dataOnly() });
    await restoreDataDir(data, archive);
    const locks = () => ['.backup.lock', '.first-start.lock'].map((name) => fs.statSync(path.join(data, name)).ino);
    const before = locks();
    await restoreDataDir(data, archive, { replace: true });
    assert.deepEqual(locks(), before);
  });

  test('settings are not written through a link out of their folder', T, async () => {
    const root = mkdtempSync(path.join(tmp, 'linked-'));
    const [data, settingsDir, outside] = ['data', 'settings', 'outside'].map((name) => path.join(root, name));
    for (const folder of [settingsDir, outside]) mkdirSync(folder);
    const twoDeep = {
      ...instanceManifest(),
      include: [{ path: '/etc/deep/proxy.conf', name: 'deep/proxy.conf' }],
    };
    const { '.backup-snapshots/.instance/include/proxy.conf': proxy, ...files } = FILES;
    files['.backup-snapshots/.instance/include/deep/proxy.conf'] = proxy;
    const archive = archiveOf({ files, listed: files, manifest: twoDeep });
    const links = ['.env', 'include', 'include/deep'];
    for (const name of links) {
      const link = path.join(settingsDir, name);
      mkdirSync(path.dirname(link), { recursive: true });
      symlinkSync(name === '.env' ? path.join(outside, 'env') : outside, link);
      await assert.rejects(restoreDataDir(data, archive, { settingsDir }), /exists already/, name);
      assert.deepEqual([readdirSync(outside), contentOf(data)], [[], []]);
      rmSync(path.join(settingsDir, name.split('/')[0]), { recursive: true });
      assert.deepEqual(readdirSync(settingsDir), []);
    }
  });

  test('killed at any moment while it writes the settings, a restore can be run again', T, async () => {
    const archive = archiveOf({});
    const module = new URL('../../dist/server/data-backup.js', import.meta.url).href;
    let nth = 0;
    for (let isKilled = true; isKilled; nth++) {
      const root = mkdtempSync(path.join(tmp, 'again-'));
      const [data, settingsDir] = ['data', 'settings'].map((name) => path.join(root, name));
      const script = `import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        let left = ${nth};
        for (const name of ['openSync', 'writeSync', 'fsyncSync', 'chmodSync', 'linkSync', 'rmSync', 'mkdirSync']) {
          const real = fs[name];
          fs[name] = (...args) => {
            const isSettings = args.some((arg) => String(arg).startsWith(${JSON.stringify(settingsDir)}));
            if ((isSettings || typeof args[0] === 'number') && left-- === 0) process.kill(process.pid, 'SIGKILL');
            return real(...args);
          };
        }
        syncBuiltinESMExports();
        const { restoreDataDir } = await import(${JSON.stringify(module)});
        await restoreDataDir(...${JSON.stringify([data, archive, { settingsDir }])});`;
      const args = ['--no-warnings', '--input-type=module', '-e', script];
      const ran = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
      isKilled = ran.signal === 'SIGKILL';
      if (!isKilled) assert.equal(ran.status, 0, ran.stderr);
      const again = await restoreDataDir(data, archive, { settingsDir }).then(
        () => null,
        (error) => error.message,
      );
      const isDone = /The restore that was stopped is finished now|is not empty/.test(again);
      assert.ok(again === null || isDone, again);
      assert.deepEqual(contentOf(data).sort(), ['foliwake.env', 'state']);
      // A temporary file of the killed run may stay; it has a name that no file of the operator has.
      const whole = (folder) => readdirSync(folder).filter((name) => !/\.\d+\.[0-9a-f]{12}\.tmp$/.test(name));
      assert.deepEqual(whole(settingsDir).sort(), ['.env', 'compose.yaml', 'include'], `killed before ${nth}`);
      const env = readFileSync(path.join(settingsDir, '.env'));
      assert.deepEqual(env, FILES['.backup-snapshots/.instance/.env']);
      assert.deepEqual(whole(path.join(settingsDir, 'include')), ['proxy.conf']);
    }
    assert.ok(nth > 15, `${nth} moments`);
  });

  test('without --settings only the data is restored, and no setting stays in it', T, async () => {
    const { data, error } = await restoreOf(archiveOf({}), { settings: false });
    assert.ifError(error);
    assert.deepEqual(contentOf(data).sort(), ['foliwake.env', 'state']);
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
