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
    // The clock has caught up by the time of the next try: the break is known all the same.
    const later = new Date(NOW.getTime() + 10 * 60_000);
    assert.equal((await look(site, { now: () => later })).result, 'good');
    assert.deepEqual([noted(site).unbroken_since, removedIds(site).length], [NOW.toISOString(), 20]);
    assert.deepEqual([noted(site).restarts, noted(site).restart_reason], [1, 'the clock was set back']);
  });

  test('one step back counts once, however often it is seen before the clock has caught up', async () => {
    const { site } = await readySite();
    let time = NOW;
    const setBack = () => {
      time = MINUTE_AGO;
    };
    assertEnded(site, await runUntil(site, setBack, () => time));
    await look(site, { now: () => MINUTE_AGO });
    assert.equal(noted(site).restarts, 1);
    await look(site, { now: () => new Date(MINUTE_AGO.getTime() - 60_000) }); // set back once more
    assert.equal(noted(site).restarts, 2);
  });

  test('a break that a batch sees never takes the place of newer notes', async () => {
    const { site } = await readySite();
    const newer = new Date(NOW.getTime() + 60_000).toISOString();
    const lookOfAnother = () =>
      withDatabase(site, (db) => {
        db.prepare("UPDATE operation_looks SET look = 'another', seen_at = ?, unbroken_since = ?").run(newer, newer);
      });
    assertEnded(site, await runUntil(site, lookOfAnother, () => NOW));
    const { look: name, seen_at: seenAt, unbroken_since: since } = noted(site);
    assert.deepEqual([name, seenAt, since], ['another', newer, newer]);
  });
});

describe('the seven days begin again and again', T, () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const later = (days) => new Date(NOW.getTime() + days * DAY_MS);
  const lookOn = (site, days) => look(site, { now: () => later(days) });

  test('the third time while lists are due, the look says why and what to do; a good week ends that', async () => {
    const { site } = await filledSite(root);
    approve(site, 90);
    const results = [];
    for (const day of [0, 3, 6]) results.push((await lookOn(site, day)).result);
    assert.deepEqual([results, noted(site).restarts], [['good', 'good', 'good'], 2]);
    const { result, reason } = await lookOn(site, 9);
    assert.equal(result, 'held');
    assert.match(
      reason,
      /did not look at the site for more than 48 hours\. .*`foliwake operation gc --site docs --apply`/,
    );
    const { problem, failures, restarts } = noted(site);
    assert.deepEqual([problem, failures, restarts], ['held', 1, 3]);
    for (let day = 10; day <= 16; day++) await lookOn(site, day);
    assert.ok(removedIds(site).length >= DUE.length);
    assert.deepEqual([noted(site).restarts, noted(site).problem], [0, null]);
  });

  test('another file every day: the reason names it', async () => {
    const { site } = await filledSite(root);
    approve(site, 90);
    let last;
    for (let day = 0; day < 4; day++) {
      last = await lookOn(site, day);
      withDatabase(site, (db) => db.exec("UPDATE operation_looks SET place = 'another'"));
    }
    assert.equal(last.result, 'held');
    assert.match(last.reason, /not the same file any more/);
  });

  test('nothing is due, or nothing is approved: nobody is told', async () => {
    for (const setUp of [() => {}, (site) => approve(site, 3000)]) {
      const { site } = await filledSite(root);
      setUp(site);
      for (const day of [0, 3, 6, 9, 12]) assert.equal((await lookOn(site, day)).result, 'good');
    }
  });
});

test('notes of another shape are thrown away, and the seven days begin', T, async () => {
  const { site } = await readySite();
  withDatabase(site, (db) => db.exec('ALTER TABLE operation_looks DROP COLUMN place'));
  assert.equal((await look(site)).result, 'good');
  assert.deepEqual([noted(site).unbroken_since, removedIds(site)], [NOW.toISOString(), []]);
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
      problem: { kind: 'busy', reason: 'later', blocker: null },
      due: { operations: 1, bytes: 1, ...counted },
      isSettled: true,
    });
    noteResult(db, site.id, first, { problem: null, due: { operations: 0, bytes: 0, ...counted }, isSettled: true });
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

test('a missing column hides whose the operations are: they are looked up, and nothing is written', T, async () => {
  const { site } = await filledSite(root, (db) => addCore(db, { id: 'co_1', site: 'other' }));
  withDatabase(site, (db) => db.exec('ALTER TABLE core_operations DROP COLUMN warnings'));
  const { result, blocker } = await look(site);
  assert.deepEqual([result, blocker.reason, noted(site)], ['blocked', 'missing-evidence', undefined]);
});

test('a lock of another computer is told also when nothing is due, or something is unfinished', T, async () => {
  const lock = (db) => {
    createStateLock(db).dispose();
    const sql = 'INSERT INTO state_lock (id, owner, pid, host, command, acquired_at) VALUES (1, ?, 1, ?, ?, ?)';
    db.prepare(sql).run('gone', 'the-old-container', 'publish', NOW.toISOString());
  };
  const unfinished = (db) => {
    lock(db);
    addCore(db, { id: 'co_now', state: 'running' });
  };
  for (const fill of [lock, unfinished]) {
    const { site } = await filledSite(root, fill);
    const { result, isLockForeign, reason } = await look(site);
    assert.deepEqual([result, isLockForeign, noted(site).problem], ['busy', true, 'locked']);
    assert.match(reason, /publish works on it since .* on the-old-container$/);
    assert.equal(
      withDatabase(site, (db) => db.prepare('SELECT count(*) AS n FROM state_lock').get().n),
      1,
    );
  }
});

test('a lock of another computer is told also when the look may write nothing', T, async () => {
  const lock = (db) => {
    createStateLock(db).dispose();
    const sql = 'INSERT INTO state_lock (id, owner, pid, host, command, acquired_at) VALUES (1, ?, 1, ?, ?, ?)';
    db.prepare(sql).run('gone', 'the-old-container', 'site reset', NOW.toISOString());
  };
  const unbind = (site) => rmSync(path.join(site.stateDir, 'site-binding.json')); // as a stopped storage reset does
  const turnLogOff = (site) => withDatabase(site, (db) => db.exec('PRAGMA journal_mode = DELETE'));
  for (const spoils of [[unbind], [turnLogOff, unbind]]) {
    const { site } = await filledSite(root, (db) => {
      lock(db);
      addIntent(db, { id: 'op_1' });
    });
    for (const spoil of spoils) spoil(site);
    const { result, blocker, isLockForeign, reason } = await look(site);
    assert.deepEqual([result, blocker.reason, isLockForeign], ['blocked', 'missing-evidence', true]);
    assert.match(reason, /no record of the site it belongs to; .*site reset works on it .* on the-old-container$/);
    assert.equal(noted(site), undefined);
  }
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
