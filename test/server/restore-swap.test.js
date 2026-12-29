// A restore that is stopped, at any moment, leaves the old or the new data whole (src/server/backup/swap.ts). A process
// of its own restores, and is killed before one of its changes in the file system: the first, the second, and so on
// until one restore comes to its end. After each kill the folder is what a server finds at its next start.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { authSecret } from '../../dist/auth/secret-file.js';
import { withStartLock } from '../../dist/server/backup/data-locks.js';
import { finishSwap, isRestoreUnfinished } from '../../dist/server/backup/swap.js';
import { backupDataDir, restoreDataDir } from '../../dist/server/data-backup.js';
import { ensureDataEnv } from '../../dist/server/one-port/data-env.js';
import { prepareDataDir } from '../../dist/server/one-port/first-start.js';
import { serverSettings } from '../../dist/server/one-port/settings.js';
import { SqliteSiteStore } from '../../dist/sites/store/sqlite.js';

const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));
const T = { timeout: 170_000 };
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-restore-swap-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const AUTH = '.foliwake.config.json.auth';

/** A folder whose every file says which data it is; `only` is in this data alone. */
function dataFolder(data, which, only) {
  mkdirSync(path.join(data, 'state/s'), { recursive: true });
  mkdirSync(path.join(data, AUTH), { mode: 0o700 });
  writeFileSync(path.join(data, AUTH, 'secret'), `obviously-fake-sign-in-secret-0123456789-${which}`, { mode: 0o600 });
  new SqliteSiteStore(path.join(data, AUTH, 'accounts.sqlite')).close();
  writeFileSync(
    path.join(data, 'foliwake.env'),
    `FOLIWAKE_PREVIEW_SECRET=obviously-fake-preview-secret-0123456789-${which}\n`,
    { mode: 0o600 },
  );
  writeFileSync(path.join(data, only), which);
  writeFileSync(path.join(data, 'state/s/page.md'), which);
  const db = new DatabaseSync(path.join(data, 'state/s/publisher.sqlite'));
  db.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('${which}')`);
  db.close();
}

/** What the data folder holds, but for the files of the tools. */
function contentOf(data) {
  const db = new DatabaseSync(path.join(data, 'state/s/publisher.sqlite'), { readOnly: true });
  const row = db.prepare('SELECT v FROM t').get().v;
  db.close();
  const names = readdirSync(data, { recursive: true })
    .filter((name) => !/^\.(restore|backup|first-start)|-(wal|shm)$/.test(name))
    .sort();
  const texts = names
    .filter((name) => /env|only|page|secret/.test(name))
    .map((name) => readFileSync(path.join(data, name), 'utf8'));
  return { row, names, texts };
}

const MODULE = new URL('../../dist/server/data-backup.js', import.meta.url).href;

/** The code of a process that restores; `before` runs in it first, with `fs` to change. */
const restoring = (data, archive, options, before) => [
  '--no-warnings',
  '--input-type=module',
  '-e',
  `import fs from 'node:fs';
   import { syncBuiltinESMExports } from 'node:module';
   ${before}
   syncBuiltinESMExports();
   const { restoreDataDir } = await import(${JSON.stringify(MODULE)});
   await restoreDataDir(...${JSON.stringify([data, archive, options])});`,
];

const CHANGES = ['renameSync', 'rmSync', 'mkdirSync', 'chmodSync', 'linkSync', 'fsyncSync', 'writeSync'];

/** Runs a restore that is killed right before its `nth` change; whether it was. */
function restoreKilledAt(nth, data, archive, options = { replace: true }) {
  const kill = `let left = ${nth};
    for (const name of ${JSON.stringify(CHANGES)}) {
      const real = fs[name];
      fs[name] = (...args) => (left-- === 0 ? process.kill(process.pid, 'SIGKILL') : real(...args));
    }`;
  const args = restoring(data, archive, options, kill);
  const ran = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
  if (ran.signal === 'SIGKILL') return true;
  assert.equal(ran.status, 0, ran.stderr);
  return false;
}

/** The first steps of a server from before `.restore` was known: it makes what is missing, and opens the accounts. */
function startOfOlderEngine(data) {
  ensureDataEnv(data);
  mkdirSync(path.join(data, AUTH), { recursive: true, mode: 0o700 });
  authSecret(path.join(data, AUTH), {});
  const store = new SqliteSiteStore(path.join(data, AUTH, 'accounts.sqlite'));
  return store.listen(4000, 1).then(() => store.close());
}

/** Waits until `file` is there. */
async function until(file) {
  for (let i = 0; i < 600 && !existsSync(file); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(existsSync(file), file);
}

async function archiveOfNewData() {
  const source = mkdtempSync(path.join(tmp, 'new-'));
  dataFolder(source, 'new', 'only-new');
  const archive = path.join(tmp, `${path.basename(source)}.tar.gz`);
  await backupDataDir(source, archive);
  return { archive, expected: contentOf(source) };
}

describe('a restore that is stopped', () => {
  test('killed before any of its changes: the old or the new data is whole, and it can be run again', T, async () => {
    const { archive, expected } = await archiveOfNewData();
    const original = mkdtempSync(path.join(tmp, 'old-'));
    dataFolder(original, 'old', 'only-old');
    const old = contentOf(original);
    const seen = new Set();
    let nth = 0;
    for (; ; nth++) {
      const data = path.join(tmp, `data-${nth}`);
      cpSync(original, data, { recursive: true, preserveTimestamps: true });
      const isKilled = restoreKilledAt(nth, data, archive);
      finishSwap(data); // as a server does when it starts
      const now = contentOf(data);
      const which = now.row;
      assert.deepEqual(now, which === 'old' ? old : expected, `killed before change ${nth}`);
      seen.add(which);
      await restoreDataDir(data, archive, { replace: true });
      assert.deepEqual(contentOf(data), expected);
      assert.equal(existsSync(path.join(data, '.restore')), false);
      rmSync(data, { recursive: true });
      if (!isKilled) break;
    }
    assert.ok(nth > 10, `${nth} changes`);
    assert.deepEqual([...seen].sort(), ['new', 'old']);
  });

  test('an older engine that starts in between: the swap is refused, and both copies stay', T, async () => {
    const { archive, expected } = await archiveOfNewData();
    const original = mkdtempSync(path.join(tmp, 'older-'));
    dataFolder(original, 'old', 'only-old');
    const old = contentOf(original);
    const ends = new Set();
    for (let nth = 0, isKilled = true; isKilled; nth++) {
      const data = path.join(tmp, `older-${nth}`);
      cpSync(original, data, { recursive: true, preserveTimestamps: true });
      isKilled = restoreKilledAt(nth, data, archive);
      const isDecided = existsSync(path.join(data, '.restore/swap.json'));
      await startOfOlderEngine(data);
      let error = null;
      try {
        finishSwap(data);
      } catch (thrown) {
        error = thrown;
      }
      if (error) {
        assert.match(error.message, /something else has used the folder since then .* Nothing was deleted/);
        const files = readdirSync(data, { recursive: true }).map((name) => path.basename(name));
        for (const file of ['only-old', 'only-new']) assert.ok(files.includes(file), `${file}, killed before ${nth}`);
        ends.add('refused');
      } else {
        const now = contentOf(data);
        assert.deepEqual(now, now.row === 'old' ? old : expected, `killed before change ${nth}`);
        assert.ok(!isDecided || now.row === 'new', 'a swap that was decided is never forgotten');
        ends.add(now.row);
      }
      rmSync(data, { recursive: true });
    }
    assert.deepEqual([...ends].sort(), ['new', 'old', 'refused']);
  });

  test('a server that is started while a restore unpacks does not start, and says why', T, async () => {
    const { archive, expected } = await archiveOfNewData();
    const data = mkdtempSync(path.join(tmp, 'started-'));
    dataFolder(data, 'old', 'only-old');
    await prepareDataDir(serverSettings({}, { dataDir: data }), {});
    const [unpacking, go] = ['unpacking', 'go'].map((name) => path.join(mkdtempSync(path.join(tmp, 'sign-')), name));
    const wait = `const real = fs.utimesSync;
      fs.utimesSync = (...args) => {
        fs.writeFileSync(${JSON.stringify(unpacking)}, '');
        while (!fs.existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        return real(...args);
      };`;
    const restore = spawn(process.execPath, restoring(data, archive, { replace: true }, wait), { stdio: 'inherit' });
    const ended = new Promise((resolve) => restore.on('close', resolve));
    try {
      await until(unpacking);
      const env = { ...process.env, FOLIWAKE_OWNER_EMAIL: 'owner@example.com', FOLIWAKE_LISTEN_HOST: '127.0.0.1' };
      const args = [CLI, 'server', '--data', data, '--port', '18749'];
      const start = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 30_000 });
      assert.equal(start.status, 2, `${start.stdout}${start.stderr}`);
      assert.match(start.stderr.replace(/\s+›?\s*/g, ' '), /A restore into .* runs\. The server does not start/);
    } finally {
      writeFileSync(go, '');
    }
    assert.equal(await ended, 0);
    assert.deepEqual(contentOf(data), expected);
  });

  test('a restore does not begin while a server starts', T, async () => {
    const { archive } = await archiveOfNewData();
    const data = mkdtempSync(path.join(tmp, 'starting-'));
    await withStartLock(data, () =>
      assert.rejects(restoreDataDir(data, archive), /A server starts on this data right now/),
    );
    await restoreDataDir(data, archive);
  });

  test(
    'a decision that does not reach the disk whole is none: the old data stays, and the next restore works',
    T,
    async () => {
      const { archive, expected } = await archiveOfNewData();
      const failures = {
        writeFileSync:
          (real) =>
          (file, text, ...rest) => {
            const isDecision = typeof file === 'number' && String(text).startsWith('{"old"');
            return real(file, isDecision ? text.slice(0, 20) : text, ...rest);
          },
        fsyncSync: () => () => {
          throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
        },
      };
      for (const [name, failing] of Object.entries(failures)) {
        const data = mkdtempSync(path.join(tmp, 'short-'));
        dataFolder(data, 'old', 'only-old');
        const old = contentOf(data);
        await backupDataDir(data, path.join(tmp, `${name}.tar.gz`)); // makes the lock files
        await withStartLock(data, async () => {});
        const real = fs[name];
        fs[name] = failing(real);
        syncBuiltinESMExports();
        try {
          await assert.rejects(
            restoreDataDir(data, archive, { replace: true }),
            /bytes reached the disk|no space left/,
          );
        } finally {
          fs[name] = real;
          syncBuiltinESMExports();
        }
        assert.deepEqual(contentOf(data), old);
        await restoreDataDir(data, archive, { replace: true });
        assert.deepEqual(contentOf(data), expected);
      }
    },
  );

  test('a server does not start as a new one on the half of a restore', T, async () => {
    const data = mkdtempSync(path.join(tmp, 'half-'));
    mkdirSync(path.join(data, '.restore/new'), { recursive: true });
    assert.equal(isRestoreUnfinished(data), true);
    const settings = serverSettings({}, { dataDir: data });
    await assert.rejects(prepareDataDir(settings, {}), /A restore into .* was stopped before its data was complete/);
    assert.equal(existsSync(path.join(data, 'foliwake.config.json')), false);
    rmSync(path.join(data, '.restore'), { recursive: true });
    await prepareDataDir(settings, {});
    mkdirSync(path.join(data, '.restore/new'), { recursive: true });
    await prepareDataDir(settings, {}); // the data from before that restore is whole
  });

  test('an archive in the folder that is replaced is refused, and both stay', T, async () => {
    const { archive } = await archiveOfNewData();
    const data = mkdtempSync(path.join(tmp, 'inside-'));
    dataFolder(data, 'old', 'only-old');
    const inside = path.join(data, 'backups', 'latest.tar.gz');
    mkdirSync(path.dirname(inside));
    cpSync(archive, inside);
    const before = contentOf(data);
    await assert.rejects(restoreDataDir(data, inside, { replace: true }), /lies in the data folder/);
    assert.deepEqual(contentOf(data), before);
    assert.deepEqual(readFileSync(inside), readFileSync(archive));
  });
});
