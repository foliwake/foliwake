// The lookups of a preview (docs/contracts/releases-delivery.md §3.10): which preview derives one, which keeps one,
// what is refused and how it is told, and that nothing private and no other language gets into what is stored.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { statusLines } from '../../dist/cli/render/collection-status.js';
import { collectionStatus } from '../../dist/collections/status.js';

import {
  assertNothingPrivate,
  done,
  lookupSite,
  PRIVATE_TEXT,
  recipe,
  recipeModel,
  RECIPES,
  recipesCollection,
  T,
  withSite,
} from './lookup-site.js';

const preview = (site, request = {}) => site.publisher.preview({ requestedBy: 'test', ...request });

const isPut = ([op, key]) => op === 'putCreateOnly' && /^(lookups|collections)\//.test(key);

test(
  'a full preview derives the lookup: its version, files and source are stored, and nothing private',
  T,
  withSite({}, async (site) => {
    done(await preview(site));
    const entry = await site.entry('preview');
    assert.equal(entry.target, '/data/recipes');
    assert.match(entry.source, /^cv_[0-9a-f]{64}$/);
    assert.ok(!('history' in entry), 'a preview has no history');
    const version = await site.version(entry.version);
    assert.deepEqual(version.fields, ['hint', 'minutes', 'tags', 'title']);
    assert.deepEqual(
      version.files.map(({ language, scope, count }) => [language, scope, count]),
      [
        ['de', 'home', 2],
        ['de', 'inn', 1],
        ['en', 'home', 2],
        ['en', 'inn', 1],
      ],
    );
    const german = await site.records(entry.version, 'de');
    assert.deepEqual(Object.keys(german), ['bread', 'soup']);
    assert.deepEqual(german.soup, { hint: null, minutes: 10, tags: ['warm', 'quick'], title: 'Soup (de)' });
    await assertNothingPrivate(site);
    assert.deepEqual(await site.entry('live'), { target: '/data/recipes' }, 'live is as it was');
  }),
);

test(
  'an equal collection keeps its version and writes nothing; a private change changes the source alone',
  T,
  withSite({}, async (site) => {
    done(await preview(site));
    const first = await site.entry('preview');
    site.store.log.length = 0;
    done(await preview(site));
    assert.deepEqual(await site.entry('preview'), first);
    assert.deepEqual(site.store.log.filter(isPut), []);
    const changed = RECIPES.map((row) => ({ ...row, note: 'other' }));
    await site.writeRecipes(changed);
    done(await preview(site));
    const second = await site.entry('preview');
    assert.notEqual(second.source, first.source);
    assert.equal(second.version, first.version);
    await site.writeRecipes([...changed].reverse());
    done(await preview(site));
    assert.equal((await site.entry('preview')).version, first.version, 'the order of rows is not public');
  }),
);

test(
  'a preview of some pages keeps the lookup; a named collection renews it, with pages or alone',
  T,
  withSite({}, async (site) => {
    done(await preview(site));
    const first = await site.entry('preview');
    await site.writeRecipes([recipe('soup', 'Hot soup')]);
    done(await preview(site, { pages: ['help'] }));
    assert.deepEqual(await site.entry('preview'), first);
    done(await preview(site, { collections: ['recipes'] }));
    const second = await site.entry('preview');
    assert.notEqual(second.version, first.version);
    const { operation } = await site.release('preview');
    assert.deepEqual(operation.pages, []);
    await site.writeRecipes([recipe('soup', 'Cold soup')]);
    done(await preview(site, { pages: ['help'], collections: ['recipes'] }));
    const third = await site.entry('preview');
    assert.equal((await site.records(third.version, 'en')).soup.title, 'Cold soup');
  }),
);

const INCOMPLETE = [recipe('soup', 'Soup'), { ...recipe('bread', 'Bread'), title: { en: 'Bread' } }];

