// What the owner chooses in the dashboard (src/operations/detail-removal/decide.ts): it approves what was shown, or
// nothing at all.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { decideAbout, showSite } from '../../dist/operations/detail-removal/decide.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { DUE, filledSite, records, removedIds, setKeepDays, withDatabase } from './detail-apply-site.js';
import { NOW, addCore, bind } from './detail-removal-site.js';
import { approve } from './look-after-site.js';

const T = { timeout: 60_000 };
const now = () => NOW;
let root;
before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'foliwake-decide-'));
});
after(() => rmSync(root, { recursive: true, force: true }));

/** Decides about what `showSite` showed, after `meanwhile` happened. */
async function decide(site, choice, { meanwhile = () => {}, ...more } = {}) {
  const { report, seen } = await showSite(site, now);
  await meanwhile();
  const decision = { choice, seen, scannedAt: report.scannedAt, by: 'user:owner' };
  return decideAbout({ site, decision, now, ...more });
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

describe('nothing is approved', T, () => {
  test('when the operations are not as they were shown', async () => {
    const { site } = await filledSite(root);
    for (const choice of ['remove', 'keep']) {
      const meanwhile = () => withDatabase(site, (db) => addCore(db, { id: `co_${choice}`, days: 300 }));
      assert.equal((await decide(site, choice, { meanwhile })).state, 'changed');
    }
    assertUntouched(site);
  });

  test('when somebody else decided', async () => {
    const { site } = await filledSite(root);
    assert.equal((await decide(site, 'remove', { meanwhile: () => approve(site, 'forever') })).state, 'changed');
    assert.deepEqual([records(site).approvals, removedIds(site)], [[['docs', 'forever']], []]);
  });

  test('when the setting is another one', async () => {
    const { file, site } = await filledSite(root);
    const { cleaning } = await decide(site, 'remove', { meanwhile: () => setKeepDays(file, 30) });
    assert.equal(cleaning.ended, 'setting-changed');
    const { report, seen } = await showSite(site, now);
    const again = (await loadProjectConfig({ file, env: {} })).sites.get('docs');
    const decision = { choice: 'remove', seen, scannedAt: report.scannedAt, by: 'user:owner' };
    assert.equal((await decideAbout({ site: again, decision, now })).state, 'changed');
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
    const { report, seen } = await showSite(site, now);
    withDatabase(site, (db) => db.exec('PRAGMA journal_mode = DELETE'));
    const reader = new DatabaseSync(site.dbPath, { readOnly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM operations').get();
    assert.match((await showSite(site, now)).obstacle.detail, /somebody uses the database/);
    const decision = { choice: 'keep', seen, scannedAt: report.scannedAt, by: 'user:owner' };
    assert.equal((await decideAbout({ site, decision, now })).state, 'blocked');
    reader.close();
    assertUntouched(site);
  });

  test('in the folder of another site, also not that everything is kept', async () => {
    const { site } = await filledSite(root);
    bind(site, { site: 'other' });
    const { cleaning } = await decide(site, 'keep');
    assert.deepEqual([cleaning.ended, cleaning.approved], ['blocked', null]);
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
