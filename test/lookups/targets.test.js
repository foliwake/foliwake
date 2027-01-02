// The address of a lookup over time (docs/contracts/releases-delivery.md §3.10): a preview refuses what live refuses,
// older code goes on with live's address, and the address of a past lookup stays its own.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { done, LOOKUP, recipesCollection, T, withSite } from './lookup-site.js';
import { by, preparedCode, previewed, promote, publish, published } from './publishing.js';

const RECIPES_FILE = 'collections/recipes.json';
const noLookup = recipesCollection({}, (c) => ({ ...c, outputs: undefined }));
const movedTo = (target) => ({ [RECIPES_FILE]: recipesCollection({ target }) });

/** What each operation that brings or shows new code says of it. */
async function answersTo(site, codeRelease) {
  return [
    await site.publisher.preview({ ...by, compilationCode: codeRelease }),
    await site.publisher.prepareMigration({ ...by, codeRelease, add: ['help'] }),
    await promote(site, codeRelease),
  ];
}

test(
  'code that moves a live lookup is refused by its preview and its migration, as by its release',
  T,
  withSite({}, async (site) => {
    await published(site);
    const before = [await site.release('live'), await site.release('preview')];
    const moved = await preparedCode(site, movedTo('/data/food'));
    for (const answer of await answersTo(site, moved)) {
      assert.equal(answer.code, 'LOOKUP_TARGET_CHANGED', JSON.stringify(answer));
      assert.match(answer.message, /was live at \/data\/recipes, and it keeps that address/);
    }
    assert.deepEqual([await site.release('live'), await site.release('preview')], before);
  }),
);

test(
  'after a rollback to code with another address, pages go on, and the collection says which address to write',
  T,
  withSite({}, async (site) => {
    const { code_release: first } = await site.release('live');
    done(await promote(site, await preparedCode(site, movedTo('/data/food'))));
    const live = await published(site);
    done(await site.publisher.rollbackCode({ ...by, to: first }));
    assert.deepEqual(await site.entry('live'), live);

    const preview = await previewed(site);
    assert.equal((await site.entry('preview')).target, '/data/food', 'where live answers it');
    done(await site.publisher.publish({ ...by, pages: ['help'], expect: { preview } }));
    const named = await site.publisher.preview({ ...by, pages: [], collections: ['recipes'] });
    for (const refused of [named, await publish(site, preview)]) {
      assert.equal(refused.code, 'LOOKUP_TARGET_CHANGED', JSON.stringify(refused));
      assert.match(refused.message, /was live at \/data\/food.*Give "target" that value again/);
    }
  }),
);

const indexAt = (target) =>
  `version: 1\nindices:\n  all:\n    include: ["/**"]\n    target: ${target}\n    properties: [title]\n`;
const eventsWith = (output) => ({
  schema: 'foliwake-collection/1',
  model: 'recipe',
  from: { path: 'data/recipes.json' },
  rows: { acknowledge: 'every row of events is public' },
  outputs: [output],
});

test(
  'the address of a past lookup is refused to an index, a JSON output and another lookup',
  T,
  withSite({}, async (site) => {
    const { history } = await published(site);
    done(await promote(site, await preparedCode(site, { [RECIPES_FILE]: noLookup })));
    await previewed(site);
    assert.deepEqual(await site.entry('preview'), { target: '/data/recipes' }, 'its address, for the preview host');
    const before = [await site.release('live'), await site.release('preview')];
    const EVENTS_FILE = 'collections/events.json';
    const json = { format: 'json', target: '/data/recipes/all.json', fields: ['title'] };
    const taking = {
      'an index at its summary': { 'query.yaml': indexAt('/data/recipes.json') },
      'an index below it': { 'query.yaml': indexAt('/data/recipes/all.json') },
      'a JSON output': { 'query.yaml': indexAt('/data/free.json'), [EVENTS_FILE]: eventsWith(json) },
      'another lookup': { [EVENTS_FILE]: eventsWith({ ...LOOKUP, target: '/data/recipes/more' }) },
    };
    for (const [what, files] of Object.entries(taking)) {
      for (const answer of await answersTo(site, await preparedCode(site, files))) {
        assert.equal(answer.code, 'LOOKUP_TARGET_TAKEN', `${what}: ${JSON.stringify(answer)}`);
        assert.match(answer.message, /\/data\/recipes/);
      }
    }
    assert.deepEqual([await site.release('live'), await site.release('preview')], before);
    assert.deepEqual(await site.entry('live'), { target: '/data/recipes', history });
  }),
);

test(
  'a rollback to code whose index had the address is not stopped, and its pages go on',
  T,
  withSite({ code: { collection: null }, files: { 'query.yaml': indexAt('/data/recipes.json') } }, async (site) => {
    const { code_release: first } = await site.release('live');
    const files = { 'query.yaml': indexAt('/data/free.json'), [RECIPES_FILE]: recipesCollection() };
    done(await promote(site, await preparedCode(site, files)));
    const { history } = await published(site);
    done(await site.publisher.rollbackCode({ ...by, to: first }));
    assert.deepEqual(await site.entry('live'), { target: '/data/recipes', history });
    const preview = await previewed(site);
    done(await site.publisher.publish({ ...by, pages: ['help'], expect: { preview } }));
  }),
);
