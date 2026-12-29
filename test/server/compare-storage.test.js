// `data compare` (src/server/backup/compare-storage.ts): the live and preview release that a site's state knows, against
// its bucket. And what tells a backup that a database changed (src/server/backup/change-watch.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { watchChanges } from '../../dist/server/backup/change-watch.js';
import { compareStorage, verdictOf } from '../../dist/server/backup/compare-storage.js';
import { isSqlite, listData } from '../../dist/server/backup/data-files.js';
import { ACCOUNTS, SITE, STATE, instanceFolder, putRef, releaseId } from './instance-folder.js';

const T = { timeout: 120_000 };
const CLI = fileURLToPath(new URL('../../src/cli/foliwake.js', import.meta.url));
const tmp = mkdtempSync(path.join(os.tmpdir(), 'foliwake-compare-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Watches the whole folder, as a backup does. */
function watchAll(data) {
  const listing = listData(data);
  return watchChanges(data, { listing, databases: listing.files.filter((rel) => isSqlite(path.join(data, rel))) });
}

const known = (n, generation = n) => ({ release: releaseId(n), generation });

describe('data compare', () => {
  test('the verdict on one channel', () => {
    assert.equal(verdictOf(null, null), 'same');
    assert.equal(verdictOf(known(2), known(2)), 'same');
    assert.equal(verdictOf(known(2, null), known(2)), 'same');
    assert.equal(verdictOf(known(2), known(3)), 'bucket-newer');
    assert.equal(verdictOf(null, known(3)), 'bucket-newer');
    assert.equal(verdictOf(known(3), known(2)), 'bucket-older');
    assert.equal(verdictOf(known(3), null), 'bucket-older');
    assert.equal(verdictOf(known(3), known(4, 3)), 'different');
    assert.equal(verdictOf(known(3, null), known(4)), 'different');
  });

  test('a bucket that went on after the backup is told by the command, which writes nothing', T, async () => {
    const { data } = await instanceFolder(tmp);
    const compare = (...flags) => {
      const args = [CLI, 'data', 'compare', '--data', data, ...flags];
      return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
    };
    const verdicts = () => JSON.parse(compare('--json').stdout).sites[0].channels.map(({ verdict }) => verdict);
    assert.equal(compare().status, 0);
    await putRef(data, 'live', 3);
    const watch = watchAll(data);
    try {
      assert.deepEqual(verdicts(), ['bucket-newer', 'same']);
      const ran = compare();
      assert.equal(ran.status, 1, ran.stderr);
      assert.match(ran.stdout, new RegExp(`${SITE} live: the bucket is NEWER.*${releaseId(2)}.*${releaseId(3)}`));
      assert.match(ran.stdout, /SOURCE_STATE_STALE/);
      assert.equal(watch.change(), null);
    } finally {
      watch.close();
    }
  });

  test('a bucket that cannot be read is told in fixed words', T, async () => {
    const { data } = await instanceFolder(tmp);
    rmSync(path.join(data, 'storage', SITE), { recursive: true });
    const [site] = await compareStorage(data);
    assert.deepEqual(site.channels, []);
    assert.match(site.problem, /storage of this site does not exist/);
  });
});

test(
  'an error is told without its own words, and a server without its database of accounts is no empty one',
  T,
  async () => {
    const { data } = await instanceFolder(tmp);
    writeFileSync(path.join(data, STATE), 'no database: secret-in-an-error');
    const [site] = await compareStorage(data);
    assert.match(site.problem, /^Its state or its storage could not be read( \([A-Z_]+\))?\.$/);
    rmSync(path.join(data, ACCOUNTS));
    await assert.rejects(compareStorage(data), /database of accounts and sites cannot be read/);
    assert.equal(existsSync(path.join(data, ACCOUNTS)), false);
  },
);

test('a commit in WAL mode leaves the change counter of the file, and the watch sees it', T, async () => {
  const { data } = await instanceFolder(tmp);
  const file = path.join(data, STATE);
  const server = new DatabaseSync(file);
  server.exec('PRAGMA wal_autocheckpoint = 0');
  server.prepare('SELECT count(*) FROM operations').get();
  const watch = watchAll(data);
  try {
    const counter = () => readFileSync(file).readUInt32BE(24);
    const before = counter();
    assert.equal(watch.change(), null);
    watch.databases.get(STATE).prepare('VACUUM INTO ?').run(path.join(tmp, 'copy.sqlite'));
    assert.equal(watch.change(), null, 'the copy through the same connection is no change');
    server.exec("UPDATE operations SET message = 'late'");
    assert.equal(counter(), before);
    assert.equal(watch.change(), `the database ${STATE} changed`);
  } finally {
    watch.close();
    server.close();
  }
});
