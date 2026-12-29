// `data backup --instance` (src/server/backup/instance-backup.ts): one archive of a server that keeps running. What it
// holds, that nothing secret leaves it, and that a copy during which anything ran or changed is never kept.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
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

import { openOperationTable } from '../../dist/core/operations/table.js';
import { readArchive } from '../../dist/server/backup/archive-reader.js';
import { withBackupLock } from '../../dist/server/backup/data-locks.js';
import { backupDataDir, backupInstance, restoreDataDir } from '../../dist/server/data-backup.js';
import { recordServerStart } from '../../dist/server/one-port/server-start.js';
import {
  ACCOUNTS,
  SECRET,
  SITE,
  STATE,
  fakeClock,
  instanceFolder,
  openInServer,
  recordCommit,
  releaseId,
  whileCopying,
} from './instance-folder.js';

const T = { timeout: 120_000 };
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-instance-backup-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const modeOf = (file) => (statSync(file).mode & 0o777).toString(8);
const outIn = (name) => path.join(mkdtempSync(path.join(tmp, 'out-')), name);

/** A backup of `folder`: its summary, manifest and log lines, the pauses it made and its file. */
async function backup({ data, instance }, options = {}) {
  const { clock = fakeClock(), outFile = outIn('backup.tar.gz'), ...rest } = options;
  const lines = [];
  const log = (line) => lines.push(line);
  const request = { dataDir: data, instanceDir: instance, outFile, clock, log, ...rest };
  const result = await backupInstance(request).then(
    (summary) => ({ summary }),
    (error) => ({ error }),
  );
  const manifest = result.summary ? await readArchive(outFile) : null;
  return { ...result, manifest, lines, pauses: clock.pauses, outFile };
}

const sqlite = (file, sql) =>
  `import { DatabaseSync } from 'node:sqlite';
   const db = new DatabaseSync(${JSON.stringify(file)});
   if (round === 1) db.exec(${JSON.stringify(sql)});`;

async function startOperation({ data }, leaseUntil) {
  const table = await openOperationTable(path.join(data, STATE));
  const request = { kind: 'sync', org: 'default', site: SITE, input: {}, principal: 'test' };
  const { row } = table.accept({ ...request, idempotencyKey: null, requestHash: 'x', leaseUntil, now: new Date() });
  const generation = table.claim(
    row.operation.id,
    { state: 'queued', generation: row.claimGeneration },
    { host: 'other', pid: 1, start: null },
    leaseUntil,
  );
  return { table, id: row.operation.id, generation };
}

