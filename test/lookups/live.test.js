// Lookups on live (docs/contracts/releases-delivery.md §3.10): publishing a collection with pages or alone, what other
// operations carry over, and the history that says what was live.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HookCrash } from '../../dist/publish/errors.js';
import { liveLookupSteps, lookupScope } from '../../dist/publish/live-lookups.js';

import { assertNothingPrivate, done, recipe, RECIPES, recipesCollection, T, withSite } from './lookup-site.js';

const by = { requestedBy: 'test' };

/** A full preview of the given rows; its release ID. */
async function previewed(site, rows = null) {
  if (rows !== null) await site.writeRecipes(rows);
  const result = await site.publisher.preview(by);
  done(result);
  return result.siteRelease;
}

const publish = (site, preview, more = {}) =>
  site.publisher.publish({ ...by, pages: [], collections: ['recipes'], expect: { preview }, ...more });

/** Publishes the lookup of the rows; its entry on live. */
async function published(site, rows = null) {
  done(await publish(site, await previewed(site, rows)));
  return site.entry('live');
}

const history = async (site) => {
  const { history: digest } = await site.entry('live');
  return site.json(`lookups/history/sha256/${digest.slice('sha256:'.length)}`);
};
const versionsOf = async (site) => (await history(site)).versions.map((item) => item.version);

async function newCode(site, { collection = recipesCollection(), model } = {}, message = 'new code') {
  const { workspace, publisher } = site;
  if (collection !== null) await workspace.write('collections/recipes.json', JSON.stringify(collection));
  if (model) await workspace.write('models/recipe.json', JSON.stringify(model));
  await workspace.commit(message);
  const prepared = await publisher.prepareCode(by);
  done(prepared);
  return prepared.codeRelease;
}

test(
  'the first release says that nothing is published; a collection goes live as reviewed, and no page is rendered',
  T,
  withSite({}, async (site) => {
    assert.deepEqual(await site.entry('live'), { target: '/data/recipes' });
    const preview = await previewed(site);
    const reviewed = await site.entry('preview');
    await site.writeRecipes([recipe('soup', 'Written later')]);
    const before = await site.release('live');
    done(await publish(site, preview));
    const live = await site.release('live');
    const { history: digest, ...entry } = live.lookups.recipes;
    assert.deepEqual(entry, reviewed, 'the later rows were never read');
    assert.match(digest, /^sha256:/);
    assert.equal(live.content_release, before.content_release);
    assert.deepEqual(live.operation.collections, ['recipes']);
    const { collection, versions, withdrawn } = await history(site);
    assert.deepEqual([collection, versions.map((v) => v.version), withdrawn], ['recipes', [reviewed.version], []]);
    await assertNothingPrivate(site);
    const again = await publish(site, preview);
    assert.equal(again.state, 'noop', JSON.stringify(again));
  }),
);

test(
  'pages and a collection go live in one release; pages alone carry the lookup over',
  T,
  withSite({}, async (site) => {
    const preview = await previewed(site);
    done(await publish(site, preview, { pages: ['help'] }));
    const first = await site.release('live');
    assert.deepEqual(first.operation.pages, ['help']);
    assert.ok(first.lookups.recipes.version && (await site.live('help')));
    const next = await previewed(site, [recipe('soup', 'New soup')]);
    done(await site.publisher.publish({ ...by, pages: ['about'], expect: { preview: next } }));
    assert.deepEqual((await site.release('live')).lookups, first.lookups);
    done(await site.publisher.unpublish({ ...by, pages: ['about'] }));
    assert.deepEqual((await site.release('live')).lookups, first.lookups);
  }),
);

test(
  'without a reviewed preview, or for a name without a lookup, nothing is published',
  T,
  withSite({}, async (site) => {
    const preview = await previewed(site);
    const live = await site.release('live');
    assert.equal((await publish(site, preview, { expect: null })).code, 'PUBLISH_BAD_REQUEST');
    assert.equal((await publish(site, preview, { collections: ['events'] })).code, 'PUBLISH_BAD_REQUEST');
    assert.equal((await publish(site, preview, { collections: [] })).code, 'PUBLISH_BAD_REQUEST');
    assert.deepEqual(await site.release('live'), live);
  }),
);