test(
  'a lookup that cannot be built: a full preview goes on and says why, a named one is refused',
  T,
  withSite({ rows: INCOMPLETE }, async (site) => {
    const result = await preview(site);
    done(result);
    assert.match(result.message, /"recipes" was not renewed \(LOOKUP_TEXT_MISSING\): record "bread" of "home"/);
    assert.match(result.message, /field "title" has no text in "de"/);
    assert.deepEqual(await site.entry('preview'), { target: '/data/recipes' });
    const before = await site.release('preview');
    const refused = await preview(site, { collections: ['recipes'] });
    assert.equal(refused.state, 'failed');
    assert.equal(refused.code, 'PUBLISH_LOOKUP_REFUSED');
    assert.match(refused.message, /LOOKUP_TEXT_MISSING/);
    assert.deepEqual(await site.release('preview'), before);
    await site.writeRecipes(RECIPES);
    done(await preview(site));
    await site.writeRecipes(INCOMPLETE);
    done(await preview(site, { pages: ['help'] }));
    assert.ok((await site.entry('preview')).version, 'an update of some pages keeps what the preview had');
  }),
);

test(
  'a name without a lookup is refused, and so is a request that is not a list',
  T,
  withSite({}, async (site) => {
    for (const collections of [['events'], ['nothing']]) {
      const refused = await preview(site, { collections });
      assert.equal(refused.code, 'PUBLISH_BAD_REQUEST');
      assert.match(refused.message, /has no collection ".*" with the output "lookup"/);
    }
    assert.equal((await preview(site, { collections: 'recipes' })).code, 'PUBLISH_BAD_REQUEST');
  }),
);

test('a credential in a public field keeps the lookup out, and no answer repeats it', T, async () => {
  const secret = 'test-credential-0123456789';
  const rows = [recipe('soup', 'Soup', { hint: { en: `Use ${secret}` } })];
  const site = await lookupSite({ rows, secrets: [secret] });
  try {
    const result = await preview(site);
    assert.match(result.message, /COLLECTION_SECRET/);
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.deepEqual(await site.stored(), []);
  } finally {
    await site.close();
  }
});

const SETTINGS = { 'site.yaml': 'version: 1\nreaders:\n  right: club.read\n' };

test('on a site with `readers` a marked text keeps the lookup out', T, async () => {
  const rows = [recipe('soup', 'Soup', { hint: { en: '{access=club.read}\n\nA secret step' } })];
  const site = await lookupSite({ rows, files: SETTINGS, options: { settingsDelivery: async () => null } });
  try {
    const result = await preview(site);
    assert.match(result.message, /ACCESS_UNSUPPORTED/);
    assert.ok(!result.message.includes('secret step') && !result.message.includes(PRIVATE_TEXT));
    assert.deepEqual(await site.stored(), []);
  } finally {
    await site.close();
  }
});

test(
  'a collection without a lookup leaves the record of a preview as it was, and its files unread by this',
  T,
  withSite({ code: { collection: recipesCollection({}, (c) => ({ ...c, outputs: undefined })) } }, async (site) => {
    done(await preview(site));
    assert.ok(!('lookups' in (await site.release('preview'))));
    assert.deepEqual(await site.stored(), []);
  }),
);

test(
  'collection status tells what waits: records by key and scope, and whether anything public changes',
  T,
  withSite({}, async (site) => {
    done(await preview(site));
    const status = await collectionStatus(null, site.store, 'preview');
    const { lookups } = status;
    const printed = statusLines(status).join('\n');
    assert.match(
      printed,
      /recipes: \/data\/recipes\.json, cp_[0-9a-f]{64}\n.*\n {6}3 added: home\/bread, home\/soup, inn\/10/,
    );
    assert.equal(lookups.current.recipes.version, (await site.entry('preview')).version);
    const [change, ...more] = lookups.changes;
    assert.equal(more.length, 0);
    assert.deepEqual(
      [change.name, change.target, change.live, change.isPublic],
      ['recipes', '/data/recipes', null, true],
    );
    const ids = [
      { scope: 'home', key: 'bread' },
      { scope: 'home', key: 'soup' },
      { scope: 'inn', key: '10' },
    ];
    assert.deepEqual([change.added, change.removed, change.changed], [ids, [], []]);
    const live = await collectionStatus(null, site.store, 'live');
    assert.deepEqual(live.lookups, { current: { recipes: { target: '/data/recipes' } }, changes: [] });
  }),
);

