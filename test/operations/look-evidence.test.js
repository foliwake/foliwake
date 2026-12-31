// What the server's looks at a site rest on: a clock that proves itself in every batch, notes that belong to this very
// database and to one look, and a database that is the site's own and has its write-ahead log.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { cleanSite } from '../../dist/operations/detail-removal/cleaning.js';
import { noteResult, noteSeen, openForNotes } from '../../dist/operations/detail-removal/looks.js';
import { inspectSite } from '../../dist/operations/detail-removal/site-report.js';
import { backupDataDir, restoreDataDir } from '../../dist/server/data-backup.js';
import { breakStateLock, createStateLock } from '../../dist/shared/state-lock.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { DUE, assertWholeBatches, filledSite, records, removedIds, withDatabase } from './detail-apply-site.js';
import { NOW, addCore, addIntent, intentOf } from './detail-removal-site.js';
import { approve, look, noted, observeForAWeek } from './look-after-site.js';

const T = { timeout: 60_000 };
const MINUTE_AGO = new Date(NOW.getTime() - 60_000);
let root;
before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-look-evidence-'));
});
after(() => rmSync(root, { recursive: true, force: true }));

/** A site that is ready for a removal by itself. */
async function readySite(fill) {
  const { dir, site } = await filledSite(root, fill);
  approve(site, 90);
  observeForAWeek(site);
  return { dir, site };
}

describe('the clock while lists go', T, () => {
  /** A run by itself with one operation in each batch; `change` happens after the second batch. */
  async function runUntil(site, change, clock) {
    const { report: shown, automatic } = await inspectSite(site, () => NOW);
    const { candidates, keepDays: automaticKeepDays } = automatic;
    let commits = 0;
    const onCommit = (_name, when) => {
      if (when === 'after' && commits++ === 2) change();
    };
    const run = { site, shown, candidates, automaticKeepDays, clock, by: 'server', onCommit };
    return cleanSite({ ...run, limits: { rows: 1, bytes: 1e9 }, pauseMs: 0, patienceMs: 0 });
  }

  const assertEnded = (site, { ended, removed }) => {
    assert.deepEqual([ended, removed.batches, removedIds(site).length], ['clock-changed', 2, 2]);
    assertWholeBatches(site);
  };

  test('it is set back between two batches: the next one does not begin', async () => {
    const { site } = await readySite();
    let time = NOW;
    const setBack = () => {
      time = MINUTE_AGO;
    };
    assertEnded(site, await runUntil(site, setBack, () => time));
  });

  test('another server began the period again: the next batch does not begin', async () => {
    const { site } = await readySite();
    const beginAgain = () => withDatabase(site, (db) => db.exec('UPDATE operation_looks SET unbroken_since = seen_at'));
    assertEnded(site, await runUntil(site, beginAgain, () => NOW));
  });

  test('a look tells what went before the clock was set back; the next one begins the period again', async () => {
    const { site } = await readySite((db) => {
      for (let i = 0; i < 45; i++) addCore(db, { id: `co_${i}`, days: 200 });
    });
    const times = [NOW, NOW, NOW, NOW]; // the read, the note, the beginning, the first batch
    const { result, removed } = await look(site, { now: () => times.shift() ?? MINUTE_AGO });
    assert.deepEqual([result, removed.syncs, removedIds(site).length], ['changed', 20, 20]);
    await look(site, { now: () => MINUTE_AGO });
    assert.deepEqual([noted(site).unbroken_since, removedIds(site).length], [MINUTE_AGO.toISOString(), 20]);
  });
});

describe('a copy of the state', T, () => {
  test('a restore keeps the approval and takes the notes out, however young the backup is', async () => {
    const { dir } = await readySite();
    const archive = path.join(root, 'young.tar.gz');
    await backupDataDir(dir, archive);
    const target = mkdtempSync(path.join(root, 'restored-'));
    await restoreDataDir(target, archive);
    const { sites } = await loadProjectConfig({ file: path.join(target, 'foliwake.config.json'), env: {} });
    const site = sites.get('docs');
    assert.deepEqual([noted(site), records(site).approvals], [undefined, [['docs', '90']]]);
    assert.equal((await look(site)).result, 'good');
    assert.deepEqual([removedIds(site), noted(site).unbroken_since], [[], NOW.toISOString()]);
  });

  test('a folder that was copied by hand begins the period again; the first one goes on', async () => {
    const { site } = await readySite();
    const stateDir = path.join(mkdtempSync(path.join(root, 'copied-')), 'state');
    cpSync(site.stateDir, stateDir, { recursive: true });
    const sinceIn = (dbPath) => {
      const db = openForNotes(dbPath);
      try {
        return noteSeen(db, site.id, NOW.toISOString(), () => NOW).unbrokenSince;
      } finally {
        db.close();
      }
    };
    assert.equal(sinceIn(path.join(stateDir, path.basename(site.dbPath))), NOW.toISOString());
    assert.notEqual(sinceIn(site.dbPath), NOW.toISOString());
  });
});

