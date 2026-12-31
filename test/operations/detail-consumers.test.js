// What people do with a site whose old operations lost their lists: a migration, reviewed redirects, the pages that an
// update of the preview would refresh, and the removal of a source. Each is done three times, on whole rows, on rows
// that are all reduced in the middle of the work, and with cleanings by the engine there, and has to come out the same.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import { updatedPages } from '../../dist/admin/release-data-updated.js';
import { openStore } from '../../dist/store/index.js';
import { page } from '../catalog/asset-site.js';
import { mediaSites, newRequest, png } from '../core/media-site.js';
import { cleanupAll, commitCode, dbIn, editFile, helpPage, live, setup, writeContent } from '../publish/helpers.js';
import { workspace } from '../redirects/publisher.js';
import { SITE, movedSite, succeeded, useFixturePlugins } from '../sources/source-removal-site.js';
import { cleanDatabase } from './real-cleaning.js';
import { reduceRows } from './reduced-rows.js';

const T = { timeout: 240_000 };
after(cleanupAll);

const done = (result) => {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
};

/**
 * The answers of `work` with whole rows, after they were compared with those with reduced ones. `least`: how many
 * operations the engine's cleanings reduce at least; the newest releases keep their lists.
 */
async function sameWithout(work, { least = 1 } = {}) {
  const answers = await work(() => {});
  const reduced = await work((dbPath) => {
    const { operations } = reduceRows(dbPath);
    assert.ok(operations > 0, 'some rows lost their lists');
  });
  assert.deepEqual(reduced, answers);
  let removed = 0;
  const cleaned = await work(async (dbPath, id) => {
    removed += (await cleanDatabase(dbPath, id)).operations;
  });
  assert.deepEqual(cleaned, answers);
  assert.ok(removed >= least, `the engine removed the lists of ${removed}`);
  return answers;
}

describe('a migration', T, () => {
  /** A live site, new code that waits in its preview, and an update of one page over that. */
  async function waitingCode(t, reduce) {
    const { ws, store, publisher } = await setup();
    t.after(() => publisher.close());
    await writeContent(ws, 'help.md', helpPage('Help.'));
    done(await publisher.publish({ pages: ['home', 'questions', 'help'] }));
    await editFile(ws, 'styles/styles.css', (text) => `${text}\n/* new design */\n`);
    commitCode(ws, 'new design');
    const { codeRelease } = done(await publisher.prepareCode({ requestedBy: 'test' }));
    done(await publisher.prepareMigration({ codeRelease, requestedBy: 'test' }));
    await reduce(dbIn(ws));
    await writeContent(ws, 'help.md', helpPage('Help for the new design.'));
    const updated = done(await publisher.preview({ pages: ['help'] }));
    await reduce(dbIn(ws));
    return { ws, store, publisher, codeRelease, updated };
  }

  test('the reviewed preview goes live with its code and pages', async (t) => {
    const answers = await sameWithout(async (reduce) => {
      const { store, publisher, codeRelease, updated } = await waitingCode(t, reduce);
      const version = await publisher.previewVersion();
      const committed = done(await publisher.commitMigration({ preview: updated.siteRelease, requestedBy: 'test' }));
      const { ref, sr, cr } = await live(store);
      const bodies = Object.fromEntries(Object.entries(cr.entries).map(([at, entry]) => [at, entry.body]));
      const [purge] = publisher.invalidations(committed.operationId);
      return {
        told: [version.preview_update, version.pages, version.code_release === codeRelease],
        live: [ref.generation, sr.code_release === codeRelease, sr.operation.kind, bodies],
        purged: [purge.all_html, JSON.parse(purge.urls)],
      };
    });
    assert.deepEqual(answers.live.slice(1, 3), [true, 'site_migration']);
    assert.ok(answers.purged[1].includes('/help'));
  });

  test('a live change since the review is refused, and the preview is brought up to date', async (t) => {
    const answers = await sameWithout(async (reduce) => {
      const { ws, store, publisher, updated } = await waitingCode(t, reduce);
      done(await publisher.unpublish({ pages: ['questions'] }));
      await reduce(dbIn(ws));
      const refused = await publisher.commitMigration({ preview: updated.siteRelease, requestedBy: 'test' });
      const again = done(await publisher.preview({}));
      done(await publisher.commitMigration({ preview: again.siteRelease, requestedBy: 'test' }));
      return { code: refused.code, pages: Object.keys((await live(store)).cr.entries).sort() };
    });
    assert.equal(answers.code, 'PUBLISH_SUPERSEDED');
  });
});

