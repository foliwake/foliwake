// Lookups when something comes between (docs/contracts/releases-delivery.md §3.10): another publisher with the same
// choice or with another one, a write that is sent again, a private change alone, names that objects inherit, an
// address that changes, a value that became a credential, and new code over data that nobody reviewed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HookCrash } from '../../dist/publish/errors.js';

import { done, lookupSite, recipe, RECIPES, recipesCollection, T, withSite } from './lookup-site.js';
import { by, historyOf, preparedCode, previewed, promote, publish, published } from './publishing.js';

/** Runs something once, right before the next live write of the site's own publisher. */
async function interfering(site) {
  const state = { act: async () => {} };
  const beforeCas = async () => {
    const { act } = state;
    state.act = async () => {};
    await act();
  };
  await site.reopen({ hooks: { beforeCas } });
  return state;
}

const newCode = (site, collection, name = 'recipes') =>
  preparedCode(site, { [`collections/${name}.json`]: collection });

const READY = { field: 'note', equals: 'yes' };
const onlyTitles = recipesCollection({ fields: ['title'] });
const noLookup = recipesCollection({}, (c) => ({ ...c, outputs: undefined }));

test(
  'two publishers with the same choice: the second has nothing to do; with another one it is a conflict',
  T,
  withSite({}, async (site) => {
    const state = await interfering(site);
    const other = await site.another();
    try {
      const preview = await previewed(site);
      state.act = async () => done(await publish({ publisher: other }, preview));
      const second = await publish(site, preview);
      assert.equal(second.state, 'noop', JSON.stringify(second));
      const live = await site.json('refs/live.json');
      assert.equal(live.generation, 2, 'one release, not two');

      const mine = await previewed(site, [recipe('soup', 'Mine')]);
      state.act = async () => {
        await site.writeRecipes([recipe('soup', 'Theirs')]);
        const theirs = await other.preview(by);
        done(await publish({ publisher: other }, theirs.siteRelease));
      };
      const late = await publish(site, mine);
      assert.deepEqual([late.state, late.code], ['conflict', 'PUBLISH_CONFLICT'], JSON.stringify(late));
      assert.match(late.message, /Collection "recipes" changed since the request/);
      const { version } = await site.entry('live');
      assert.equal((await site.records(version, 'en')).soup.title, 'Theirs');
    } finally {
      other.close();
    }
  }),
);

/** A publication that dies right before its live write, and the recovery of it by another publisher. */
async function resent(site, preview, between = async () => {}) {
  await site.reopen({ hooks: { beforeCas: () => Promise.reject(new HookCrash('killed')) } });
  await assert.rejects(publish(site, preview), HookCrash);
  await between();
  await site.reopen({});
  return site.publisher.recover();
}

test(
  'a live write that is sent again looks at the stored objects again: whole they go live, else nothing does',
  T,
  withSite({}, async (site) => {
    const { store } = site;
    const before = await site.entry('live');
    const get = store.get.bind(store);
    for (const prefix of ['lookups/history/', 'lookups/versions/', 'lookups/files/']) {
      const preview = await previewed(site, [recipe('soup', `Without ${prefix}`)]);
      await resent(site, preview, async () => {
        store.get = async (key, ...more) => (key.startsWith(prefix) ? { status: 'missing' } : get(key, ...more));
      });
      store.get = get;
      assert.deepEqual(await site.entry('live'), before, `${prefix} is missing`);
    }
    const preview = await previewed(site, RECIPES);
    const reviewed = await site.entry('preview');
    await resent(site, preview);
    const live = await site.entry('live');
    assert.equal(live.version, reviewed.version);
    assert.deepEqual(
      (await historyOf(site)).versions.map((item) => item.version),
      [reviewed.version],
    );
  }),
);

test(
  'a rollback takes back a change that no app sees: code that comes later shows it',
  T,
  withSite({ code: { collection: onlyTitles } }, async (site) => {
    const one = await published(site);
    const { site_release: first } = await site.json('refs/live.json');
    const two = await published(
      site,
      RECIPES.map((row) => ({ ...row, minutes: 99 })),
    );
    assert.equal(two.version, one.version);
    assert.notEqual(two.source, one.source);
    done(await site.publisher.rollback({ ...by, to: first }));
    assert.equal((await site.entry('live')).source, one.source);
    done(await promote(site, await newCode(site, recipesCollection({ fields: ['minutes', 'title'] }))));
    const { version } = await site.entry('live');
    assert.equal((await site.records(version, 'en')).soup.minutes, 10);
  }),
);