describe('what the archive of an instance holds', () => {
  test('the data, the settings, the included files and a manifest; restored, the settings are private', T, async () => {
    const folder = await instanceFolder(tmp);
    const proxy = path.join(tmp, 'proxy', 'Caddyfile');
    mkdirSync(path.dirname(proxy), { recursive: true });
    writeFileSync(proxy, 'example.com {}\n', { mode: 0o644 });
    const image = { ref: 'registry.example.com/foliwake:1', digest: `sha256:${'a'.repeat(64)}` };
    const { summary, error, manifest, outFile } = await backup(folder, { include: [proxy], image });
    assert.ifError(error);
    assert.equal(modeOf(outFile), '600');
    assert.deepEqual(readdirSync(path.dirname(outFile)), ['backup.tar.gz'], 'nothing else is left beside it');
    assert.equal(existsSync(path.join(folder.data, '.backup-snapshots')), false);
    assert.equal(summary.sites, 1);
    assert.equal(summary.discarded, 0);

    assert.equal(manifest.version, 2);
    assert.deepEqual(manifest.image, image);
    assert.deepEqual(manifest.server.engine, manifest.engine);
    assert.deepEqual(manifest.include, [{ path: proxy, name: proxy.slice(1) }]);
    const [site] = manifest.sites;
    assert.equal(site.id, SITE);
    assert.deepEqual(site.storage, { endpoint: `file://${folder.data}/storage`, bucket: SITE, region: 'us-east-1' });
    assert.equal(site.isStorageInArchive, true);
    assert.deepEqual(site.live, { release: releaseId(2), generation: 2 }, 'the newest commit, not the failed one');
    assert.deepEqual(site.preview, { release: releaseId(4), generation: 4 });
    assert.equal(site.newestPublication.id, 'op_preview_4');

    const list = ['-xzOf', outFile, '.backup-snapshots/foliwake-files.jsonl'];
    const listed = execFileSync('tar', list, { encoding: 'utf8' }).trim().split('\n');
    assert.equal(manifest.totals.files, listed.length);

    const target = mkdtempSync(path.join(tmp, 'restored-'));
    const settings = path.join(target, 'settings');
    const restored = await restoreDataDir(path.join(target, 'data'), outFile, { settingsDir: settings });
    assert.equal(restored.databases, summary.databases);
    for (const name of ['.env', 'compose.yaml']) {
      assert.equal(
        readFileSync(path.join(settings, name), 'utf8'),
        readFileSync(path.join(folder.instance, name), 'utf8'),
      );
      assert.equal(modeOf(path.join(settings, name)), '600');
    }
    assert.equal(readFileSync(path.join(settings, 'include', proxy), 'utf8'), 'example.com {}\n');
    assert.equal(existsSync(path.join(target, 'data', '.backup-snapshots')), false, 'no settings stay in the data');
    const state = new DatabaseSync(path.join(target, 'data', STATE), { readOnly: true });
    assert.equal(state.prepare('SELECT count(*) AS n FROM operations').get().n, 4);
    state.close();
  });

  test('two names of one file, as Git makes them, and a name with special characters come back', T, async () => {
    const folder = await instanceFolder(tmp);
    const [one, two, odd] = ['object', 'second name', 'a\nb "c" \\d'].map((name) => path.join(folder.data, name));
    writeFileSync(one, 'shared');
    linkSync(one, two);
    writeFileSync(odd, 'odd');
    const { error, outFile } = await backup(folder);
    assert.ifError(error);
    const target = path.join(mkdtempSync(path.join(tmp, 'names-')), 'data');
    await restoreDataDir(target, outFile);
    for (const [file, text] of [
      [one, 'shared'],
      [two, 'shared'],
      [odd, 'odd'],
    ]) {
      assert.equal(readFileSync(path.join(target, path.basename(file)), 'utf8'), text);
    }
  });

  test('no secret is in the manifest, the messages or the summary', T, async () => {
    const folder = await instanceFolder(tmp);
    const own = readFileSync(path.join(folder.data, 'foliwake.env'), 'utf8').match(/SECRET=(\S+)/)[1];
    const signIn = readFileSync(path.join(folder.data, '.foliwake.config.json.auth/secret'), 'utf8').trim();
    const disturbed = sqlite(path.join(folder.data, STATE), 'CREATE TABLE disturbed (x)');
    const { summary, manifest, lines } = await whileCopying(tmp, disturbed, () => backup(folder));
    assert.equal(lines.length, 1);
    const told = JSON.stringify([summary, manifest, lines]);
    for (const secret of [SECRET, own, signIn]) assert.ok(secret.length > 8 && !told.includes(secret));
  });

  test('settings that are missing, an included folder and a file that is there already are refused', T, async () => {
    const folder = await instanceFolder(tmp);
    const outFile = outIn('there.tar.gz');
    writeFileSync(outFile, 'kept');
    const there = { dataDir: folder.data, instanceDir: folder.instance, outFile };
    await assert.rejects(backupInstance(there), /exists already/);
    assert.equal(readFileSync(outFile, 'utf8'), 'kept');
    assert.match((await backup(folder, { include: [tmp] })).error.message, /is not a file/);
    rmSync(path.join(folder.instance, 'compose.yaml'));
    assert.match((await backup(folder)).error.message, /compose\.yaml does not exist/);
  });
});