describe('the last note of a look', T, () => {
  test('it fails after a removal: what went is told all the same', async () => {
    const { site } = await readySite();
    withDatabase(site, (db) => {
      db.exec(`CREATE TRIGGER no_note BEFORE UPDATE OF good_at ON operation_looks
        BEGIN SELECT RAISE(ABORT, 'no room for a note'); END`);
    });
    const { result, reason, removed } = await look(site);
    assert.deepEqual([result, reason, removed.syncs], ['failed', 'no room for a note', 2]);
    assert.deepEqual(removedIds(site), DUE);
  });

  test('two servers: the result of an earlier look does not take the place of the later one', async () => {
    const { site } = await readySite();
    const db = openForNotes(site.dbPath);
    const see = () => noteSeen(db, site.id, NOW.toISOString(), () => NOW).look;
    const [first, second] = [see(), see()];
    const counted = { at: NOW.toISOString(), keepDays: 90 };
    noteResult(db, site.id, second, {
      problem: { reason: 'later', blocker: null },
      due: { operations: 1, bytes: 1, ...counted },
    });
    noteResult(db, site.id, first, { problem: null, due: { operations: 0, bytes: 0, ...counted } });
    db.close();
    assert.deepEqual([noted(site).reason, noted(site).due_operations], ['later', 1]);
  });
});

describe('a database without its write-ahead log, as a restore leaves it', T, () => {
  const modeOf = (site) => withDatabase(site, (db) => db.prepare('PRAGMA journal_mode').get().journal_mode);
  const turnLogOff = (site) => withDatabase(site, (db) => db.exec('PRAGMA journal_mode = DELETE'));

  test('the log is turned on before the read; while somebody uses the database, the look is put off', async () => {
    const { site } = await readySite();
    turnLogOff(site);
    const reader = new DatabaseSync(site.dbPath, { readOnly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM operations').get();
    const { result, removed } = await look(site);
    assert.deepEqual([result, removed, removedIds(site), modeOf(site)], ['busy', null, [], 'delete']);
    reader.close();
    assert.equal((await look(site)).result, 'good');
    assert.deepEqual([modeOf(site), removedIds(site)], ['wal', DUE]);
  });

  test('a database with operations of another site stays as it is, to the byte', async () => {
    const fills = {
      'a sync': (db) => addCore(db, { id: 'co_other', site: 'other', days: 300 }),
      'a preview': (db) => addIntent(db, { id: 'op_other', intent: intentOf({ site: 'other' }) }),
      'a preview after many': (db) => {
        for (let i = 0; i < 25; i++) addIntent(db, { id: `op_${i}`, intent: intentOf({ site: 'docs' }) });
        addIntent(db, { id: 'op_other', intent: intentOf({ site: 'other' }) });
      },
    };
    for (const [name, fill] of Object.entries(fills)) {
      const { site } = await filledSite(root, fill);
      turnLogOff(site);
      const bytes = readFileSync(site.dbPath);
      const { result, blocker } = await look(site);
      assert.deepEqual([result, blocker.reason], ['blocked', 'other-site'], name);
      assert.deepEqual(readFileSync(site.dbPath), bytes, name);
    }
  });
});

test('a sync of another site in a folder without a record: no table is made in the database', T, async () => {
  const { site } = await filledSite(root, (db) => addCore(db, { id: 'co_1', site: 'other' }));
  rmSync(path.join(site.stateDir, 'site-binding.json'));
  const { result, blocker } = await look(site);
  assert.deepEqual([result, blocker.reason, noted(site)], ['blocked', 'other-site', undefined]);
});

test('a lock of another computer: only a person can free the site, and then the look goes on', T, async () => {
  const { site } = await readySite();
  withDatabase(site, (db) => {
    createStateLock(db).dispose();
    const sql = 'INSERT INTO state_lock (id, owner, pid, host, command, acquired_at) VALUES (1, ?, 1, ?, ?, ?)';
    db.prepare(sql).run('gone', 'the-old-container', 'operation gc', NOW.toISOString());
  });
  const { result, isLockForeign, reason } = await look(site);
  assert.deepEqual([result, isLockForeign], ['busy', true]);
  assert.match(reason, /on the-old-container$/);
  withDatabase(site, breakStateLock);
  assert.equal((await look(site)).result, 'good');
  assert.deepEqual(removedIds(site), DUE);
});
