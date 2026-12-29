// An older copy of the settings or of the state database put back after a source was taken out of a site for good: the
// source does not come back by itself, and what is refused says the way out (src/sources/retirement.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';

import { movedSite, removeWhole, succeeded, useFixturePlugins } from './source-removal-site.js';

describe('an older copy put back', () => {
  useFixturePlugins();

  async function copyState(site, name) {
    const db = new DatabaseSync(site.dbPath);
    db.prepare('VACUUM INTO ?').run(path.join(site.root, name));
    db.close();
  }
  async function restoreState(site, name) {
    for (const suffix of ['-wal', '-shm']) await rm(`${site.dbPath}${suffix}`, { force: true });
    await copyFile(path.join(site.root, name), site.dbPath);
  }

  test('of the settings: the source stays out, and the command takes its entry out again', async (t) => {
    const site = await movedSite(t);
    const older = await readFile(site.file, 'utf8');
    await removeWhole(site, 'drive');
    await writeFile(site.file, older.replaceAll('"enabled": false', '"enabled": true'));
    const listed = await site.core((caller) => caller.sources.list({ site: 'a' }));
    assert.ok(!listed.sources.some((source) => source.id === 'drive'));
    await succeeded(site.startPreview(), 'preview');
    assert.equal(Object.keys(await site.pages('preview')).length, 5);
    const plan = await site.plan('drive');
    assert.deepEqual([plan.next, plan.inSettings], ['remove', true]);
    assert.equal((await site.remove('drive', plan.expect)).inSettings, false);
  });

  test('of the state, and of both: every write is refused with the way out, and the command repairs it', async (t) => {
    const site = await movedSite(t);
    const olderSettings = await readFile(site.file, 'utf8');
    await copyState(site, 'older.sqlite');
    await removeWhole(site, 'drive');
    const newerSettings = await readFile(site.file, 'utf8');
    for (const settings of [newerSettings, olderSettings]) {
      await restoreState(site, 'older.sqlite');
      await writeFile(site.file, settings);
      const before = await site.pages('preview');
      const { state, error } = await site.startPreview();
      assert.equal(state, 'failed');
      const expected = settings === newerSettings ? 'SOURCE_BOUND_ID_REMOVED' : 'SOURCE_RETIREMENT_LOST';
      assert.equal(error.code, expected);
      assert.match(error.message, /core sources\.removePlan, then sources\.remove/, 'the way out, also over a server');
      assert.deepEqual(await site.pages('preview'), before);

      const plan = await site.plan('drive');
      assert.equal(plan.next, 'remove');
      const lost = plan.warnings.find((warning) => warning.code === 'SOURCE_RETIREMENT_LOST');
      assert.match(lost.message, /restored from an older copy.*Remove "drive" again/);
      await removeWhole(site, 'drive');
      assert.equal(Object.keys(await site.pages('preview')).length, 5);
    }
  });

  for (const order of [
    ['drive', 'docs'],
    ['docs', 'drive'],
  ]) {
    test(`of both from before two removals: both are repaired, ${order.join(' first, then ')}`, async (t) => {
      const site = await movedSite(t);
      const olderSettings = await readFile(site.file, 'utf8');
      await copyState(site, 'older.sqlite');
      for (const source of ['drive', 'docs']) await removeWhole(site, source);
      await restoreState(site, 'older.sqlite');
      await writeFile(site.file, olderSettings);
      for (const source of order) {
        assert.equal((await site.startPreview()).error.code, 'SOURCE_RETIREMENT_LOST');
        await site.remove(source, (await site.plan(source)).expect);
      }
      await succeeded(site.startPreview(), 'preview');
      for (const source of order) {
        const answer = await site.remove(source, (await site.plan(source)).expect);
        assert.deepEqual([answer.next, answer.preview.checked], ['wait', true]);
      }
      assert.equal(Object.keys(await site.pages('preview')).length, 3);
    });
  }

  test('of the state, after a rollback put its pages live again: the mark is written back first', async (t) => {
    const site = await movedSite(t);
    await copyState(site, 'older.sqlite');
    await removeWhole(site, 'drive');
    const before = { live: await site.liveNow() };
    await site.done((c) => c.channels.rollback({ site: 'a', to: site.wholeRelease, expect: before }), 'rollback');
    await restoreState(site, 'older.sqlite');
    const pages = site.idsOf('drive');
    const expect = { live: await site.liveNow() };
    const unpublish = () => site.run((c) => c.channels.unpublish({ site: 'a', pages, expect }));
    assert.equal((await unpublish()).error.code, 'SOURCE_RETIREMENT_LOST');

    const plan = await site.plan('drive');
    assert.deepEqual([plan.next, plan.refusals, plan.pages.live], ['remove', [], 3]);
    const codes = plan.warnings.map((warning) => warning.code);
    assert.ok(codes.includes('SOURCE_REMOVE_REPAIR') && codes.includes('SOURCE_RETIRED_PAGES_LIVE'));
    const repaired = await site.remove('drive', plan.expect);
    assert.deepEqual([repaired.next, repaired.preview.checked], ['preview', false], 'the files wait as ever');
    assert.equal((await unpublish()).state, 'succeeded');
    await succeeded(site.startPreview(), 'preview');
    assert.equal((await site.remove('drive', (await site.plan('drive')).expect)).next, 'wait');
  });

  test('a release between two repairs is refused, so it cannot hide the one that is left', async (t) => {
    const site = await movedSite(t);
    const olderSettings = await readFile(site.file, 'utf8');
    await copyState(site, 'older.sqlite');
    for (const source of ['drive', 'docs']) await removeWhole(site, source);
    await site.upstream('git', 2);
    await site.sync('git');
    await succeeded(site.startPreview(), 'a preview with changed pages');
    await restoreState(site, 'older.sqlite');
    await writeFile(site.file, olderSettings);
    await site.remove('drive', (await site.plan('drive')).expect);

    const preview = await site.previewNow();
    const unpreview = await site.run((c) => c.channels.unpreview({ site: 'a', path: '/git/one', expect: { preview } }));
    assert.equal(unpreview.error.code, 'SOURCE_RETIREMENT_LOST');
    assert.match(unpreview.error.message, /Remove "docs" again/);
    assert.equal(await site.previewNow(), preview);
    assert.equal((await site.startPreview()).error.code, 'SOURCE_RETIREMENT_LOST', 'and docs is still asked for');
    await site.remove('docs', (await site.plan('docs')).expect);
    await succeeded(site.startPreview(), 'preview');
  });

  test('of the state from between the mark and the preview: the preview is made and compared again', async (t) => {
    const site = await movedSite(t);
    await site.remove('drive', (await site.plan('drive')).expect);
    await copyState(site, 'older.sqlite');
    await succeeded(site.startPreview(), 'preview');
    await site.remove('drive', (await site.plan('drive')).expect);
    await restoreState(site, 'older.sqlite');
    const plan = await site.plan('drive');
    assert.equal(plan.next, 'preview');
    assert.match(plan.preview.problem, /not made with this state database/);
    await succeeded(site.startPreview(), 'preview');
    assert.equal((await site.remove('drive', (await site.plan('drive')).expect)).next, 'wait');
  });
});
