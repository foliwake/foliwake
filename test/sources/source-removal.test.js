// `sources.removePlan` and `sources.remove`: an old, disabled source taken out of a site for good, step by step; what
// stays as it was; and every reason to refuse it (src/operations/source-removal/, src/sources/retirement.ts).
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { moveSitesIntoStore } from '../sites/sites-database-helpers.js';
import { pageText } from './helpers.js';
import { failureOf, movedSite, removalSite, removeWhole, succeeded, useFixturePlugins } from './source-removal-site.js';

/** What must not change by a removal: the pages of the source in use, live, and the ledger. */
async function othersOf(site) {
  const own = new Set(site.idsOf('git'));
  const preview = Object.entries(await site.pages('preview')).filter(([, entry]) => own.has(entry.page_id));
  return { preview, live: await site.pages('live'), liveRelease: await site.liveNow() };
}

for (const preservesLayout of [false, true]) {
  describe(`two old sources and one in use (preservesLayout ${preservesLayout})`, () => {
    useFixturePlugins({ preservesLayout });

    test('the whole removal of both: only their pages leave the preview, and nothing else moves', async (t) => {
      const site = await movedSite(t);
      const others = await othersOf(site);
      const ledger = site.ledger();
      assert.equal(Object.keys(await site.pages('preview')).length, 8, 'the old pages are back in the preview');

      const plan = await site.plan('drive');
      assert.equal(plan.next, 'remove');
      assert.deepEqual(plan.pages, { live: 0, previewOnly: 3, owned: 3 });
      assert.deepEqual([plan.refusals, plan.retired, plan.preview], [[], undefined, undefined]);
      assert.deepEqual(plan.credentials, ['REMOVAL_DRIVE_TOKEN']);
      assert.ok(plan.files.snapshots === 1 && plan.files.bytes > 0);
      assert.deepEqual(
        plan.warnings.map((warning) => warning.code),
        ['SOURCE_REMOVE_FINAL'],
      );
      assert.deepEqual(await othersOf(site), others, 'a plan changes nothing');
      assert.deepEqual((await site.readSettings()).sites[0].sources.length, 3);

      const marked = await site.remove('drive', plan.expect);
      assert.deepEqual([marked.next, marked.inSettings, marked.retired.by], ['preview', false, 'operator:cli']);
      assert.match(marked.preview.problem, /was made before the removal/);
      const listed = await site.core((caller) => caller.sources.list({ site: 'a' }));
      assert.deepEqual(
        listed.sources.map((source) => source.id),
        ['git', 'docs'],
      );
      assert.deepEqual(
        listed.retired.map((source) => source.id),
        ['drive'],
      );
      assert.ok(await site.hasFolder('drive'), 'no file goes before the new preview');

      await succeeded(site.startPreview(), 'preview');
      assert.equal(Object.keys(await site.pages('preview')).length, 5);
      const compared = await site.remove('drive', (await site.plan('drive')).expect);
      assert.deepEqual([compared.next, compared.preview.problem], ['wait', null]);
      assert.ok(await site.hasFolder('drive'), 'readers have a week');
      assert.ok(Date.parse(compared.files.removableAfter) > Date.now());

      site.age('drive');
      assert.ok((await site.gc()).bytes.removed > 0);
      const last = await site.plan('drive');
      assert.deepEqual([last.next, last.files.snapshots, last.files.bytes], ['done', 0, 0]);
      assert.equal(await site.hasFolder('drive'), false);

      const second = await removeWhole(site, 'docs');
      assert.deepEqual([second.next, second.preview.checked], ['wait', true]);
      assert.deepEqual(
        (await site.readSettings()).sites[0].sources.map((source) => source.id),
        ['git'],
      );
      assert.equal(Object.keys(await site.pages('preview')).length, 3);
      assert.deepEqual(await othersOf(site), others, 'same ids, addresses, bytes and live release');
      assert.deepEqual(site.ledger(), ledger, 'no row of the ledger went');
    });
  });
}

