// A removal of a source against everything that may go on beside it: work that read the source before it, a stop after
// each step, two removals at once, and an older copy of the settings or of the state database put back
// (src/operations/source-removal/, src/sources/retirement.ts, src/publish/retired-pages.ts).
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';

import { boundEditProblems, retiredEntryDiagnostics } from '../../dist/admin/bound-source-edits.js';
import { openSiteContentRoot, openSitePublisher, publishedPagesReader } from '../../dist/operations/site-content.js';
import { pinWithInputs } from '../../dist/operations/source-inputs.js';
import { markRetired } from '../../dist/operations/source-removal/removal.js';
import { boundSourceProblems, readIdentityFile } from '../../dist/sources/identity.js';
import { loadRegistry } from '../../dist/sources/registry.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { openStore } from '../../dist/store/index.js';
import { commitCode } from '../publish/helpers.js';
import { failureOf, movedSite, removeWhole, succeeded, useFixturePlugins } from './source-removal-site.js';

const COMMITTED = ['committed', 'done'];

/** The first step alone, as a command that stopped right after it leaves the site. `sources`: the settings it reads. */
async function mark(site, source, sources = null) {
  const settings = await site.settings();
  const { expect } = await site.plan(source);
  const listed = sources ?? (await site.readSettings()).sites[0].sources;
  const job = {
    site: settings,
    store: openStore(settings.store),
    source,
    publishedPages: publishedPagesReader(settings),
    settings: async () => ({
      revision: expect.revision,
      sources: listed.map(({ id, plugin, enabled }) => ({ id, plugin, enabled: enabled !== false })),
    }),
    now: () => new Date(),
  };
  return markRetired(job, expect, 'test');
}

/** A publisher over content that is pinned now, as a running command has it. */
async function pinned(site) {
  const config = await site.settings();
  const open = () => openSiteContentRoot(config, { persistIdentity: true });
  const { content, inputs } = await pinWithInputs(config, open);
  const { root: contentRoot, sourceRoots, mapper } = content;
  const opened = await openSitePublisher({ config, contentRoot, sourceRoots, mapper, intent: 'use' });
  return {
    publisher: opened.publisher,
    inputs,
    async close() {
      opened.publisher.close();
      await content.dispose();
    },
  };
}

const retiredCount = (site) => site.sql('SELECT * FROM retired_sources').length;

describe('work that read the source before it was taken out', () => {
  useFixturePlugins();

  test('a publication and a preview are refused; one of other pages goes on', async (t) => {
    const site = await movedSite(t);
    const { publisher, inputs, close } = await pinned(site);
    t.after(close);
    const live = await site.pages('live');
    await mark(site, 'drive');

    const publication = await publisher.publish({ pages: site.idsOf('drive'), inputs, requestedBy: 't' });
    assert.deepEqual([publication.state, publication.code], ['failed', 'PUBLISH_SOURCE_RETIRED']);
    const preview = await publisher.preview({ inputs, requestedBy: 't' });
    assert.deepEqual([preview.state, preview.code], ['failed', 'PUBLISH_SOURCE_RETIRED']);
    assert.match(preview.message, /source "drive", which was removed from this site for good/);
    const selected = await publisher.preview({ pages: [site.idsOf('git')[0]], inputs, requestedBy: 't' });
    assert.equal(selected.code, 'PUBLISH_SOURCE_RETIRED', 'it would carry the old pages of the preview on');
    assert.deepEqual(await site.pages('live'), live);
  });

  test('a migration whose reviewed preview has its pages is refused', async (t) => {
    const site = await movedSite(t);
    const { publisher, inputs, close } = await pinned(site);
    t.after(close);
    const { code_release: codeRelease } = (await site.core((c) => c.sites.status({ site: 'a' }))).live;
    const prepared = await publisher.prepareMigration({
      codeRelease,
      add: site.idsOf('drive'),
      inputs,
      requestedBy: 't',
    });
    assert.ok(COMMITTED.includes(prepared.state), JSON.stringify(prepared));
    const live = await site.pages('live');
    await mark(site, 'drive');
    const commit = await publisher.commitMigration({ preview: prepared.siteRelease, requestedBy: 't' });
    assert.deepEqual([commit.state, commit.code], ['failed', 'PUBLISH_SOURCE_RETIRED']);
    assert.deepEqual(await site.pages('live'), live);
  });

  test('a publication at the same moment: either its pages are live and nothing is removed, or the reverse', async (t) => {
    const site = await movedSite(t);
    const { publisher, inputs, close } = await pinned(site);
    t.after(close);
    const pages = site.idsOf('drive');
    const [publication, removal] = await Promise.all([
      publisher.publish({ pages, inputs, requestedBy: 't' }),
      mark(site, 'drive').catch((error) => error),
    ]);
    const live = Object.values(await site.pages('live')).filter((entry) => pages.includes(entry.page_id));
    const isPublished = COMMITTED.includes(publication.state);
    assert.equal(live.length, isPublished ? 3 : 0);
    assert.equal(retiredCount(site), isPublished ? 0 : 1);
    if (isPublished) assert.match(removal.message, /are live/);
    else assert.equal(publication.code, 'PUBLISH_SOURCE_RETIRED');
  });

  test('a sync of it, or of another source, selects nothing', async (t) => {
    const site = await movedSite(t);
    const config = await site.settings();
    const enabled = { ...config, sources: config.sources.map((source) => ({ ...source, enabled: true })) };
    for (const source of ['drive', 'git']) await site.upstream(source, 2);
    const options = {
      registry: await loadRegistry(),
      env: process.env,
      publishedPages: publishedPagesReader(config),
      minFreeBytes: 0,
    };
    const hooks = { beforeSelect: () => mark(site, 'drive') };
    const other = await syncSource(enabled, 'git', { ...options, hooks });
    assert.deepEqual([other.status, other.code], ['failed', 'SOURCE_RETIRED']);
    const late = await syncSource(enabled, 'drive', options);
    assert.deepEqual([late.status, late.code], ['failed', 'SOURCE_RETIRED'], 'accepted by nobody');
    await assert.rejects(openSiteContentRoot(enabled, { persistIdentity: true }), { code: 'SOURCE_RETIRED' });
    await site.sync('git');
  });

  test('new code that waits in the preview refuses the removal', async (t) => {
    const site = await movedSite(t);
    const code = path.join(site.root, 'a-frontend');
    await writeFile(path.join(code, 'styles', 'styles.css'), 'body { color: teal; }\n');
    commitCode(code, 'new code');
    const { codeRelease } = await site.prepare();
    const { publisher, inputs, close } = await pinned(site);
    t.after(close);
    const waiting = await publisher.prepareMigration({ codeRelease, inputs, requestedBy: 't' });
    assert.ok(COMMITTED.includes(waiting.state), JSON.stringify(waiting));
    const plan = await site.plan('drive');
    assert.deepEqual(
      plan.refusals.map((refusal) => refusal.code),
      ['SOURCE_REMOVE_CODE_WAITS'],
    );
  });
});

