// What the owner is told of the old operations of a site (src/operations/detail-removal/owner-view.ts): when there is
// something to decide, when something is in the way, and what recovery can finish.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { showSite } from '../../dist/operations/detail-removal/decide.js';
import { detailsView } from '../../dist/operations/detail-removal/owner-view.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { DUE, filledSite, holdSite, setKeepDays, withDatabase } from './detail-apply-site.js';
import { NOW, addCore, addIntent, bind, intentOf } from './detail-removal-site.js';
import { approve, look, observeForAWeek } from './look-after-site.js';

const T = { timeout: 60_000 };
const DAY_MS = 24 * 60 * 60 * 1000;
const after_ = (days) => new Date(NOW.getTime() + days * DAY_MS);
let root;
before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-owner-view-'));
});
after(() => rmSync(root, { recursive: true, force: true }));

async function siteWith({ setting = 90, approved = null, fill } = {}) {
  const { file } = await filledSite(root, fill);
  setKeepDays(file, setting);
  const site = (await loadProjectConfig({ file, env: {} })).sites.get('docs');
  if (approved !== null) approve(site, approved);
  return site;
}

describe('something to decide', T, () => {
  test('only after the server looked, and while nothing covers the setting', async () => {
    const site = await siteWith();
    assert.equal((await detailsView(site, NOW)).due, null);
    await look(site);
    const { due, problem, approval, startsAt } = await detailsView(site, NOW);
    assert.equal(due.operations, DUE.length);
    assert.deepEqual([due.at, due.keepDays, due.obstacle], [NOW.toISOString(), 90, null]);
    assert.deepEqual([problem, approval, startsAt], [null, null, null]);
    for (const [approved, expected] of [
      [90, false],
      [30, false],
      ['forever', false],
      [120, true],
    ]) {
      approve(site, approved);
      assert.equal((await detailsView(site, NOW)).due !== null, expected, String(approved));
    }
  });

  test('a setting that was changed since: the count keeps the one that it was made with', async () => {
    const site = await siteWith();
    await look(site);
    const { due, keepDays } = await detailsView({ ...site, operationDetails: { keepDays: 30 } }, NOW);
    assert.deepEqual([due.keepDays, keepDays.value], [90, 30]);
  });

  test('the basis: the same as that of the numbers, until somebody decides or the setting changes', async () => {
    const site = await siteWith();
    const { basis } = await showSite(site, () => NOW);
    assert.equal((await detailsView(site, NOW)).basis, basis);
    const other = { ...site, operationDetails: { keepDays: 30 } };
    assert.notEqual((await detailsView(other, NOW)).basis, basis);
    approve(site, 90);
    assert.notEqual((await detailsView(site, NOW)).basis, basis);
  });

  test('a count of an earlier version, without time and setting, is not told; the next look adds them', async () => {
    const site = await siteWith();
    await look(site);
    withDatabase(site, (db) => {
      for (const column of ['counted_at', 'counted_keep_days']) {
        db.exec(`ALTER TABLE operation_looks DROP COLUMN ${column}`);
      }
    });
    assert.equal((await detailsView(site, NOW)).due, null);
    await look(site);
    assert.equal((await detailsView(site, NOW)).due.at, NOW.toISOString());
  });

  test('nothing with the setting "forever", and nothing without a database', async () => {
    const site = await siteWith({ setting: 'forever' });
    await look(site);
    assert.equal((await detailsView(site, NOW)).due, null);
    const { due, problem } = await detailsView({ ...site, dbPath: path.join(root, 'none.sqlite') }, NOW);
    assert.deepEqual([due, problem], [null, null]);
  });

  test('an approved site: when it begins, then the last removal', async () => {
    const site = await siteWith({ approved: 90 });
    await look(site);
    assert.equal((await detailsView(site, NOW)).startsAt, after_(7).toISOString());
    observeForAWeek(site);
    await look(site);
    const { startsAt, lastCleaning } = await detailsView(site, NOW);
    assert.deepEqual([startsAt, lastCleaning.syncs, lastCleaning.ended], [null, 2, 'done']);
  });
});