describe('a copy is kept only when nothing ran and nothing changed', () => {
  /** What another process does in the middle of the first copy. */
  const DISTURBANCES = {
    'a commit in a database that is in WAL mode': ({ data }) => sqlite(path.join(data, STATE), 'CREATE TABLE late (x)'),
    'a change of the accounts': ({ data }) => sqlite(path.join(data, ACCOUNTS), 'CREATE TABLE late (x)'),
    'a change of the server configuration': ({ data }) =>
      `import { appendFileSync } from 'node:fs';
       if (round === 1) appendFileSync(${JSON.stringify(path.join(data, 'foliwake.config.json'))}, '\\n');`,
    'a new file': ({ data }) =>
      `import { writeFileSync } from 'node:fs';
       if (round === 1) writeFileSync(${JSON.stringify(path.join(data, 'late.txt'))}, 'late');`,
    'a change of the settings of the instance': ({ instance }) =>
      `import { appendFileSync } from 'node:fs';
       if (round === 1) appendFileSync(${JSON.stringify(path.join(instance, '.env'))}, 'LATE=1\\n');`,
  };

  for (const [what, scriptFor] of Object.entries(DISTURBANCES)) {
    test(`made again after ${what}`, T, async () => {
      const folder = await instanceFolder(tmp);
      // A connection of the server that stays open: the commit stays in the WAL, the database file is not touched.
      const server = await openInServer(path.join(folder.data, STATE));
      try {
        const { error, manifest, pauses, outFile } = await whileCopying(tmp, scriptFor(folder), () => backup(folder));
        assert.ifError(error);
        assert.equal(manifest.discarded.length, 1);
        assert.equal(pauses.length, 1);
        await assertHoldsLateChange(folder, outFile);
      } finally {
        server.close();
      }
    });
  }

  /** The archive that is kept was made after the change, so a restore of it equals the folder now. */
  async function assertHoldsLateChange({ data, instance }, outFile) {
    const target = mkdtempSync(path.join(tmp, 'late-'));
    const settingsDir = path.join(target, 'settings');
    await restoreDataDir(path.join(target, 'data'), outFile, { settingsDir });
    const contents = (root, settings) => {
      const tables = [STATE, ACCOUNTS].map((rel) => {
        const db = new DatabaseSync(path.join(root, rel), { readOnly: true });
        const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
        db.close();
        return names.map(({ name }) => name);
      });
      const config = readFileSync(path.join(root, 'foliwake.config.json'), 'utf8');
      return [
        tables,
        config,
        existsSync(path.join(root, 'late.txt')),
        readFileSync(path.join(settings, '.env'), 'utf8'),
      ];
    };
    assert.deepEqual(contents(path.join(target, 'data'), settingsDir), contents(data, instance));
  }

  test('the heartbeat of an idle server is no change; a change beside it is one', T, async () => {
    const folder = await instanceFolder(tmp);
    const accounts = path.join(folder.data, ACCOUNTS);
    const module = new URL('../../dist/sites/store/sqlite.js', import.meta.url).href;
    const beat = `const { SqliteSiteStore } = await import(${JSON.stringify(module)});
      const store = new SqliteSiteStore(${JSON.stringify(accounts)});
      await store.listen(4000 + round, 1);
      store.close();`;
    const server = await openInServer(accounts);
    try {
      const quiet = await whileCopying(tmp, beat, () => backup(folder));
      assert.ifError(quiet.error);
      assert.equal(quiet.summary.discarded, 0);
      const both = `${beat}\n${sqlite(accounts, "INSERT INTO site_store (key, value) VALUES ('late', 1)")}`;
      const changed = await whileCopying(tmp, both, () => backup(folder));
      assert.equal(changed.summary.discarded, 1);
    } finally {
      server.close();
    }
  });

  test('five disturbed copies: it fails within the hour, says why, and leaves no file', T, async () => {
    const folder = await instanceFolder(tmp);
    const always = `import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(path.join(folder.data, 'foliwake.config.json'))}, '\\n');`;
    const { error, pauses, outFile } = await whileCopying(tmp, always, () => backup(folder));
    assert.match(error.message, /during each of 5 attempts \(foliwake\.config\.json changed\)/);
    assert.equal(pauses.length, 4);
    assert.ok(pauses.reduce((sum, ms) => sum + ms, 0) < 60 * 60_000);
    assert.deepEqual(readdirSync(path.dirname(outFile)), []);
  });

  test('no attempt starts after an hour', T, async () => {
    const folder = await instanceFolder(tmp);
    const always = `import { appendFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(path.join(folder.data, 'foliwake.config.json'))}, '\\n');`;
    const clock = fakeClock({ perPause: 40 * 60_000 });
    const { error } = await whileCopying(tmp, always, () => backup(folder, { clock }));
    assert.match(error.message, /during each of 2 attempts/);
  });

  test('nothing is copied while an operation runs; when it has ended, the backup is made', T, async () => {
    const folder = await instanceFolder(tmp);
    const clock = fakeClock();
    const { table, id, generation } = await startOperation(folder, clock.now().getTime() + 10 * 60 * 60_000);
    const { pause } = clock;
    clock.pause = async (ms) => {
      await pause(ms);
      table.finish(id, generation, { state: 'succeeded' }, clock.now());
    };
    const packed = path.join(tmp, 'packed');
    const note = `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(packed)}, 'x');`;
    const { error, manifest } = await whileCopying(tmp, note, () => backup(folder, { clock }));
    table.close();
    assert.ifError(error);
    assert.match(manifest.discarded[0].reason, new RegExp(`^running: sync of ${SITE} \\(${id}\\)$`));
    assert.equal(readFileSync(packed, 'utf8'), 'x', 'only the second attempt copied');
    assert.equal(manifest.sites[0].newestOperation.id, id);
  });

  test('an operation whose process is gone does not hold the backup up; the manifest names it', T, async () => {
    const folder = await instanceFolder(tmp);
    const { table, id } = await startOperation(folder, Date.now() - 1000);
    table.close();
    const { summary, manifest } = await backup(folder);
    assert.equal(summary.discarded, 0);
    assert.deepEqual(
      manifest.sites[0].unfinished.map((operation) => operation.id),
      [id],
    );
  });

  test('a command that holds the state of a site counts as running', T, async () => {
    const folder = await instanceFolder(tmp);
    const db = new DatabaseSync(path.join(folder.data, STATE));
    const { createStateLock } = await import('../../dist/shared/state-lock.js');
    const { error } = await createStateLock(db).run('publish', () => backup(folder));
    db.close();
    assert.match(error.message, /running: publish \(pid \d+ on /);
  });
});

describe('a backup and an update of the image exclude each other', () => {
  test('the backup that an update makes first is refused while this one runs, and the other way round', T, async () => {
    const folder = await instanceFolder(tmp);
    const clock = fakeClock();
    const { pause } = clock;
    let refused;
    clock.pause = async (ms) => {
      await pause(ms);
      refused ??= await backupDataDir(folder.data, outIn('update.tar.gz')).catch((error) => error);
    };
    const late = sqlite(path.join(folder.data, STATE), 'CREATE TABLE late (x)');
    const { error } = await whileCopying(tmp, late, () => backup(folder, { clock }));
    assert.ifError(error);
    assert.match(refused.message, /Another backup or restore of this data runs/, 'also between two attempts');
    const other = await withBackupLock(folder.data, () => backup(folder));
    assert.match(other.error.message, /Another backup or restore of this data runs/);
  });

  test('a server that starts meanwhile ends the backup at once', T, async () => {
    const folder = await instanceFolder(tmp);
    const module = new URL('../../dist/server/one-port/server-start.js', import.meta.url).href;
    const start = `const { recordServerStart } = await import(${JSON.stringify(module)});
      recordServerStart(${JSON.stringify(folder.data)}, new Date(0));`;
    const { error, pauses, outFile } = await whileCopying(tmp, start, () => backup(folder));
    assert.match(error.message, /the server was started while it ran/);
    assert.deepEqual(pauses, []);
    assert.equal(existsSync(outFile), false);
    recordServerStart(folder.data);
    assert.ifError((await backup(folder)).error);
  });
});

test('an archive has no place in the data it is made of', T, async () => {
  const folder = await instanceFolder(tmp);
  const { error } = await backup(folder, { outFile: path.join(folder.data, 'backup.tar.gz') });
  assert.match(error.message, /lies in the data folder/);
});

describe('nothing of the data is left out in silence', () => {
  test('files of a site that only look like caches or side files, empty folders and links come back', T, async () => {
    const folder = await instanceFolder(tmp);
    const checkout = path.join(folder.data, 'sites', SITE, 'frontend');
    for (const rel of [
      'cache/media/logo.svg',
      'docs/release-journal',
      '.first-start.lock',
      'sources/x/acquisition/a',
    ]) {
      mkdirSync(path.dirname(path.join(checkout, rel)), { recursive: true });
      writeFileSync(path.join(checkout, rel), rel);
    }
    mkdirSync(path.join(checkout, '.git/refs/heads'), { recursive: true });
    symlinkSync('cache/media/logo.svg', path.join(checkout, 'logo.svg'));
    const cached = path.join(folder.data, 'state', SITE, 'cache/media/variant.webp');
    mkdirSync(path.dirname(cached), { recursive: true });
    writeFileSync(cached, 'made again');
    const { error, outFile } = await backup(folder);
    assert.ifError(error);
    const target = path.join(mkdtempSync(path.join(tmp, 'kept-')), 'data');
    await restoreDataDir(target, outFile);
    const contents = (root) => readdirSync(path.join(root, 'sites'), { recursive: true }).sort();
    assert.deepEqual(contents(target), contents(folder.data));
    assert.equal(readlinkSync(path.join(target, 'sites', SITE, 'frontend/logo.svg')), 'cache/media/logo.svg');
    assert.equal(existsSync(path.join(target, 'state', SITE, 'cache/media')), false, 'a cache of the engine');
  });

  test('a link that leads out of the data, and a pipe, refuse both kinds of backup by name', T, async () => {
    const folder = await instanceFolder(tmp);
    const made = [
      ['outside', (place) => symlinkSync('/etc/hosts', place), /The link "outside" .* absolute target/],
      ['pipe', (place) => execFileSync('mkfifo', [place]), /"pipe" .* is a socket, a pipe or a device/],
    ];
    for (const [name, make, message] of made) {
      make(path.join(folder.data, name));
      assert.match((await backup(folder)).error.message, message);
      await assert.rejects(backupDataDir(folder.data, outIn('plain.tar.gz')), message);
      rmSync(path.join(folder.data, name));
    }
  });
});

describe('an included SQLite database', () => {
  const rowsOf = (file) => {
    const db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare('SELECT v FROM t').all();
    db.close();
    return rows.map(({ v }) => v);
  };

  test('is copied with the commits that are in its WAL alone; one whose WAL is not there is refused', T, async () => {
    const folder = await instanceFolder(tmp);
    const cms = path.join(mkdtempSync(path.join(tmp, 'cms-')), 'cms.data');
    const live = new DatabaseSync(cms);
    live.exec(
      "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (v); INSERT INTO t VALUES ('late')",
    );
    const { error, outFile } = await backup(folder, { include: [cms] });
    assert.ifError(error);
    const alone = path.join(path.dirname(cms), 'alone.data');
    copyFileSync(cms, alone);
    assert.match((await backup(folder, { include: [alone] })).error.message, /Include a finished dump/);
    const broken = path.join(path.dirname(cms), 'broken.data');
    writeFileSync(broken, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(5000, 1)]));
    assert.match((await backup(folder, { include: [broken] })).error.message, /Include a finished dump/);
    live.close();
    const settingsDir = path.join(mkdtempSync(path.join(tmp, 'cms-back-')), 'settings');
    await restoreDataDir(path.join(settingsDir, '../data'), outFile, { settingsDir });
    assert.deepEqual(rowsOf(path.join(settingsDir, 'include', cms)), ['late']);
  });
});