describe('reviewed redirects', T, () => {
  const reportOf = ({ redirects }) => redirects ?? null;
  const rulesOf = async (release, channel) => [...((await release(channel)).rules ?? [])];

  test('a table with an omitted row: refused, then published when the omission is confirmed', async (t) => {
    const onlyNewest = { least: 0 }; // one preview and one publication
    const { report, unconfirmed, rules } = await sameWithout(async (reduce) => {
      const { cwd, publisher, table, publish, release } = await workspace(t);
      await table('/old,/new,\n/dead,/missing,\n/gone,,410');
      const preview = await publisher.preview();
      await reduce(dbIn(cwd));
      const unconfirmed = await publish(preview.siteRelease);
      const pages = done(await publish(preview.siteRelease, ['new']));
      await reduce(dbIn(cwd));
      const confirmed = done(await publish(preview.siteRelease, [], { acceptRedirectOmissions: true }));
      return {
        report: reportOf(preview),
        unconfirmed: unconfirmed.code,
        pages: reportOf(pages),
        confirmed: reportOf(confirmed),
        rules: await rulesOf(release),
      };
    }, onlyNewest);
    assert.deepEqual([report.omitted, unconfirmed], [1, 'PUBLISH_BAD_REQUEST']);
    assert.deepEqual(rules.map(([from]) => from).sort(), ['/gone', '/old']);
  });

  test('a preview of one page keeps the review of the one before it; a rejected table changes nothing', async (t) => {
    const { selected, rejected } = await sameWithout(async (reduce) => {
      const { cwd, publisher, page: write, table, publish, release } = await workspace(t);
      done(await publisher.preview());
      await reduce(dbIn(cwd));
      await table('/later,/new,');
      const selected = done(await publisher.preview({ pages: ['new'] }));
      await reduce(dbIn(cwd));
      const published = done(await publish(selected.siteRelease, ['new']));
      const first = await rulesOf(release);
      await table('/a,/b,\n/b,/a,');
      await write('second');
      const rejected = done(await publisher.preview());
      await reduce(dbIn(cwd));
      const combined = done(await publish(rejected.siteRelease, ['second']));
      return {
        selected: [reportOf(selected), reportOf(published), first],
        rejected: [reportOf(rejected), reportOf(combined), await rulesOf(release)],
      };
    });
    assert.deepEqual(
      selected[2].map(([from]) => from),
      ['/old'],
    );
    assert.equal(rejected[1].accepted, false);
    assert.deepEqual(rejected[2], selected[2]);
  });

  test('a migration brings the reviewed table live, and keeps the live one when a row was left out', async (t) => {
    const { committed, omitted } = await sameWithout(async (reduce) => {
      const { cwd, publisher, table, publish, release, prepareCode } = await workspace(t);
      done(await publish(done(await publisher.preview()).siteRelease, ['new']));
      const migrate = async (text, suffix) => {
        await table(text);
        const prepared = await prepareCode(suffix);
        const { siteRelease: preview } = done(await publisher.prepareMigration(prepared));
        await reduce(dbIn(cwd));
        const { sourceRevision } = prepared;
        const result = done(await publisher.commitMigration({ preview, sourceRevision }));
        return { report: reportOf(result), rules: await rulesOf(release) };
      };
      return {
        committed: await migrate('/a,/new,308', 'delivery:\n  csp: strict\n'),
        omitted: await migrate('/b,/new,\n/unknown,/absent,', '# other code\n'),
      };
    });
    assert.deepEqual(
      committed.rules.map(([from]) => from),
      ['/a'],
    );
    assert.deepEqual([omitted.report.accepted, omitted.rules], [false, committed.rules]);
  });
});

