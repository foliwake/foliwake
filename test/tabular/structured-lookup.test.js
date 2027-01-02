// The output form `lookup` (docs/contracts/structured-content.md §3.5, §5.8): what a configuration may say, and the
// records made from the rows of a version, one list for each language and scope.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkCollectionSite, lookupOf, lookupRecords } from '@foliwake/tabular-core';

import { collectionOf, modelOf, placeModel, placesCollection, refused } from './structured-fixtures.js';

const T = { timeout: 30_000 };
const INVALID = 'COLLECTION_CONFIG_INVALID';
const NOT_PUBLIC = 'COLLECTION_NOT_PUBLIC';

const LOOKUP = {
  format: 'lookup',
  target: '/data/recipes',
  fields: ['title', 'hint', 'minutes', 'tags'],
  languages: ['en', 'de', 'en-AU'],
  defaultLanguage: 'en',
};

const recipeModel = (change = (m) => m) =>
  change({
    schema: 'foliwake-model/1',
    key: 'id',
    fields: [
      { name: 'id', type: 'string', public: true },
      { name: 'kitchen', type: 'string', required: true, public: true },
      { name: 'title', type: 'string', required: true, public: true, localized: true },
      { name: 'hint', type: 'markdown', public: true, localized: true },
      { name: 'minutes', type: 'int', public: true },
      { name: 'tags', type: 'json', public: true, acknowledgeSubtree: 'all of tags is public' },
      { name: 'cost', type: 'decimal' },
      { name: 'place', type: 'ref', collection: 'places', public: true },
      { name: 'picture', type: 'file', kinds: ['image'], public: true },
    ],
  });

const recipes = (output = {}, change = (c) => c) =>
  change({
    schema: 'foliwake-collection/1',
    model: 'recipe',
    from: { path: 'data/recipes.json' },
    rows: { acknowledge: 'every row of recipes is public' },
    scope: { field: 'kitchen', page: 'kitchen' },
    outputs: [{ ...LOOKUP, ...output }],
  });

function siteOf(collection = recipes(), model = recipeModel(), others = []) {
  const models = [modelOf(model, 'recipe'), modelOf(placeModel(), 'place')];
  const collections = [collectionOf(collection, 'recipes'), collectionOf(placesCollection(), 'places'), ...others];
  return checkCollectionSite(models, collections);
}

test('a lookup names its address, fields and languages', T, () => {
  const site = siteOf();
  const output = lookupOf(site.collections.get('recipes'));
  assert.equal(output.target, '/data/recipes');
  assert.deepEqual(output.languages, ['en', 'de', 'en-AU']);
  assert.equal(lookupOf(site.collections.get('places')), null);
  const withOutput = (extra) => () => siteOf(recipes(extra));
  refused(withOutput({ target: '/data/recipes.json' }), INVALID, '$.outputs[0].target', /without "\.json"/);
  refused(withOutput({ target: 'data' }), INVALID, '$.outputs[0].target', /a site path/);
  refused(withOutput({ languages: [] }), INVALID, '$.outputs[0].languages', /./);
  refused(withOutput({ languages: ['en', 'en'] }), INVALID, '$.outputs[0].languages', /twice/);
  refused(withOutput({ languages: ['EN'] }), INVALID, '$.outputs[0].languages[0]', /language tag/);
  refused(withOutput({ defaultLanguage: 'fr' }), INVALID, '$.outputs[0].defaultLanguage', /one of "languages"/);
  refused(withOutput({ fields: undefined }), NOT_PUBLIC, '$.outputs[0]', /lists the fields/);
  refused(withOutput({ extra: 1 }), INVALID, '$.outputs[0].extra', /./);
});

test('a lookup needs a key, public fields, a public scope, and no field of type ref or file', T, () => {
  const fields = (...names) => recipes({ fields: names });
  refused(() => siteOf(fields('title', 'cost')), NOT_PUBLIC, '$.outputs[0].fields[1]', /"public": true/);
  refused(() => siteOf(fields('title', 'place')), INVALID, '$.outputs[0].fields[1]', /type ref/);
  refused(() => siteOf(fields('picture')), INVALID, '$.outputs[0].fields[0]', /url field/);
  const privateScope = recipeModel((m) => {
    m.fields[1].public = false;
    return m;
  });
  refused(() => siteOf(recipes(), privateScope), NOT_PUBLIC, '$.outputs[0]', /"kitchen".*must be public/);
  const keyless = recipeModel((m) => ({ ...m, key: undefined }));
  refused(() => siteOf(recipes(), keyless), INVALID, '$.outputs[0]', /a model with a key/);
});

