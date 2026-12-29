// An older copy of the settings or of the state database put back after a source was taken out of a site for good: the
// source does not come back by itself, and what is refused says the way out (src/sources/retirement.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';

import { checkProvenance } from '../../dist/sources/provenance.js';
import { failureOf, movedSite, removeWhole, succeeded, useFixturePlugins } from './source-removal-site.js';

/** A query on the folder that is the storage of the site. */
function storage(site, query, ...values) {
  const db = new DatabaseSync(path.join(site.root, 'storage', 'site-a', 'foliwake-store.sqlite'));
  try {
    return db.prepare(query).all(...values);
  } finally {
    db.close();
  }
}

async function rollBack(site, to) {
  const expect = { live: await site.liveNow() };
  await site.done((c) => c.channels.rollback({ site: 'a', to, expect }), 'rollback');
}

test('a record from before the first release with records is checked whole before it names a removal', () => {
  const digests = { site_release_digest: 's', content_release: 'cr', content_release_digest: 'c' };
  const release = { channel: 'live', site_release: 'sr', generation: 1, ...digests };
  const sound = { schema: 'release-provenance/1', site: 'a', ...release, db_instance: 'own', ledger_seq: 0, pages: {} };
  const problemsWith = (provenance) =>
    checkProvenance({
      site: 'a',
      releases: [{ ...release, content_release_valid: true, provenance }],
      transitions: { live: 2, preview: null },
      local: { instance: 'own', seq: 0, transitions: { live: 2, preview: null } },
      ledgerOwner: () => undefined,
    }).map((problem) => problem.code);
  const named = { retired_sources: ['drive'] };
  assert.deepEqual(problemsWith(null), []);
  assert.deepEqual(problemsWith({ ...sound, ...named }), []);
  assert.deepEqual(problemsWith({ ...sound, ...named, site: 'other' }), ['SOURCE_PROVENANCE_INVALID']);
});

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

  /** Both old sources taken out, with their previews; then the settings and the state from before that. */
  async function bothLost(t, retireBoth) {
    const site = await movedSite(t);
    const olderSettings = await readFile(site.file, 'utf8');
    await copyState(site, 'older.sqlite');
    await retireBoth(site);
    await restoreState(site, 'older.sqlite');
    await writeFile(site.file, olderSettings);
    return site;
  }
  const removeBoth = async (site) => {
    for (const source of ['drive', 'docs']) await removeWhole(site, source);
  };
  const retired = (site) => site.sql('SELECT source FROM retired_sources ORDER BY source').map((row) => row.source);

  for (const named of ['drive', 'docs', 'git']) {
    test(`of both from before two removals: all are written back at once, asked for ${named}`, async (t) => {
      const site = await bothLost(t, removeBoth);
      assert.equal((await site.startPreview()).error.code, 'SOURCE_RETIREMENT_LOST');
      const plan = await site.plan(named);
      assert.deepEqual([plan.next, plan.refusals], ['remove', []]);
      const repaired = await site.remove(named, plan.expect);
      const said = repaired.warnings.find((warning) => warning.code === 'SOURCE_REMOVE_REPAIRED');
      assert.match(said.message, /written back: "docs", "drive"/);
      assert.deepEqual(retired(site), ['docs', 'drive']);
      const { sources } = (await site.readSettings()).sites[0];
      assert.equal(sources.length, 3, 'and nothing else in this step');

      for (const source of ['drive', 'docs']) await site.remove(source, (await site.plan(source)).expect);
      await succeeded(site.startPreview(), 'preview');
      for (const source of ['drive', 'docs']) {
        const answer = await site.remove(source, (await site.plan(source)).expect);
        assert.deepEqual([answer.next, answer.preview.checked], ['wait', true]);
      }
      assert.equal(Object.keys(await site.pages('preview')).length, 3);
    });
  }

  test('a repair reads the whole history, also releases that were verified before', async (t) => {
    const site = await movedSite(t);
    await removeBoth(site);
    await site.upstream('git', 2);
    await site.sync('git');
    await succeeded(site.startPreview(), 'a preview with changed pages');
    // A damaged database: it forgets `docs`, makes a release that names `drive` alone, and counts it as verified.
    site.sql("DELETE FROM retired_sources WHERE source = 'docs'");
    const expect = { preview: await site.previewNow() };
    await site.done((c) => c.channels.unpreview({ site: 'a', path: '/git/one', expect }), 'unpreview');
    const passed = "UPDATE ledger_heads SET site_release = ?, generation = generation + 1 WHERE channel = 'preview'";
    site.sql(passed, await site.previewNow());
    site.sql('DELETE FROM retired_sources');
    const plan = await site.plan('drive');
    assert.match(plan.warnings[1].message, /"docs", "drive"/);
    await site.remove('drive', plan.expect);
    assert.deepEqual(retired(site), ['docs', 'drive']);
  });

  test('of both, and a release made before the repair: it hides nothing', async (t) => {
    const site = await bothLost(t, async (one) => {
      await removeBoth(one);
      await one.upstream('git', 2);
      await one.sync('git');
      await succeeded(one.startPreview(), 'a preview with changed pages');
    });
    const expect = { preview: await site.previewNow() };
    await site.done((c) => c.channels.unpreview({ site: 'a', path: '/git/one', expect }), 'unpreview');
    await site.remove('drive', (await site.plan('drive')).expect);
    assert.deepEqual(retired(site), ['docs', 'drive']);
  });

  test('of the state, after a rollback put its pages live: the mark is written back all the same', async (t) => {
    const site = await movedSite(t);
    await copyState(site, 'older.sqlite');
    await removeWhole(site, 'drive');
    await rollBack(site, site.wholeRelease);
    await restoreState(site, 'older.sqlite');
    const plan = await site.plan('drive');
    assert.deepEqual([plan.next, plan.refusals, plan.pages.live], ['remove', [], 3]);
    assert.ok(plan.warnings.some((warning) => warning.code === 'SOURCE_REMOVE_REPAIR'));
    await site.remove('drive', plan.expect);
    const expect = { live: await site.liveNow() };
    await site.done((c) => c.channels.unpublish({ site: 'a', pages: site.idsOf('drive'), expect }), 'unpublish');
    await succeeded(site.startPreview(), 'preview');
    assert.equal((await site.remove('drive', (await site.plan('drive')).expect)).next, 'wait');
  });

  test('of both, and a lost record under a rollback: nothing goes on without it, and then all is found', async (t) => {
    let before;
    const site = await bothLost(t, async (one) => {
      before = await one.liveNow();
      for (const source of ['drive', 'docs']) await one.remove(source, (await one.plan(source)).expect);
      await rollBack(one, one.wholeRelease); // only this release names the two
    });
    const record = `provenance/${await site.liveNow()}.json`;
    storage(site, 'UPDATE objects SET key = ? WHERE key = ?', 'aside', record);
    await rollBack(site, before);
    const { error } = await site.startPreview();
    assert.equal(error.code, 'SOURCE_PROVENANCE_MISSING');
    assert.match(error.message, /restore it from a backup of the bucket.*media catalog refuses that/, 'for a client');
    const refused = await failureOf(site.plan('drive'));
    assert.deepEqual([refused.code, refused.message], [error.code, error.message]);

    storage(site, 'UPDATE objects SET key = ? WHERE key = ?', record, 'aside');
    await site.remove('drive', (await site.plan('drive')).expect);
    assert.deepEqual(retired(site), ['docs', 'drive']);
  });

  test('of both, and the record of another release in the place of one: the repair refuses and names it', async (t) => {
    const site = await bothLost(t, removeBoth);
    const release = await site.previewNow();
    const record = `preview/provenance/${release}.json`;
    const older = "SELECT key FROM objects WHERE key LIKE 'preview/provenance/sr_%' AND key <> ? LIMIT 1";
    const [{ key }] = storage(site, older, record);
    const swap = 'UPDATE objects SET (bytes, sha256, token) = (SELECT bytes, sha256, token FROM objects WHERE key = ?)';
    storage(site, `${swap} WHERE key = ?`, key, record);
    const refused = await failureOf(site.plan('drive'));
    assert.equal(refused.code, 'SOURCE_PROVENANCE_INVALID');
    assert.ok(refused.message.includes(release));
    assert.deepEqual(retired(site), []);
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