describe('live code that reads its tables', () => {
  useFixturePlugins();

  test('refuses the removal and names the collections', async (t) => {
    const site = await movedSite(t, { beforePrepare: writeCollection });
    const raw = await site.readSettings();
    raw.sites[0].collections = {};
    await site.writeSettings(raw);
    const plan = await site.plan('drive');
    assert.deepEqual(
      plan.refusals.map((refusal) => refusal.code),
      ['SOURCE_REMOVE_TABLES_USED'],
    );
    assert.match(plan.refusals[0].message, /collections "terms"/);
    assert.equal((await site.plan('docs')).next, 'remove');
  });
});

async function writeCollection(site) {
  const code = path.join(site.root, 'a-frontend');
  for (const folder of ['models', 'collections']) await mkdir(path.join(code, folder), { recursive: true });
  const fields = [
    { name: 'id', type: 'string', public: true },
    { name: 'label', type: 'string', required: true, public: true },
  ];
  const model = { schema: 'foliwake-model/1', key: 'id', fields, display: { label: 'label' } };
  await writeFile(path.join(code, 'models', 'term.json'), JSON.stringify(model));
  const rows = { acknowledge: 'every row of terms is public' };
  const from = { source: 'drive', path: 'terms.csv' };
  const collection = { schema: 'foliwake-collection/1', model: 'term', from, rows };
  await writeFile(path.join(code, 'collections', 'terms.json'), JSON.stringify(collection));
}

/** The dashboard says that the entry is left, and takes no new one under the id of the source. */
async function dashboardKnows(site) {
  const settings = await site.settings();
  const [entry] = (await site.readSettings()).sites;
  assert.deepEqual(
    retiredEntryDiagnostics(settings, entry.sources).map((one) => one.source),
    ['drive'],
  );
  const others = entry.sources.filter((source) => source.id !== 'drive');
  const { code, fields } = await boundEditProblems(settings, others, entry.sources);
  assert.equal(code, 'SOURCE_CONFIG_INVALID');
  assert.match(fields['sources.drive.id'], /its id is not used again/);
}