test('a collection named "constructor" keeps its history when its output goes', T, async () => {
  const name = 'constructor';
  const rows = { acknowledge: `every row of ${name} is public` };
  const collection = recipesCollection({}, (c) => ({ ...c, rows }));
  const site = await lookupSite({
    code: { collection: null },
    files: { [`collections/${name}.json`]: JSON.stringify(collection) },
  });
  try {
    const preview = await previewed(site);
    done(await publish(site, preview, { collections: [name] }));
    const { history } = await site.entry('live', name);
    assert.ok(history);
    const without = { ...collection, outputs: undefined };
    done(await promote(site, await newCode(site, without, name)));
    assert.ok(Object.hasOwn((await site.release('live')).lookups, name));
    assert.deepEqual(await site.entry('live', name), { target: '/data/recipes', history });
  } finally {
    await site.close();
  }
});

test(
  'a lookup that was live keeps its address; before its first version it may still move',
  T,
  withSite({}, async (site) => {
    done(await promote(site, await newCode(site, recipesCollection({ target: '/data/food' }))));
    const { target, history } = await published(site);
    assert.equal(target, '/data/food');
    const refused = await promote(site, await newCode(site, recipesCollection({ target: '/data/meals' })));
    assert.equal(refused.code, 'LOOKUP_TARGET_CHANGED', JSON.stringify(refused));
    assert.match(refused.message, /was live at \/data\/food, and it keeps that address/);
    assert.equal((await site.entry('live')).history, history);
  }),
);

test('a value that became a credential since the review is not published', T, async () => {
  const secrets = [];
  const site = await lookupSite({ rows: [recipe('soup', 'Test-credential-0123456789')], secrets });
  try {
    const preview = await previewed(site);
    const before = await site.entry('live');
    secrets.push('Test-credential-0123456789');
    const refused = await publish(site, preview);
    assert.equal(refused.code, 'PUBLISH_PREVIEW_CHANGED', JSON.stringify(refused));
    assert.ok(!JSON.stringify(refused).includes(secrets[0]));
    assert.deepEqual(await site.entry('live'), before);
  } finally {
    await site.close();
  }
});

test('a write that is sent again looks for credentials again, as the publication did', T, async () => {
  const text = 'Test-credential-0123456789';
  const secrets = [];
  const site = await lookupSite({ rows: [recipe('soup', text)], secrets });
  try {
    const before = await site.entry('live');
    const { operations } = await resent(site, await previewed(site), async () => secrets.push(text));
    const [refused] = operations;
    assert.deepEqual([refused.state, refused.code], ['failed', 'PUBLISH_LOOKUP_REFUSED'], JSON.stringify(refused));
    assert.ok(!JSON.stringify(refused).includes(text));
    assert.deepEqual(await site.entry('live'), before);
  } finally {
    await site.close();
  }
});

test('a write that another release overtook looks for credentials again before it is made anew', T, async () => {
  const text = 'Test-credential-0123456789';
  const secrets = [];
  const site = await lookupSite({ rows: [recipe('soup', text)], secrets });
  const other = await site.another();
  try {
    const preview = await previewed(site);
    const before = await site.entry('live');
    const { operations } = await resent(site, preview, async () => {
      done(await other.publish({ ...by, pages: ['help'] }));
      secrets.push(text);
    });
    const [refused] = operations;
    assert.deepEqual([refused.state, refused.code], ['failed', 'PUBLISH_LOOKUP_REFUSED'], JSON.stringify(refused));
    assert.ok(!JSON.stringify(refused).includes(text));
    assert.deepEqual(await site.entry('live'), before);
    assert.ok(await site.live('help'), 'the other release stays live');
  } finally {
    other.close();
    await site.close();
  }
});

test(
  'new code goes live with the data of live: an edit waits for its own publication, by a migration too',
  T,
  withSite({}, async (site) => {
    const one = await published(site);
    const codeRelease = await newCode(site, onlyTitles);
    await site.writeRecipes([recipe('soup', 'Edited')]);
    const prepare = (more) => site.publisher.prepareMigration({ ...by, codeRelease, add: ['help'], ...more });
    const commit = ({ siteRelease: preview }, more) => site.publisher.commitMigration({ ...by, preview, ...more });
    const migration = await prepare({ collections: ['recipes'] });
    done(migration);
    done(await commit(migration));
    const live = await site.entry('live');
    assert.equal(live.source, one.source, 'read again and shown, and still not named in the commit');
    assert.deepEqual((await site.version(live.version)).fields, ['title']);
  }),
);

