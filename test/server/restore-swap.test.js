// A restore that is stopped, at any moment, leaves the old or the new data whole (src/server/backup/swap.ts). A process
// of its own restores, and is killed before one of its changes in the file system: the first, the second, and so on
// until one restore comes to its end. After each kill the folder is what a server finds at its next start.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';

import { finishSwap, isRestoreUnfinished } from '../../dist/server/backup/swap.js';
import { backupDataDir, restoreDataDir } from '../../dist/server/data-backup.js';
import { prepareDataDir } from '../../dist/server/one-port/first-start.js';
import { serverSettings } from '../../dist/server/one-port/settings.js';

const T = { timeout: 170_000 };
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-restore-swap-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** A folder whose every file says which data it is; `only` is in this data alone. */
function dataFolder(data, which, only) {
  mkdirSync(path.join(data, 'state/s'), { recursive: true });
  writeFileSync(path.join(data, 'foliwake.env'), which);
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
    .filter((name) => !/^\.(restore|backup)/.test(name))
    .sort();
  const texts = names
    .filter((name) => /env|only|page/.test(name))
    .map((name) => readFileSync(path.join(data, name), 'utf8'));
  return { row, names, texts };
}

/** Runs a restore that is killed right before its `nth` change; whether it was. */
function restoreKilledAt(nth, data, archive) {
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    let left = ${nth};
    for (const name of ['renameSync', 'rmSync', 'mkdirSync', 'chmodSync']) {
      const real = fs[name];
      fs[name] = (...args) => (left-- === 0 ? process.kill(process.pid, 'SIGKILL') : real(...args));
    }
    syncBuiltinESMExports();
    const { restoreDataDir } = await import(${JSON.stringify(new URL('../../dist/server/data-backup.js', import.meta.url).href)});
    await restoreDataDir(${JSON.stringify(data)}, ${JSON.stringify(archive)}, { replace: true });`;
  const args = ['--no-warnings', '--input-type=module', '-e', script];
  const ran = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
  if (ran.signal === 'SIGKILL') return true;
  assert.equal(ran.status, 0, ran.stderr);
  return false;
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
      cpSync(original, data, { recursive: true });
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