describe('a stop after each step, and the command again', () => {
  useFixturePlugins();

  test('after the mark: the settings still name it, and nobody reads it', async (t) => {
    const site = await movedSite(t);
    await mark(site, 'drive');
    const listed = await site.core((caller) => caller.sources.list({ site: 'a' }));
    assert.deepEqual(
      listed.sources.map((source) => source.id),
      ['git', 'docs'],
    );
    const sync = site.core((caller) => caller.sources.sync({ site: 'a', target: { source: 'drive' } }));
    assert.equal((await failureOf(sync)).code, 'SOURCE_UNKNOWN');
    const enable = site.core((caller) => caller.sources.enable({ site: 'a', source: 'drive' }));
    assert.equal((await failureOf(enable)).code, 'SOURCE_RETIRED');
    await dashboardKnows(site);
    await succeeded(site.startPreview([site.idsOf('git')[0]]), 'an update of one page');
    assert.equal(Object.keys(await site.pages('preview')).length, 5, 'it does not carry the old pages on');
    await succeeded(site.startPreview(), 'a preview in between');
    assert.equal(Object.keys(await site.pages('preview')).length, 5);

    const plan = await site.plan('drive');
    assert.deepEqual([plan.next, plan.inSettings], ['remove', true]);
    const answer = await site.remove('drive', plan.expect);
    assert.deepEqual([answer.next, answer.inSettings], ['wait', false]);
  });

  test('a settings file that cannot be written: said, and finished later', async (t) => {
    const site = await movedSite(t);
    const { expect } = await site.plan('drive');
    await chmod(site.root, 0o555);
    const left = await site.remove('drive', expect).finally(() => chmod(site.root, 0o755));
    assert.ok(left.warnings.some((warning) => warning.code === 'SOURCE_ENTRY_LEFT'));
    assert.deepEqual([left.next, left.inSettings], ['remove', true]);
    const answer = await site.remove('drive', (await site.plan('drive')).expect);
    assert.deepEqual([answer.next, answer.inSettings], ['preview', false]);
  });

  test('before the comparison: a preview from other snapshots is not taken for it', async (t) => {
    const site = await movedSite(t);
    await site.remove('drive', (await site.plan('drive')).expect);
    await succeeded(site.startPreview(), 'preview');
    site.age('drive');
    await site.upstream('git', 2);
    await site.sync('git');
    const answer = await site.remove('drive', (await site.plan('drive')).expect);
    assert.equal(answer.next, 'preview');
    assert.match(answer.preview.problem, /other snapshots/);
    assert.ok(await site.hasFolder('drive'), 'no file goes before a preview was compared');
    await succeeded(site.startPreview(), 'preview');
    assert.equal((await site.remove('drive', (await site.plan('drive')).expect)).next, 'done');
  });

  test('in the middle of the cleanup', async (t) => {
    const site = await movedSite(t);
    const { expect } = await removeWhole(site, 'drive');
    site.age('drive');
    const snapshots = path.join(site.folderOf('drive'), 'snapshots');
    const [name] = site.sql("SELECT snapshot FROM source_selections WHERE source = 'drive'").map((r) => r.snapshot);
    await rename(path.join(snapshots, name), path.join(snapshots, `removing-${name}`));
    assert.equal((await site.remove('drive', expect)).next, 'done');
    assert.equal(await site.hasFolder('drive'), false);
  });
});

describe('two removals at once', () => {
  useFixturePlugins();

  test('of one source: one mark, and both ways end the same', async (t) => {
    const site = await movedSite(t);
    const { expect } = await site.plan('drive');
    const both = await Promise.allSettled([site.remove('drive', expect), site.remove('drive', expect)]);
    assert.ok(both.some((one) => one.status === 'fulfilled'));
    for (const { reason } of both.filter((one) => one.status === 'rejected')) {
      assert.equal(reason.coreError.code, 'CONFIG_CONFLICT');
    }
    assert.equal(retiredCount(site), 1);
    assert.equal((await site.plan('drive')).next, 'preview');
  });

  test('of the last two remote sources beside a folder: the second is refused', async (t) => {
    const site = await movedSite(t, { sources: ['drive', 'docs'], folder: true });
    const { sources } = (await site.readSettings()).sites[0];
    const both = await Promise.allSettled([mark(site, 'drive', sources), mark(site, 'docs', sources)]);
    assert.deepEqual(both.map((one) => one.status).sort(), ['fulfilled', 'rejected']);
    assert.match(both.find((one) => one.reason).reason.message, /Only the local folder "content" would be left/);
    assert.equal(retiredCount(site), 1);

    // Also when the other one leaves the settings by hand: the folder alone would drop the ledger.
    const raw = await site.readSettings();
    raw.sites[0].sources = raw.sites[0].sources.filter((source) => source.id === 'content');
    await site.writeSettings(raw);
    const { error } = await site.startPreview();
    assert.equal(error.code, 'SOURCE_ONLY_FOLDER_LEFT');
  });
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
      assert.match(error.message, /`foliwake source remove drive` again/, 'the way out, also over a server');
      assert.deepEqual(await site.pages('preview'), before);

      const plan = await site.plan('drive');
      assert.equal(plan.next, 'remove');
      const lost = plan.warnings.find((warning) => warning.code === 'SOURCE_RETIREMENT_LOST');
      assert.match(lost.message, /restored from an older copy.*`foliwake source remove drive` again/);
      await removeWhole(site, 'drive');
      assert.equal(Object.keys(await site.pages('preview')).length, 5);
    }
  });

  test('an engine from before removals refuses the site, with the source in its settings and without', async (t) => {
    const site = await movedSite(t);
    await mark(site, 'drive');
    // What such an engine compares: the plugin a bound source was accepted with. It knows no retired sources.
    const identity = { ...(await readIdentityFile(site.dbPath, 'a')), retired: [] };
    const { sources } = (await site.readSettings()).sites[0];
    const codes = (listed) => boundSourceProblems(identity, listed).map((problem) => problem.code);
    assert.deepEqual(codes(sources), ['SOURCE_BOUND_PLUGIN_CHANGED']);
    assert.deepEqual(codes(sources.filter((source) => source.id !== 'drive')), ['SOURCE_BOUND_ID_REMOVED']);
  });
});
