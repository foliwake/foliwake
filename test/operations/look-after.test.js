// What the server does with the old operations of a site by itself: only what a person approved, by the longer time of
// the approval and the setting, after its clock has gone on for a week, and never while somebody works on the site.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { cleanSite } from '../../dist/operations/detail-removal/cleaning.js';
import { inspectSite } from '../../dist/operations/detail-removal/site-report.js';
import { createStateLock } from '../../dist/shared/state-lock.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import {
  DUE,
  assertWholeBatches,
  filledSite,
  records,
  removedIds,
  setKeepDays,
  withDatabase,
} from './detail-apply-site.js';
import { NOW, addCore, bind, project } from './detail-removal-site.js';
import { APPROVED, approve, look, noted, observeForAWeek } from './look-after-site.js';

const T = { timeout: 60_000 };
let root;
before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-look-after-'));
});
after(() => rmSync(root, { recursive: true, force: true }));

/** A site that is ready for a removal by itself, with the setting and the approval that a test names. */
async function readySite({ setting = 90, approved = 90, fill } = {}) {
  const { file } = await filledSite(root, fill);
  setKeepDays(file, setting);
  const site = (await loadProjectConfig({ file, env: {} })).sites.get('docs');
  if (approved !== null) approve(site, approved);
  observeForAWeek(site);
  return { file, site };
}

describe('what goes by itself', T, () => {
  test('what is due, with a row of the journal that says who; the approval stays as it was', async () => {
    const { site } = await readySite();
    const { result, removed } = await look(site);
    assert.deepEqual([result, removed.previews, removed.publications, removed.syncs], ['good', 3, 1, 2]);
    assert.deepEqual(removedIds(site), DUE);
    assertWholeBatches(site);
    const { runs, approvals } = records(site);
    assert.deepEqual(approvals, [['docs', '90']]);
    assert.deepEqual([runs.length, runs[0].started_by, runs[0].ended], [1, 'server', 'done']);
    const at = withDatabase(site, (db) => db.prepare('SELECT approved_at FROM operation_retention').get().approved_at);
    assert.equal(at, APPROVED.at);
    const { good_at: goodAt, due_operations: due, failures } = noted(site);
    assert.deepEqual([goodAt, due, failures], [NOW.toISOString(), 0, 0]);
  });

  test('a second look finds nothing, and adds no row to the journal', async () => {
    const { site } = await readySite();
    await look(site);
    const { result, removed } = await look(site);
    assert.deepEqual([result, removed, records(site).runs.length], ['good', null, 1]);
  });

  test('without an approval it only counts', async () => {
    const { site } = await readySite({ approved: null });
    const { result, removed } = await look(site);
    assert.deepEqual([result, removed, removedIds(site)], ['good', null, []]);
    assert.deepEqual(records(site), { approvals: [], runs: [] });
    const { due_operations: due, due_bytes: bytes } = noted(site);
    assert.equal(due, DUE.length);
    assert.ok(bytes > 0);
  });

  test('"forever" on either side: nothing goes', async () => {
    for (const policy of [{ approved: 'forever' }, { setting: 'forever' }]) {
      const { site } = await readySite(policy);
      assert.deepEqual([(await look(site)).result, removedIds(site)], ['good', []]);
    }
  });

  test('the longer time of setting and approval counts; what the setting alone would let go stays due', async () => {
    const longer = await readySite({ setting: 150, approved: 90 });
    await look(longer.site);
    assert.deepEqual(removedIds(longer.site), ['co_older', 'op_l1', 'op_p1', 'op_p2', 'op_p3']);

    const shorter = await readySite({ setting: 30, approved: 150 });
    await look(shorter.site);
    assert.deepEqual(removedIds(shorter.site), ['co_older', 'op_l1', 'op_p1', 'op_p2', 'op_p3']);
    assert.equal(noted(shorter.site).due_operations, 1);
    assert.equal(records(shorter.site).runs[0].keep_days, '150');
  });

  test('a site without a database gets none', async () => {
    const { sites } = await project(mkdtempSync(path.join(root, 'empty-')));
    const site = sites.get('docs');
    assert.equal((await look(site)).result, 'empty');
    assert.equal(existsSync(site.stateDir), false);
  });
});