describe('something in the way', T, () => {
  test('a damaged record: at once, with the operation', async () => {
    const site = await siteWith();
    withDatabase(site, (db) => addCore(db, { id: 'co_broken', result: '{' }));
    await look(site);
    const { problem, due } = await detailsView(site, NOW);
    assert.deepEqual([problem.kind, problem.operation, problem.finish], ['unclear', 'co_broken', null]);
    assert.deepEqual([problem.seenAt, due], [NOW.toISOString(), null]);
  });

  test('a lock from another computer, and a clock without a steady week: at once, with what helps', async () => {
    const locked = await siteWith();
    await look(locked);
    const release = holdSite(locked, 'elsewhere');
    await look(locked);
    const { problem, due } = await detailsView(locked, NOW);
    assert.deepEqual([problem.kind, problem.seenAt, due], ['locked', NOW.toISOString(), null]);
    assert.match(problem.reason, /on elsewhere$/);
    release();

    const held = await siteWith({ approved: 90 });
    await look(held);
    withDatabase(held, (db) => db.exec("UPDATE operation_looks SET restarts = 3, restart_reason = 'a new copy'"));
    await look(held);
    const found = (await detailsView(held, NOW)).problem;
    assert.equal(found.kind, 'held');
    assert.match(found.reason, /because a new copy\. .*foliwake operation gc --site docs --apply/);
  });

  test('the folder of another site and a file that is no database: without any look', async () => {
    const other = await siteWith();
    bind(other, { site: 'other' });
    assert.match((await detailsView(other, NOW)).problem.reason, /belongs to the site "other"/);
    const damaged = await siteWith();
    for (const end of ['-wal', '-shm']) rmSync(`${damaged.dbPath}${end}`, { force: true });
    writeFileSync(damaged.dbPath, 'no database'.repeat(100));
    assert.equal((await detailsView(damaged, NOW)).problem.kind, 'unclear');
  });

  test('while everything is kept, nothing is in the way', async () => {
    const site = await siteWith({ approved: 'forever' });
    withDatabase(site, (db) => addCore(db, { id: 'co_broken', result: '{' }));
    await look(site);
    assert.equal((await detailsView(site, NOW)).problem, null);
  });

  test('unfinished work: after seven days; what stopped can be finished, what runs cannot', async () => {
    const site = await siteWith();
    withDatabase(site, (db) => addCore(db, { id: 'co_now', state: 'running' })); // its lease has run out
    await look(site);
    const early = await detailsView(site, after_(6.9));
    assert.equal(early.problem, null);
    assert.deepEqual([early.due.operations, early.due.obstacle.operation], [DUE.length, 'co_now']);
    const { problem } = await detailsView(site, after_(7));
    assert.deepEqual([problem.kind, problem.since], ['waiting', NOW.toISOString()]);
    assert.deepEqual(problem.finish, { kind: 'operation', id: 'co_now' });
    withDatabase(site, (db) => db.exec("UPDATE core_operations SET lease_until = 9e15 WHERE id = 'co_now'"));
    assert.equal((await detailsView(site, after_(7))).problem.finish, null);
  });

  test('a commit without an answer can be finished; a publication before its commit has no such button', async () => {
    for (const [state, finish] of [
      ['commit_unknown', { kind: 'commit', id: 'op_open', of: 'live' }],
      ['prepared', null],
    ]) {
      const site = await siteWith();
      const intent = intentOf({ channel: 'live', generation: 50 });
      withDatabase(site, (db) => addIntent(db, { id: 'op_open', kind: 'content_publish', state, intent }));
      await look(site);
      assert.deepEqual((await detailsView(site, after_(8))).problem.finish, finish, state);
    }
  });
});
