// What the owner chooses in the dashboard (src/operations/detail-removal/decide.ts): it approves what was shown, or
// nothing at all.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { decideAbout, showSite } from '../../dist/operations/detail-removal/decide.js';
import { storedDecision } from '../../dist/operations/detail-removal/owner-view.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { waitFor } from '../admin/helpers.js';
import { DUE, filledSite, records, removedIds, setKeepDays, withDatabase } from './detail-apply-site.js';
import { NOW, addCore, bind } from './detail-removal-site.js';
import { approve, look, observeForAWeek } from './look-after-site.js';

const T = { timeout: 60_000 };
const now = () => NOW;
let root;
before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-decide-'));
});
after(() => rmSync(root, { recursive: true, force: true }));

let submissions = 0;
/** A new submission about what was shown. */
const decisionOn = ({ report, seen, basis }, choice) => {
  const id = String(++submissions).padStart(32, '0');
  return { id, choice, seen, basis, scannedAt: report.scannedAt, by: 'user:owner' };
};

const decideNow = (site, decision, more = {}) =>
  decideAbout({ site, decision, now, mayApprove: async () => true, ...more });

/** Decides about what `showSite` showed, after `meanwhile` happened. */
async function decide(site, choice, { meanwhile = () => {}, ...more } = {}) {
  const decision = decisionOn(await showSite(site, now), choice);
  await meanwhile();
  return decideNow(site, decision, more);
}

const assertUntouched = (site) => {
  assert.deepEqual(records(site), { approvals: [], runs: [] });
  assert.deepEqual(removedIds(site), []);
};

describe('a decision', T, () => {
  test('remove: the approval first, then all that was shown', async () => {
    const { site } = await filledSite(root);
    const at = [];
    const { state, cleaning } = await decide(site, 'remove', { onApproved: () => at.push(removedIds(site).length) });
    assert.deepEqual([state, cleaning.ended, cleaning.approved, at], ['ended', 'done', 90, [0]]);
    assert.deepEqual(removedIds(site), DUE);
    const { approvals, runs } = records(site);
    assert.deepEqual([approvals, runs[0].started_by], [[['docs', '90']], 'user:owner']);
  });

  test('keep: "forever" is approved whatever the setting says, also while work is unfinished', async () => {
    const { site } = await filledSite(root);
    withDatabase(site, (db) => addCore(db, { id: 'co_now', state: 'running' }));
    const { cleaning } = await decide(site, 'keep');
    assert.deepEqual([cleaning.ended, cleaning.approved], ['done', 'forever']);
    assert.deepEqual(records(site), { approvals: [['docs', 'forever']], runs: [] });
    assert.deepEqual(removedIds(site), []);
  });

  test('keep while a removal by itself runs: it stops there, and the rest keeps its lists', async () => {
    const { site } = await filledSite(root, (db) => {
      for (let i = 0; i < 200; i++) addCore(db, { id: `co_${i}`, days: 200 });
    });
    approve(site, 90);
    observeForAWeek(site);
    const decision = decisionOn(await showSite(site, now), 'keep');
    const looking = look(site, { pauseMs: 400 });
    await waitFor(() => removedIds(site).length > 0, 'the first lists have gone');
    const { cleaning } = await decideNow(site, decision);
    assert.equal(cleaning.approved, 'forever');
    const removedThen = removedIds(site).length;
    assert.ok(removedThen > 0 && removedThen < 200, String(removedThen));
    assert.equal((await looking).result, 'changed');
    assert.deepEqual([removedIds(site).length, records(site).runs[0].ended], [removedThen, 'approval-changed']);
    assert.deepEqual(records(site).approvals, [['docs', 'forever']]);
  });

  test('each has its submission in the database, in the transaction of the approval, and once', async () => {
    const { site } = await filledSite(root);
    const decision = decisionOn(await showSite(site, now), 'keep');
    assert.equal(storedDecision(site, decision.id), null);
    await decideNow(site, decision);
    const { by, choice } = storedDecision(site, decision.id);
    assert.deepEqual([by, choice], ['user:owner', 'keep']);
    const setChoice = (to) =>
      withDatabase(site, (db) => db.prepare('UPDATE operation_decisions SET choice = ?').run(to));
    setChoice('maybe');
    assert.throws(() => storedDecision(site, decision.id), /cannot be read/); // and never told as a removal
    setChoice('keep');
    const again = decisionOn(await showSite(site, now), 'remove');
    const { cleaning } = await decideNow(site, { ...again, id: decision.id });
    assert.deepEqual([cleaning.ended, cleaning.approved], ['failed', null]);
    assert.deepEqual([records(site).approvals, removedIds(site)], [[['docs', 'forever']], []]);
  });

  test('either choice replaces the approval that was shown', async () => {
    const { site } = await filledSite(root);
    for (const [choice, keepDays] of [
      ['keep', 'forever'],
      ['remove', '90'],
      ['keep', 'forever'],
    ]) {
      await decide(site, choice);
      assert.deepEqual(records(site).approvals, [['docs', keepDays]]);
    }
  });
});