describe('the clock', T, () => {
  const at = (days) => () => new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000);

  async function freshSite() {
    const { site } = await filledSite(root);
    approve(site, 90);
    return site;
  }

  test('seven days of looks come first, also when they find nothing to do', async () => {
    const site = await freshSite();
    for (const day of [0, 1.5, 3, 4.9, 6.8]) await look(site, { now: at(day) });
    assert.deepEqual(removedIds(site), []);
    assert.equal(noted(site).unbroken_since, NOW.toISOString());
    await look(site, { now: at(7) });
    assert.deepEqual(removedIds(site).slice(0, 2), ['co_old', 'co_older']);
  });

  test('a gap of more than 48 hours, and a step back, start the period again', async () => {
    for (const break_ of [2.1, -0.01]) {
      const { site } = await readySite();
      withDatabase(site, (db) => db.prepare('UPDATE operation_looks SET seen_at = ?').run(NOW.toISOString()));
      await look(site, { now: at(break_) });
      assert.deepEqual(removedIds(site), [], String(break_));
      assert.equal(noted(site).unbroken_since, at(break_)().toISOString());
    }
  });

  test('a gap of just 48 hours does not', async () => {
    const { site } = await readySite();
    withDatabase(site, (db) => db.prepare('UPDATE operation_looks SET seen_at = ?').run(NOW.toISOString()));
    await look(site, { now: at(2) });
    assert.notDeepEqual(removedIds(site), []);
  });

  test('a clock that moves while the operations are read starts it again', async () => {
    const { site } = await readySite();
    const times = [at(1), at(0)];
    await look(site, { now: () => (times.shift() ?? at(0))() });
    assert.deepEqual([removedIds(site), noted(site).unbroken_since], [[], NOW.toISOString()]);
  });

  test('a time in the table that cannot be read is no evidence', async () => {
    for (const column of ['seen_at', 'unbroken_since']) {
      const { site } = await readySite();
      withDatabase(site, (db) => db.exec(`UPDATE operation_looks SET ${column} = 'yesterday'`));
      await look(site);
      assert.deepEqual([removedIds(site), noted(site).unbroken_since], [[], NOW.toISOString()], column);
    }
  });
});

describe('others come first', T, () => {
  test('somebody holds the site: it gives up at once and removes nothing; the next look does', async () => {
    const { site } = await readySite();
    const db = new DatabaseSync(site.dbPath);
    const started = performance.now();
    const held = await createStateLock(db).run('publish', () => look(site));
    assert.ok(performance.now() - started < 5000);
    assert.equal(held.result, 'busy');
    assert.match(held.reason, /publish works on it/);
    assert.deepEqual([removedIds(site), noted(site).failures], [[], 1]);
    db.close();
    assert.equal((await look(site)).result, 'good');
    assert.deepEqual([removedIds(site), noted(site).failures, noted(site).reason], [DUE, 0, null]);
  });

  test('somebody writes to the database: busy, and no note', async () => {
    const { site } = await readySite();
    const before_ = noted(site);
    await withDatabaseHeld(site, async () => assert.equal((await look(site)).result, 'busy'));
    assert.deepEqual(noted(site), before_);
  });

  test('unfinished work: the look names it, and notes since when', async () => {
    const { site } = await readySite();
    withDatabase(site, (db) => addCore(db, { id: 'co_now', state: 'running' }));
    const first = await look(site);
    assert.deepEqual([first.result, first.blocker.operation, removedIds(site)], ['blocked', 'co_now', []]);
    const later = new Date(NOW.getTime() + 60 * 60 * 1000);
    await look(site, { now: () => later });
    const row = noted(site);
    assert.deepEqual([row.failing_since, row.failures], [NOW.toISOString(), 2]);
    assert.equal(JSON.parse(row.blocker).operation, 'co_now');
    assert.equal(row.good_at, null);
  });

  test('the trouble never begins after the look that finds it: the clock was ahead before', async () => {
    const { site } = await readySite();
    withDatabase(site, (db) => {
      addCore(db, { id: 'co_now', state: 'running' });
      db.exec("UPDATE operation_looks SET failing_since = '2030-01-01T00:00:00.000Z'");
    });
    await look(site);
    assert.equal(noted(site).failing_since, NOW.toISOString());
  });

  test('a signal ends it after a whole batch, and leaves the notes as they were', async () => {
    const { site } = await readySite();
    const stop = new AbortController();
    stop.abort();
    const { result } = await look(site, { signal: stop.signal });
    assert.deepEqual([result, removedIds(site), noted(site).good_at], ['stopped', [], null]);
    assertWholeBatches(site);
  });
});