test(
  'a full rollback takes the lookup back and keeps every version in the history, also the later ones',
  T,
  withSite({}, async (site) => {
    const one = await published(site);
    const { site_release: first } = await site.json('refs/live.json');
    const two = await published(site, [recipe('soup', 'Second')]);
    done(await site.publisher.rollback({ ...by, to: first }));
    const back = await site.entry('live');
    assert.equal(back.version, one.version);
    assert.deepEqual(await versionsOf(site), [one.version, two.version]);
    const three = await published(site, [recipe('soup', 'Third')]);
    assert.deepEqual(await versionsOf(site), [one.version, two.version, three.version]);
    done(await site.publisher.rollback({ ...by, to: first }));
  }),
);

test(
  'new code projects the source again; an output taken out keeps its history; another address is taken',
  T,
  withSite({}, async (site) => {
    const one = await published(site);
    const fewer = await newCode(site, { collection: recipesCollection({ fields: ['title'], target: '/data/food' }) });
    done(await site.publisher.promoteCode({ ...by, codeRelease: fewer }));
    const two = await site.entry('live');
    assert.equal(two.target, '/data/food');
    assert.equal(two.source, one.source);
    assert.deepEqual((await site.version(two.version)).fields, ['title']);
    assert.deepEqual(await versionsOf(site), [one.version, two.version]);
    const without = await newCode(site, { collection: recipesCollection({}, (c) => ({ ...c, outputs: undefined })) });
    done(await site.publisher.promoteCode({ ...by, codeRelease: without }));
    assert.deepEqual(await site.entry('live'), { target: '/data/food', history: two.history });
    const events = {
      schema: 'foliwake-collection/1',
      model: 'event',
      from: { path: 'data/events.json' },
      rows: { acknowledge: 'every row of events is public' },
      outputs: [
        { format: 'lookup', target: '/data/food', fields: ['title'], languages: ['en'], defaultLanguage: 'en' },
      ],
    };
    await site.workspace.write('collections/events.json', JSON.stringify(events));
    const taken = await newCode(site, { collection: null }, 'taken');
    const refused = await site.publisher.promoteCode({ ...by, codeRelease: taken });
    assert.equal(refused.code, 'LOOKUP_TARGET_TAKEN', JSON.stringify(refused));
    assert.deepEqual(await site.entry('live'), { target: '/data/food', history: two.history });
  }),
);

test(
  'code that cannot read the live source is refused; a migration reads it again; a code rollback is never stopped',
  T,
  withSite({}, async (site) => {
    const one = await published(site);
    const oldCode = (await site.release('live')).code_release;
    const ready = recipesCollection({}, (c) => ({ ...c, rows: { when: { field: 'note', equals: 'yes' } } }));
    await site.writeRecipes([recipe('soup', 'Soup', { note: 'yes' }), recipe('bread', 'Bread')]);
    const code = await newCode(site, { collection: ready });
    const refused = await site.publisher.promoteCode({ ...by, codeRelease: code });
    assert.equal(refused.code, 'PUBLISH_COLLECTION_RULES_CHANGED', JSON.stringify(refused));
    const migration = await site.publisher.prepareMigration({ ...by, codeRelease: code, add: ['help'] });
    done(migration);
    done(await site.publisher.commitMigration({ ...by, preview: migration.siteRelease }));
    const two = await site.entry('live');
    assert.deepEqual(Object.keys(await site.records(two.version, 'en')), ['soup']);
    const back = await site.publisher.rollbackCode({ ...by, to: oldCode });
    done(back);
    assert.match(back.message, /cannot be made from its live version by this code/);
    assert.equal((await site.entry('live')).version, one.version);
    assert.deepEqual(await versionsOf(site), [one.version, two.version]);
  }),
);

test(
  'two publishers: the other collection version is a conflict, the same one is satisfied, pages are not in the way',
  T,
  withSite({}, async (site) => {
    const preview = await previewed(site);
    const other = await site.another();
    try {
      let interfere = () => other.publish({ ...by, pages: ['about'] });
      const hooks = { beforeCas: async () => (await interfere(), (interfere = async () => {})) };
      await site.reopen({ hooks });
      done(await publish(site, preview));
      const live = await site.release('live');
      assert.ok(live.lookups.recipes.version && (await site.live('about')), 'rebased onto the other publication');

      const next = await previewed(site, [recipe('soup', 'Mine')]);
      interfere = async () => {
        await site.writeRecipes([recipe('soup', 'Theirs')]);
        // The other machine publishes another version of the collection, reviewed in its own preview.
        const theirs = await other.preview(by);
        done(
          await other.publish({ ...by, pages: [], collections: ['recipes'], expect: { preview: theirs.siteRelease } }),
        );
      };
      const lost = await publish(site, next);
      assert.ok(['conflict', 'failed'].includes(lost.state), JSON.stringify(lost));
      const { version } = await site.entry('live');
      assert.equal((await site.records(version, 'en')).soup.title, 'Theirs');
    } finally {
      other.close();
    }
  }),
);