describe('the right of the account', T, () => {
  test('it is asked for before the approval is written, with the site held', async () => {
    const { site } = await filledSite(root);
    const order = [];
    const mayApprove = async () => {
      const isHeld = withDatabase(site, (db) => db.prepare('SELECT count(*) AS n FROM state_lock').get().n) === 1;
      order.push(['asked', records(site).approvals.length, removedIds(site).length, isHeld]);
      return true;
    };
    const onApproved = () => order.push(['approved', records(site).approvals.length, removedIds(site).length]);
    await decide(site, 'remove', { mayApprove, onApproved });
    assert.deepEqual(order, [
      ['asked', 0, 0, true],
      ['approved', 1, 0],
    ]);
    assert.deepEqual(removedIds(site), DUE);
  });

  test('without a clear yes neither choice is written', async () => {
    const { site } = await filledSite(root);
    for (const choice of ['remove', 'keep']) {
      const { cleaning } = await decide(site, choice, { mayApprove: async () => false });
      assert.deepEqual([cleaning.ended, cleaning.approved], ['not-allowed', null], choice);
    }
    assertUntouched(site);
  });
});

describe('nothing is approved', T, () => {
  test('when the operations are not as they were shown', async () => {
    const { site } = await filledSite(root);
    const meanwhile = () => withDatabase(site, (db) => addCore(db, { id: 'co_other', days: 300 }));
    assert.equal((await decide(site, 'remove', { meanwhile })).state, 'changed');
    assertUntouched(site);
  });

  test('when somebody else decided', async () => {
    const { site } = await filledSite(root);
    assert.equal((await decide(site, 'remove', { meanwhile: () => approve(site, 'forever') })).state, 'changed');
    assert.deepEqual([records(site).approvals, removedIds(site)], [[['docs', 'forever']], []]);
    assert.equal((await decide(site, 'keep', { meanwhile: () => approve(site, 30) })).state, 'changed');
    assert.deepEqual(records(site).approvals, [['docs', '30']]);
  });

  test('when the setting is another one', async () => {
    const { file, site } = await filledSite(root);
    const { cleaning } = await decide(site, 'remove', { meanwhile: () => setKeepDays(file, 30) });
    assert.equal(cleaning.ended, 'setting-changed');
    const shown = await showSite(site, now);
    const again = (await loadProjectConfig({ file, env: {} })).sites.get('docs');
    for (const choice of ['remove', 'keep']) {
      assert.equal((await decideNow(again, decisionOn(shown, choice))).state, 'changed', choice);
    }
    assertUntouched(site);
  });

  test('when the numbers are older than an hour, or of a time to come', async () => {
    const { site } = await filledSite(root);
    for (const minutes of [61, -1]) {
      const later = () => new Date(NOW.getTime() + minutes * 60_000);
      assert.equal((await decide(site, 'remove', { now: later })).state, 'changed', String(minutes));
    }
    assertUntouched(site);
  });

  test('while work is unfinished: the operation is named', async () => {
    const { site } = await filledSite(root);
    withDatabase(site, (db) => addCore(db, { id: 'co_now', state: 'running' }));
    const { state, blocker } = await decide(site, 'remove');
    assert.deepEqual([state, blocker.operation], ['blocked', 'co_now']);
    assertUntouched(site);
  });

  test('while somebody uses a restored database: neither the numbers nor a decision wait for it', async () => {
    const { site } = await filledSite(root);
    const shown = await showSite(site, now);
    withDatabase(site, (db) => db.exec('PRAGMA journal_mode = DELETE'));
    const reader = new DatabaseSync(site.dbPath, { readOnly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM operations').get();
    assert.match((await showSite(site, now)).obstacle.detail, /somebody uses the database/);
    assert.equal((await decideNow(site, decisionOn(shown, 'keep'))).state, 'blocked');
    reader.close();
    assertUntouched(site);
  });

  test('in the folder of another site: neither choice', async () => {
    const { site } = await filledSite(root);
    bind(site, { site: 'other' });
    for (const choice of ['remove', 'keep']) {
      const { state, blocker } = await decide(site, choice);
      assert.deepEqual([state, blocker.reason], ['blocked', 'other-site'], choice);
    }
    assertUntouched(site);
  });

  test('in a folder without a record, with an operation of another site: neither choice', async () => {
    const { site } = await filledSite(root, (db) => addCore(db, { id: 'co_foreign', site: 'other' }));
    rmSync(path.join(site.stateDir, 'site-binding.json'));
    assert.equal((await showSite(site, now)).isOwnDatabase, false);
    for (const choice of ['remove', 'keep']) {
      const { state, blocker } = await decide(site, choice);
      assert.deepEqual([state, blocker.operation], ['blocked', 'co_foreign'], choice);
    }
    assertUntouched(site);
  });

  test('in a database without a column that tells whose it is: neither choice', async () => {
    const { site } = await filledSite(root);
    withDatabase(site, (db) => db.exec('ALTER TABLE core_operations RENAME COLUMN site TO former'));
    assert.equal((await showSite(site, now)).isOwnDatabase, false);
    for (const choice of ['remove', 'keep']) assert.equal((await decide(site, choice)).state, 'blocked', choice);
    assertUntouched(site);
  });

  test('without a state database: none is made for the approval', async () => {
    const { site } = await filledSite(root);
    const empty = { ...site, dbPath: path.join(site.stateDir, 'none.sqlite') };
    const { state, blocker } = await decide(empty, 'keep');
    assert.deepEqual([state, blocker.reason, existsSync(empty.dbPath)], ['blocked', 'missing-evidence', false]);
  });

  test('when the same site has another folder or another storage by now, with the same operations in it', async () => {
    const { site } = await filledSite(root);
    const elsewhere = `${site.stateDir}-copy`;
    withDatabase(site, (db) => db.exec('PRAGMA wal_checkpoint(TRUNCATE)'));
    cpSync(site.stateDir, elsewhere, { recursive: true });
    const shown = await showSite(site, now);
    const copy = { ...site, stateDir: elsewhere, dbPath: path.join(elsewhere, path.basename(site.dbPath)) };
    const moved = { ...site, storageTarget: `${site.storageTarget}-other` };
    const statesOf = async (other) => {
      const states = [];
      for (const choice of ['remove', 'keep']) {
        states.push((await decideNow(other, decisionOn(shown, choice))).state);
      }
      return states;
    };
    assert.deepEqual(await statesOf(copy), ['changed', 'changed']);
    assert.deepEqual(await statesOf(moved), ['changed', 'blocked']); // the folder says that it has another storage
    renameSync(site.stateDir, `${site.stateDir}-before`);
    renameSync(elsewhere, site.stateDir); // at the same path, and still not the folder that was shown
    assert.deepEqual(await statesOf(site), ['changed', 'changed']);
    assertUntouched(site);
  });

  test('a removal with the setting "forever"', async () => {
    const { file } = await filledSite(root);
    setKeepDays(file, 'forever');
    const site = (await loadProjectConfig({ file, env: {} })).sites.get('docs');
    assert.equal((await decide(site, 'remove')).state, 'changed');
    assertUntouched(site);
  });
});