describe('after a removal', () => {
  useFixturePlugins();

  test('the source in use goes on: a sync, a preview and a publication; its cleanup takes the old files', async (t) => {
    const site = await movedSite(t);
    await removeWhole(site, 'drive');
    site.age('drive');
    await site.upstream('git', 2);
    await site.sync('git');
    assert.equal(await site.hasFolder('drive'), false, 'the ordinary cleanup of the next sync');
    assert.ok(await site.hasFolder('docs'));
    await succeeded(site.startPreview(), 'preview');
    await succeeded(site.startPublish(site.idsOf('git')), 'publish');
    assert.equal(Object.keys(await site.pages('live')).length, 3);
  });

  test('its id names no new source; its addresses are free at once, and its page ids never', async (t) => {
    const site = await movedSite(t);
    const oldIds = site.idsOf('drive');
    await site.remove('drive', (await site.plan('drive')).expect);
    const { sources } = (await site.readSettings()).sites[0];
    const again = { ...sources[0], id: 'drive', owns: ['/drive'], settings: { file: './upstream/drive/pages.json' } };
    const add = async (entry) => {
      const { revision } = (await site.plan('drive')).expect;
      return site.core((caller) => caller.sources.add({ site: 'a', entry, expect: { revision } }));
    };
    const refused = await failureOf(add(again));
    assert.match(refused.fields[0].message, /was removed from this site for good, and its id is not used again/);
    await add({ ...again, id: 'drive2' });
    await site.sync('drive2');
    await succeeded(site.startPreview(), 'preview');
    const preview = await site.pages('preview');
    assert.ok(preview['/drive/d1'], 'the address is used again');
    assert.equal(Object.values(preview).filter((entry) => oldIds.includes(entry.page_id)).length, 0);
    assert.equal((await site.remove('drive', (await site.plan('drive')).expect)).next, 'wait');
  });

  test('a site kept in the site database, and one process for every step', async (t) => {
    const site = await movedSite(t);
    await moveSitesIntoStore(site.file, process.env);
    t.after(closeSiteStores);
    await site.core(async (caller) => {
      const input = { site: 'a', source: 'drive' };
      const step = async () =>
        caller.sources.remove({ ...input, expect: (await caller.sources.removePlan(input)).expect });
      assert.equal((await step()).next, 'preview');
      const { entry } = await caller.sites.get({ site: 'a' });
      assert.deepEqual(
        entry.sources.map((source) => source.id),
        ['git', 'docs'],
      );
      const expect = { preview: (await caller.sites.status({ site: 'a' })).preview.site_release };
      const { id } = await caller.channels.preview({ site: 'a', pages: null, expect });
      await caller.operations.wait({ site: 'a', id, until: 'commit', timeoutMs: 120_000 });
      assert.equal((await step()).next, 'wait');
    });
  });

  test('a rollback to a release with its pages works, says so, and other pages go on beside them', async (t) => {
    const site = await movedSite(t);
    await removeWhole(site, 'drive');
    const drive = site.idsOf('drive');
    const expect = { live: await site.liveNow() };
    await site.done((c) => c.channels.rollback({ site: 'a', to: site.wholeRelease, expect }), 'rollback');
    const plan = await site.plan('drive');
    assert.ok(plan.warnings.some((w) => w.code === 'SOURCE_RETIRED_PAGES_LIVE' && w.message.startsWith('3 page')));

    await site.upstream('git', 2);
    await site.sync('git');
    await succeeded(site.startPreview(), 'preview beside them');
    await succeeded(site.startPublish(site.idsOf('git')), 'publish beside them');
    const live = Object.values(await site.pages('live')).map((entry) => entry.page_id);
    assert.ok(
      drive.every((id) => live.includes(id)),
      'they stay live as they are',
    );
    const now = { live: await site.liveNow() };
    await site.done((c) => c.channels.unpublish({ site: 'a', pages: drive, expect: now }), 'unpublish');
  });
});

describe('beside a local folder', () => {
  useFixturePlugins();

  test('a page with errors is left out of the preview, and that is no difference', async (t) => {
    const site = await movedSite(t, { folder: true, old: ['drive'] });
    const broken = pageText({ id: 'broken', pagePath: '/broken', body: '```component\nname: no-such-block\n```' });
    await writeFile(path.join(site.root, 'a-content', 'broken.md'), broken);
    const answer = await removeWhole(site, 'drive');
    assert.deepEqual([answer.next, answer.preview.problem], ['wait', null]);
    const paths = Object.keys(await site.pages('preview'));
    assert.ok(paths.includes('/') && !paths.includes('/broken'));
  });
});