/** A publisher that dies at a hook; afterwards another one over the same state recovers. */
async function killedAt(site, hook) {
  const preview = await previewed(site);
  await site.reopen({ hooks: { [hook]: () => Promise.reject(new HookCrash('killed')) } });
  await publish(site, preview).catch(() => {});
  await site.reopen({});
  return site.publisher.recover();
}

test(
  'a kill before the live write publishes nothing or all of it; after it the version is live and in the history',
  T,
  withSite({}, async (site) => {
    await killedAt(site, 'afterPrepared');
    const reviewed = await site.entry('preview');
    const untouched = await site.entry('live');
    assert.deepEqual(untouched, { target: '/data/recipes' }, 'prepared and lost: the version was never live');
    await killedAt(site, 'afterCas');
    assert.equal((await site.entry('live')).version, reviewed.version);
    assert.deepEqual(await versionsOf(site), [reviewed.version]);
  }),
);

test(
  'a file that is gone before the live write stops the publication',
  T,
  withSite({}, async (site) => {
    const preview = await previewed(site);
    const { store } = site;
    const get = store.get.bind(store);
    store.get = async (key) => (key.startsWith('lookups/files/') ? { status: 'missing' } : get(key));
    const refused = await publish(site, preview);
    store.get = get;
    assert.equal(refused.code, 'PUBLISH_LOOKUP_DAMAGED', JSON.stringify(refused));
    assert.deepEqual(await site.entry('live'), { target: '/data/recipes' });
  }),
);

test(
  'only the address of the current version is purged, and only when the version changes',
  T,
  withSite({}, async (site) => {
    const first = await publish(site, await previewed(site));
    done(first);
    const privateOnly = RECIPES.map((row) => ({ ...row, note: 'changed' }));
    const second = await publish(site, await previewed(site, privateOnly));
    done(second);
    const releases = [first, second].map(({ siteRelease }) => site.json(`site-releases/${siteRelease}.json`));
    const [one, two] = await Promise.all(releases);
    assert.deepEqual(lookupScope({}, one), ['/data/recipes.json']);
    assert.deepEqual(lookupScope(one, two), []);
    assert.notEqual(one.lookups.recipes.source, two.lookups.recipes.source);
  }),
);

/** New code with fewer fields, waiting in the preview as a migration. */
async function waitingCode(site) {
  const code = await newCode(site, { collection: recipesCollection({ fields: ['title'] }) });
  const migration = await site.publisher.prepareMigration({ ...by, codeRelease: code, add: ['help'] });
  done(migration);
  return migration.siteRelease;
}

test(
  'while new code waits, a collection goes live only when live code makes the reviewed version of it',
  T,
  withSite({}, async (site) => {
    const waiting = await waitingCode(site);
    const refused = await publish(site, waiting);
    assert.equal(refused.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.match(refused.message, /Live code makes another lookup of "recipes"/);
  }),
);

test(
  'a migration publishes the reviewed version, and is refused when the collection was published meanwhile',
  T,
  withSite({}, async (site) => {
    await published(site);
    const waiting = await waitingCode(site);
    const reviewed = await site.entry('preview');
    done(await site.publisher.commitMigration({ ...by, preview: waiting }));
    const live = await site.entry('live');
    assert.equal(live.version, reviewed.version);
    assert.equal((await versionsOf(site)).length, 2);

    const records = {
      'preview/site-releases/sr_p.json': { live_site_release: 'sr_l', lookups: { recipes: reviewed } },
      'site-releases/sr_l.json': { lookups: { recipes: live } },
    };
    const core = { store: site.store, ts: () => new Date().toISOString(), readRecord: async (_, key) => records[key] };
    const steps = { lookupsOfCode: null, lookupOfSource: null, forEachBounded: null };
    const { liveLookups } = liveLookupSteps(core, steps);
    const intent = { kind: 'site_migration', migration: { preview: 'sr_p' }, invalidation: { urls: [] } };
    const now = { lookups: { recipes: { ...live, source: `cv_${'1'.repeat(64)}` } } };
    await assert.rejects(liveLookups(intent, { code_release: 'cd_x' }, now), { code: 'PUBLISH_SUPERSEDED' });
    const same = { code_release: 'cd_x' };
    await liveLookups(intent, same, { lookups: { recipes: live } });
    assert.deepEqual(same.lookups.recipes, live);
  }),
);