test('a collection has one lookup, and nothing else lies at its addresses', T, () => {
  const two = recipes({}, (c) => ({ ...c, outputs: [...c.outputs, { ...LOOKUP, target: '/data/other' }] }));
  refused(() => siteOf(two), INVALID, '$.outputs', /at most one lookup/);
  const hallsWith = (output) => ({
    ...placesCollection(),
    rows: { acknowledge: 'every row of halls is public' },
    outputs: [output],
  });
  const places = (output) => collectionOf(hallsWith(output), 'halls');
  const json = (target) => places({ format: 'json', target, fields: ['name'] });
  const lookup = (target) => places({ ...LOOKUP, target, fields: ['name'] });
  for (const other of [json('/data/recipes.json'), json('/data/recipes/all.json'), lookup('/data/recipes/more')]) {
    refused(() => siteOf(recipes(), recipeModel(), [other]), INVALID, '$.outputs', /lies at the address of the lookup/);
  }
  refused(() => siteOf(recipes(), recipeModel(), [lookup('/data/recipes')]), INVALID, '$.outputs', /lies at/);
  siteOf(recipes(), recipeModel(), [lookup('/data/recipes-more')]);
});

const row = (id, kitchen, title, more = {}) => ({ id, kitchen, title, hint: null, minutes: null, tags: null, ...more });
const ALL = { en: 'Soup', de: 'Suppe', 'en-AU': 'Soup, mate' };

function recordsOf(rows, output = {}, change = undefined) {
  const site = siteOf(recipes(output, change));
  const collection = site.collections.get('recipes');
  return lookupRecords(site.models.get('recipe'), collection, lookupOf(collection), rows);
}

test('records are sorted by language, scope and key, and have exactly the listed fields', T, () => {
  const rows = [row('2', 'B', ALL), row('10', 'B', ALL, { cost: '9.99' }), row('a', 'A', ALL, { minutes: 5 })];
  const parts = recordsOf(rows);
  assert.deepEqual(
    parts.map(({ language, scope, records }) => [language, scope, records.map((r) => r.key)]),
    ['de', 'en', 'en-AU'].flatMap((language) => [
      [language, 'A', ['a']],
      [language, 'B', ['10', '2']],
    ]),
  );
  assert.deepEqual(parts[0].records[0].fields, { hint: null, minutes: 5, tags: null, title: 'Suppe' });
  assert.ok(!JSON.stringify(parts).includes('9.99'), 'a field nobody listed is nowhere');
  assert.deepEqual(recordsOf([...rows].reverse()), parts, 'the order of the rows changes nothing');
});

test('no text of another language is put in; a required one refuses the lookup and names the place', T, () => {
  const optional = recordsOf([row('1', 'A', ALL, { hint: { en: 'Stir', de: '' } })]);
  assert.deepEqual(
    optional.map((part) => [part.language, part.records[0].fields.hint]),
    [
      ['de', null],
      ['en', 'Stir'],
      ['en-AU', null],
    ],
  );
  const incomplete = [row('1', 'A', ALL), row('7', 'A', { en: 'Secret soup', 'en-AU': '' })];
  assert.throws(
    () => recordsOf(incomplete),
    (error) => {
      assert.equal(error.code, 'LOOKUP_TEXT_MISSING');
      assert.match(error.message, /record "7" of "A": field "title" has no text in "de"/);
      assert.match(error.message, /record "7" of "A": field "title" has no text in "en-AU"/);
      assert.ok(!error.message.includes('Secret'));
      return true;
    },
  );
  const many = Array.from({ length: 30 }, (_, i) => row(`r${i}`, 'A', { en: 'Soup', 'en-AU': 'Soup' }));
  assert.throws(() => recordsOf(many), /; and 10 more\./);
});

test('an empty text is null in every field, as a JSON source writes it; a json field keeps its value', T, () => {
  const fields = ['cook', 'link', 'tags', 'title'];
  const model = recipeModel((m) => {
    m.fields.push({ name: 'cook', type: 'string', public: true }, { name: 'link', type: 'url', public: true });
    return m;
  });
  const site = siteOf(recipes({ fields }), model);
  const collection = site.collections.get('recipes');
  const rows = [row('1', 'A', ALL, { cook: '', link: '', tags: { note: '' } })];
  const [{ records }] = lookupRecords(site.models.get('recipe'), collection, lookupOf(collection), rows);
  assert.deepEqual(records[0].fields, { cook: null, link: null, tags: { note: '' }, title: 'Suppe' });
});

test('without a scope there is one list for a language; a scope must fit an address', T, () => {
  const unscoped = recordsOf([row('1', 'A', ALL)], {}, (c) => ({ ...c, scope: undefined }));
  assert.deepEqual(
    unscoped.map((part) => part.scope),
    [null, null, null],
  );
  assert.throws(() => recordsOf([row('1', 'A/B', ALL)]), { code: 'ROW_INVALID' });
});

test('too many pairs of language and scope are refused before any record is made', T, () => {
  const site = siteOf();
  const collection = site.collections.get('recipes');
  const rows = [row('1', 'A', ALL), row('1', 'B', ALL)];
  const read = (maxFiles) => lookupRecords(site.models.get('recipe'), collection, lookupOf(collection), rows, maxFiles);
  assert.equal(read(6).length, 6);
  assert.throws(() => read(5), { code: 'LOOKUP_REFUSED', message: /are 6 files, and at most 5 are allowed/ });
});