describe('the pages that an update of the preview would refresh', T, () => {
  const SOURCE = {
    id: 'content',
    plugin: 'cli-push',
    owns: ['/'],
    settings: { root: './state/a/pushed/content/current' },
  };
  const PICTURE = '![](asset:signals/arm)';

  /** A site with a page `old` that is live and in no source any more; both it and `signs` show an older picture. */
  async function siteWithOlderPicture(t) {
    const media = await mediaSites({ ids: ['a'], sources: [SOURCE] });
    t.after(() => media.close());
    const core = media.operator;
    const finished = async (accepted) => {
      const operation = await core.operations.wait({ site: 'a', id: accepted.id, until: 'commit', timeoutMs: 60_000 });
      assert.equal(operation.state, 'succeeded', JSON.stringify([operation.error, operation.result]));
      return operation.result;
    };
    const push = async (pages) => {
      const encoded = (id, body) => Buffer.from(page(id, body)).toString('base64');
      const files = Object.entries(pages).map(([id, body]) => ({ path: `${id}.md`, data: encoded(id, body) }));
      const selected = (await core.sources.list({ site: 'a' })).sources[0].selected?.snapshot ?? null;
      await finished(await core.sources.push({ site: 'a', source: 'content', files, expect: { selected } }));
    };
    const preview = async (pages = null) => {
      const now = (await core.sites.status({ site: 'a' })).preview?.site_release ?? null;
      return finished(await core.channels.preview({ site: 'a', pages, expect: { preview: now } }));
    };
    const picture = async (g) => media.upload('a', await png(20, 20, { r: 1, g, b: 1 }));
    const created = { site: 'a', request: newRequest(), path: 'signals/arm', file: await picture(1), alt: 'An arm.' };
    const { item } = await core.media.create(created);
    await push({ home: 'Hello.', signs: PICTURE, old: PICTURE });
    const { siteRelease } = await preview();
    const pages = ['home', 'signs', 'old'];
    await finished(await core.channels.publish({ site: 'a', pages, expect: { preview: siteRelease } }));
    await push({ home: 'Hello again.', signs: PICTURE });
    const version = { site: 'a', request: newRequest(), item: `~${item.id}`, rev: item.rev, file: await picture(200) };
    return { media, core, preview, addVersion: () => core.media.addVersion(version) };
  }

  for (const [name, pages] of [
    ['of every page', null],
    ['of selected pages', ['home']],
  ]) {
    test(`over a preview ${name}: the page of the source, not the one that only live has`, async (t) => {
      const { media, core, preview, addVersion } = await siteWithOlderPicture(t);
      await preview();
      if (pages !== null) await preview(pages);
      await addVersion();
      const site = await media.runtime.siteSettings('a');
      const status = await core.sites.status({ site: 'a' });
      const releases = { preview: status.preview.site_release, live: status.live.site_release };
      const offered = () => {
        const time = { signal: new AbortController().signal, endsAt: performance.now() + 10_000 };
        // A runtime of its own keeps no answer from before.
        return updatedPages({ runtime: { ...media.runtime }, site, store: openStore(site.store) }, releases, time);
      };
      assert.deepEqual(await offered(), ['signs']);
      assert.ok((await cleanDatabase(site.dbPath, 'a')).operations >= (pages === null ? 1 : 2));
      assert.deepEqual(await offered(), ['signs'], 'after a cleaning by the engine');
      assert.ok(reduceRows(site.dbPath).operations > 0);
      assert.deepEqual(await offered(), ['signs'], 'when no operation has its lists');
    });
  }
});

describe('the removal of a source', T, () => {
  useFixturePlugins();

  test('planned, taken out, compared with the preview after it, and finished', async (t) => {
    const { steps, pages } = await sameWithout(async (reduce) => {
      const site = await movedSite(t);
      await reduce(site.dbPath, SITE);
      const plan = await site.plan('drive');
      const marked = await site.remove('drive', plan.expect);
      await succeeded(site.startPreview([site.idsOf('git')[0]]), 'a preview of one page');
      await reduce(site.dbPath, SITE);
      const partial = await site.plan('drive');
      await succeeded(site.startPreview(), 'a preview of every page');
      await reduce(site.dbPath, SITE);
      const compared = await site.plan('drive');
      const finished = await site.remove('drive', compared.expect);
      const isMissing = (problem) => typeof problem === 'string';
      return {
        steps: [plan, marked, partial, compared, finished].map(({ next, refusals }) => [next, refusals]),
        problems: [marked, partial, compared].map(({ preview }) => isMissing(preview.problem)),
        planned: plan.pages,
        pages: Object.keys(await site.pages('preview')).sort(),
      };
    });
    assert.deepEqual(steps.map(([next]) => next).slice(0, 3), ['remove', 'preview', 'preview']);
    assert.ok(pages.every((at) => !at.startsWith('/drive/')));
  });
});