test(
  'a migration over data its code cannot read names the collection, in the preparation and in the commit',
  T,
  withSite({}, async (site) => {
    await published(site);
    const codeRelease = await newCode(
      site,
      recipesCollection({}, (c) => ({ ...c, rows: { when: READY } })),
    );
    await site.writeRecipes([recipe('soup', 'Soup', { note: 'yes' }), recipe('bread', 'Bread')]);
    const names = { collections: ['recipes'] };
    const prepare = (more) => site.publisher.prepareMigration({ ...by, codeRelease, add: ['help'], ...more });
    const refused = await prepare();
    assert.equal(refused.code, 'PUBLISH_COLLECTION_RULES_CHANGED', JSON.stringify(refused));
    assert.match(refused.message, /Name the collection \("recipes"\) to read it again/);

    const early = await prepare(names);
    done(early);
    const commit = (preview, more) => site.publisher.commitMigration({ ...by, preview, ...more });
    const unnamed = await commit(early.siteRelease);
    assert.equal(unnamed.code, 'PUBLISH_COLLECTION_RULES_CHANGED', JSON.stringify(unnamed));
    done(await commit(early.siteRelease, names));
    const { version } = await site.entry('live');
    assert.deepEqual(Object.keys(await site.records(version, 'en')), ['soup']);
    assert.deepEqual((await site.release('live')).operation.collections, ['recipes']);
  }),
);

/** A migration to new code that is prepared right before a publication of the collection lands. */
async function overtaken(site, other, collection, names) {
  const state = await interfering(site);
  const preview = await previewed(site, [recipe('soup', 'Under way')]);
  let prepare;
  let migration;
  state.act = async () => {
    const codeRelease = await newCode({ ...site, publisher: other }, collection);
    prepare = () => other.prepareMigration({ ...by, codeRelease, add: ['help'], ...names });
    migration = await prepare();
    done(migration);
  };
  done(await publish(site, preview));
  const commit = (more) => other.commitMigration({ ...by, preview: migration.siteRelease, ...more });
  return { commit, prepare };
}

test(
  'a publication that lands after a migration was prepared is not undone by it',
  T,
  withSite({}, async (site) => {
    await published(site);
    const other = await site.another();
    try {
      const names = { collections: ['recipes'] };
      const { commit } = await overtaken(site, other, onlyTitles, names);
      const landed = await site.entry('live');
      const refused = await commit(names);
      assert.equal(refused.code, 'PUBLISH_SUPERSEDED', JSON.stringify(refused));
      assert.match(refused.message, /Collection "recipes" was published or withdrawn since/);
      done(await commit());
      assert.equal((await site.entry('live')).source, landed.source, 'the data that is live now, under the new code');
    } finally {
      other.close();
    }
  }),
);

test(
  'a migration that takes the lookup out of the code never takes a later publication out with it',
  T,
  withSite({}, async (site) => {
    await published(site);
    const other = await site.another();
    try {
      const { commit, prepare } = await overtaken(site, other, noLookup);
      const landed = await site.entry('live');
      const refused = await commit();
      assert.equal(refused.code, 'PUBLISH_SUPERSEDED', JSON.stringify(refused));
      assert.match(refused.message, /Collection "recipes" was published or withdrawn since/);
      assert.deepEqual(await site.entry('live'), landed);

      const again = await prepare();
      done(again);
      done(await other.commitMigration({ ...by, preview: again.siteRelease }));
      assert.deepEqual(await site.entry('live'), { target: '/data/recipes', history: landed.history });
    } finally {
      other.close();
    }
  }),
);

test(
  'a migration preview shows the data of live under the new code; new data only for a collection it names',
  T,
  withSite({}, async (site) => {
    const live = await published(site);
    const codeRelease = await newCode(site, onlyTitles);
    const migrate = (more = {}) => site.publisher.prepareMigration({ ...by, codeRelease, add: ['help'], ...more });
    const renew = { collections: ['recipes'] };
    await site.writeRecipes([recipe('soup', 'Edited since')]);
    done(await migrate());
    const shown = await site.entry('preview');
    assert.equal(shown.source, live.source, 'an edit of the table is not taken along');
    assert.deepEqual((await site.version(shown.version)).fields, ['title']);
    done(await migrate(renew));
    const named = await site.entry('preview');
    assert.deepEqual(await site.records(named.version, 'en'), { soup: { title: 'Edited since' } });
    await site.writeRecipes([recipe('soup', 'Soup', { title: { en: 'Only English' } })]);
    assert.equal((await migrate(renew)).code, 'PUBLISH_LOOKUP_REFUSED');
    assert.deepEqual(await site.entry('preview'), named);
  }),
);