/** Who may ask for it: an admin of the site's organisation. */
describe('grants', () => {
  useFixturePlugins();

  test('another organisation, no grant and a developer are refused', async (t) => {
    const site = await removalSite(t);
    const as = (org, role) => ({
      principal: `account:${org}-${role}`,
      installation: false,
      memberships: [{ org, role, live: true, sites: null }],
    });
    const refusedFor = (grant) =>
      site.core(async (_owner, runtime) => {
        const { sources } = createCaller(runtime, { grant });
        const input = { site: 'a', source: 'drive' };
        const plan = await failureOf(sources.removePlan(input));
        const removal = await failureOf(
          sources.remove({ ...input, expect: { revision: '1', preview: null, repair: [] } }),
        );
        return [plan.code, removal.code];
      });
    assert.deepEqual(await refusedFor(as('other', 'admin')), ['FORBIDDEN', 'FORBIDDEN']);
    assert.deepEqual(await refusedFor(as('default', 'developer')), ['ROLE_FORBIDS', 'ROLE_FORBIDS']);
    assert.deepEqual(await refusedFor(null), ['UNAUTHORIZED', 'UNAUTHORIZED']);
  });
});

describe('refused, with a way out, and nothing changed', () => {
  useFixturePlugins();

  async function refusesWith(site, source, code, message) {
    const settings = await site.readSettings();
    const plan = await site.plan(source);
    assert.equal(plan.next, 'blocked');
    assert.ok(
      plan.refusals.some((refusal) => refusal.code === code && message.test(refusal.message)),
      code,
    );
    const failure = await failureOf(site.remove(source, plan.expect));
    assert.match(failure.message, message);
    assert.deepEqual(await site.readSettings(), settings);
    assert.equal(site.sql('SELECT * FROM retired_sources').length, 0);
    return plan;
  }

  test('a page of it is live', async (t) => {
    const site = await movedSite(t, { old: ['docs'] });
    await site.disable('drive');
    const plan = await refusesWith(site, 'drive', 'SOURCE_REMOVE_PAGES_LIVE', /3 page\(s\) of source "drive" are live/);
    const [refusal] = plan.refusals;
    assert.deepEqual(refusal.pages.map((page) => page.id).sort(), site.idsOf('drive'));
    assert.match(refusal.message, /foliwake page unpublish /);
  });

  test('it is enabled; it is not known; the only source; only a local folder would be left', async (t) => {
    const site = await movedSite(t, { old: ['drive'] });
    await refusesWith(site, 'docs', 'SOURCE_REMOVE_ENABLED', /foliwake site set --site a sources\.2\.enabled false/);
    await refusesWith(site, 'nope', 'SOURCE_UNKNOWN', /no such content source/);

    const raw = await site.readSettings();
    const keep = (ids, more = []) => {
      const next = structuredClone(raw);
      next.sites[0].sources = [...more, ...raw.sites[0].sources.filter((source) => ids.includes(source.id))];
      return site.writeSettings(next);
    };
    await keep(['drive']);
    await refusesWith(site, 'drive', 'SOURCE_REMOVE_LAST', /the only source/);
    await keep(['drive'], [{ id: 'content', plugin: 'local-markdown', owns: ['=/'], settings: { root: '.' } }]);
    await refusesWith(site, 'drive', 'SOURCE_ONLY_FOLDER_LEFT', /Only the local folder "content" would be left/);
    await refusesWith(site, 'content', 'SOURCE_WORKING_FOLDER', /is a local folder/);
  });

  test('an operation has not finished', async (t) => {
    const site = await movedSite(t);
    const [row] = site.sql("SELECT operation_id, state FROM operations WHERE kind = 'content_publish'");
    const set = (state) => site.sql('UPDATE operations SET state = ? WHERE operation_id = ?', state, row.operation_id);
    for (const state of ['prepared', 'commit_pending', 'commit_unknown', 'a_state_of_later']) {
      set(state);
      await refusesWith(site, 'drive', 'SOURCE_REMOVE_UNFINISHED', /content_publish.*foliwake operation recover/);
    }
    set(row.state);
    assert.equal((await site.plan('drive')).next, 'remove');
  });

  test('the settings or the preview changed since the plan', async (t) => {
    const site = await movedSite(t);
    const { expect } = await site.plan('drive');
    await succeeded(site.startPreview(), 'another preview');
    assert.equal((await failureOf(site.remove('drive', expect))).code, 'SOURCE_REMOVE_CHANGED');
    const now = (await site.plan('drive')).expect;
    await site.writeSettings({ ...(await site.readSettings()), listeners: { livePort: 8099 } });
    assert.equal((await failureOf(site.remove('drive', now))).code, 'CONFIG_CONFLICT');
    assert.equal(site.sql('SELECT * FROM retired_sources').length, 0);
  });
});