async function withDatabaseHeld(site, work) {
  const db = new DatabaseSync(site.dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    await work();
    db.exec('ROLLBACK');
  } finally {
    db.close();
  }
}

describe('a state that is not clear', T, () => {
  test('a damaged record is named before unfinished work', async () => {
    const { site } = await readySite();
    withDatabase(site, (db) => {
      addCore(db, { id: 'co_now', state: 'running' });
      addCore(db, { id: 'co_broken', result: '{' });
    });
    const { result, blocker } = await look(site);
    assert.deepEqual([result, blocker.reason, blocker.operation], ['blocked', 'unreadable', 'co_broken']);
  });

  test('a schema that proves nothing is noted: the database is the site’s own', async () => {
    const { site } = await readySite();
    withDatabase(site, (db) => db.exec('ALTER TABLE invalidations RENAME COLUMN state TO other'));
    const { result, blocker } = await look(site);
    assert.deepEqual([result, blocker.reason, blocker.operation], ['blocked', 'missing-evidence', null]);
    assert.equal(JSON.parse(noted(site).blocker).reason, 'missing-evidence');
  });

  test('the folder of another site: nothing is written into its database', async () => {
    const { site } = await readySite({ approved: null });
    const before_ = noted(site);
    bind(site, { site: 'other' });
    const { result, blocker } = await look(site);
    assert.deepEqual([result, blocker.reason], ['blocked', 'other-site']);
    assert.deepEqual(noted(site), before_);
  });

  test('a file that is no database: the look says it, and does not fail', async () => {
    const { site } = await readySite();
    for (const end of ['-wal', '-shm']) rmSync(`${site.dbPath}${end}`, { force: true });
    writeFileSync(site.dbPath, 'no database'.repeat(100));
    const { result, blocker } = await look(site);
    assert.deepEqual([result, blocker.reason], ['blocked', 'unreadable']);
  });
});

describe('a decision while it works', T, () => {
  /** A run by itself with one operation in each batch; `work` runs after the commit with this number. */
  async function runWith(site, number, work) {
    const { report: shown, automatic } = await inspectSite(site, () => NOW);
    let commits = 0;
    const onCommit = (_name, when) => {
      if (when === 'after' && commits++ === number) work();
    };
    const limits = { rows: 1, bytes: 1e9 };
    const { candidates, keepDays: automaticKeepDays } = automatic;
    const run = { site, shown, candidates, automaticKeepDays, clock: () => NOW };
    return cleanSite({ ...run, by: 'server', limits, pauseMs: 0, patienceMs: 0, onCommit });
  }

  test('the setting was changed after the site was read: nothing goes', async () => {
    const { file, site } = await readySite();
    setKeepDays(file, 30);
    assert.equal((await look(site)).result, 'changed');
    assert.deepEqual([removedIds(site), noted(site).failures], [[], 0]);
  });

  test('another approval between two batches ends the run, also a longer one', async () => {
    for (const keepDays of ['forever', 120]) {
      const { site } = await readySite();
      const { ended, approved, removed } = await runWith(site, 2, () => approve(site, keepDays));
      assert.deepEqual([ended, approved, removed.batches], ['approval-changed', null, 2]);
      assert.equal(removedIds(site).length, 2);
      assertWholeBatches(site);
    }
  });

  test('a shorter approval changes nothing for a run by the longer setting', async () => {
    const { site } = await readySite();
    const { ended } = await runWith(site, 2, () => approve(site, 30));
    assert.deepEqual([ended, removedIds(site)], ['done', DUE]);
  });

  test('an approval that is gone when the run begins: nothing goes, and none is written', async () => {
    const { site } = await readySite();
    const { report: shown, automatic } = await inspectSite(site, () => NOW);
    withDatabase(site, (db) => db.exec('DELETE FROM operation_retention'));
    const { candidates, keepDays: automaticKeepDays } = automatic;
    const { ended } = await cleanSite({ site, shown, candidates, automaticKeepDays, clock: () => NOW, by: 'server' });
    assert.deepEqual([ended, removedIds(site)], ['approval-changed', []]);
    assert.deepEqual(records(site), { approvals: [], runs: [] });
  });
});