describe('what a backup reads and what it leaves', () => {
  test('a missing database of accounts is an error, and is not made', T, async () => {
    const folder = await instanceFolder(tmp);
    for (const end of ['', '-wal', '-shm']) rmSync(path.join(folder.data, ACCOUNTS + end), { force: true });
    assert.match((await backup(folder)).error.message, /database of accounts and sites is missing/);
    assert.equal(existsSync(path.join(folder.data, ACCOUNTS)), false);
  });

  test('the state that a storage reset archived is not running work, though it holds a lock', T, async () => {
    const folder = await instanceFolder(tmp);
    const { table } = await startOperation(folder, Date.now() + 60 * 60_000);
    table.close();
    const db = new DatabaseSync(path.join(folder.data, STATE));
    const { archiveState } = await import('../../dist/operations/storage-reset.js');
    const { createStateLock } = await import('../../dist/shared/state-lock.js');
    const stateDir = path.dirname(path.join(folder.data, STATE));
    await createStateLock(db).run('site reset-storage', () => archiveState(stateDir, 'before', db));
    db.exec("UPDATE core_operations SET state = 'succeeded'");
    db.close();
    const { error, manifest } = await backup(folder);
    assert.ifError(error);
    assert.ok(manifest.databases.includes(`state/${SITE}/archive/before/publisher.sqlite`));
  });

  const asRoot = process.getuid?.() === 0 && 'root may delete everything';
  test(
    'copies that a killed backup of another user left do not stop the next one',
    { ...T, skip: asRoot },
    async () => {
      const folder = await instanceFolder(tmp);
      const left = path.join(folder.data, '.backup-snapshots', 'state');
      mkdirSync(left, { recursive: true });
      writeFileSync(path.join(left, 'copy.sqlite'), 'secret');
      chmodSync(left, 0o000); // as the folder of another user: nothing in it can be read or deleted
      const moved = () => readdirSync(folder.data).filter((name) => name.startsWith('.backup-snapshots.left-'));
      try {
        const out = outIn('update.tar.gz');
        await backupDataDir(folder.data, out);
        assert.equal(moved().length, 1);
        assert.doesNotMatch(execFileSync('tar', ['-tzf', out], { encoding: 'utf8' }), /left-/);
        assert.ifError((await backup(folder)).error);
      } finally {
        for (const name of moved()) chmodSync(path.join(folder.data, name, 'state'), 0o700);
      }
      await backupDataDir(folder.data, outIn('later.tar.gz'));
      assert.deepEqual(moved(), [], 'removed when it can be');
    },
  );

  test('settings that change while the finished archive is read make the copy again', T, async () => {
    const folder = await instanceFolder(tmp);
    const env = path.join(folder.instance, '.env');
    const real = fs.createReadStream;
    let reads = 0;
    fs.createReadStream = (...args) => {
      if (reads++ === 0) appendFileSync(env, 'FOLIWAKE_IMAGE=another\n');
      return real(...args);
    };
    syncBuiltinESMExports();
    try {
      const { error, manifest } = await backup(folder);
      assert.ifError(error);
      assert.deepEqual(
        manifest.discarded.map(({ reason }) => reason),
        [`${env} changed`],
      );
    } finally {
      fs.createReadStream = real;
      syncBuiltinESMExports();
    }
  });

  test('the manifest names the image that the server recorded when it started', T, async () => {
    const folder = await instanceFolder(tmp);
    recordServerStart(folder.data, new Date(), { FOLIWAKE_IMAGE: 'registry.example.com/foliwake:ran' });
    const { manifest } = await backup(folder, { image: { ref: 'registry.example.com/foliwake:told', digest: null } });
    assert.equal(manifest.server.image, 'registry.example.com/foliwake:ran');
  });
});

test('the newest commit is the one with the highest generation, whenever it was recorded', T, async () => {
  const folder = await instanceFolder(tmp);
  const db = new DatabaseSync(path.join(folder.data, STATE));
  recordCommit(db, 'live', 9);
  recordCommit(db, 'live', 8);
  db.close();
  const { manifest } = await backup(folder);
  assert.deepEqual(manifest.sites[0].live, { release: releaseId(9), generation: 9 });
});