/** Runs something once, right before the next write of a reference. */
function interfering() {
  const state = { act: async () => {} };
  const beforeCas = async () => {
    const { act } = state;
    state.act = async () => {};
    await act();
  };
  return { state, hooks: { beforeCas } };
}

const renew = { collections: ['recipes'] };

test(
  'two publishers renew one collection: the same version is no conflict, another one keeps the first',
  T,
  withSite({}, async (site) => {
    done(await preview(site));
    const other = await site.another();
    const { state, hooks } = interfering();
    try {
      await site.reopen({ hooks });
      await site.writeRecipes([recipe('soup', 'Both')]);
      state.act = async () => done(await other.preview({ requestedBy: 'test', ...renew }));
      done(await preview(site, renew));
      const both = await site.entry('preview');
      assert.equal((await site.records(both.version, 'en')).soup.title, 'Both');

      await site.writeRecipes([recipe('soup', 'Mine')]);
      state.act = async () => {
        await site.writeRecipes([recipe('soup', 'Theirs')]);
        done(await other.preview({ requestedBy: 'test', ...renew }));
      };
      const late = await preview(site, renew);
      assert.deepEqual([late.state, late.code], ['conflict', 'PUBLISH_CONFLICT'], JSON.stringify(late));
      assert.match(late.message, /Collection "recipes" changed in the preview/);
      const { version } = await site.entry('preview');
      assert.equal((await site.records(version, 'en')).soup.title, 'Theirs');
    } finally {
      other.close();
    }
  }),
);

test(
  'live code that changes meanwhile makes the version again: no field it leaves out is in the preview',
  T,
  withSite({}, async (site) => {
    done(await preview(site));
    const other = await site.another();
    const { state, hooks } = interfering();
    try {
      await site.reopen({ hooks });
      await site.writeRecipes([recipe('soup', 'Renewed')]);
      state.act = async () => {
        await site.workspace.write(
          'collections/recipes.json',
          JSON.stringify(recipesCollection({ fields: ['title'] })),
        );
        await site.workspace.commit('fewer fields');
        const prepared = await other.prepareCode({ requestedBy: 'test' });
        done(await other.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' }));
        done(await other.preview({ requestedBy: 'test', pages: ['about'] }));
      };
      done(await preview(site, renew));
      const { version } = await site.entry('preview');
      assert.deepEqual((await site.version(version)).fields, ['title']);
      assert.deepEqual(await site.records(version, 'en'), { soup: { title: 'Renewed' } });
      const { code_release: live } = await site.release('live');
      assert.equal((await site.release('preview')).code_release, live);
    } finally {
      other.close();
    }
  }),
);

test(
  'a collection that lost its lookup meanwhile: the update that names it is refused, never saved without it',
  T,
  withSite({}, async (site) => {
    const other = await site.another();
    const { state, hooks } = interfering();
    try {
      await site.reopen({ hooks });
      done(await preview(site, { pages: ['help'] }));
      state.act = async () => {
        const without = recipesCollection({}, (c) => ({ ...c, outputs: undefined }));
        await site.workspace.write('collections/recipes.json', JSON.stringify(without));
        await site.workspace.commit('no lookup');
        const prepared = await other.prepareCode({ requestedBy: 'test' });
        done(await other.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' }));
        done(await other.preview({ requestedBy: 'test', pages: ['about'] }));
      };
      const refused = await preview(site, renew);
      assert.deepEqual([refused.state, refused.code], ['failed', 'PUBLISH_BAD_REQUEST'], JSON.stringify(refused));
      assert.match(refused.message, /has no collection "recipes" with the output "lookup"/);
      assert.deepEqual((await site.release('preview')).operation.pages, ['about']);
    } finally {
      other.close();
    }
  }),
);
