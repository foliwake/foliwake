// The values of records read from documents: lists and nested objects of the front matter keep their order, and a
// required localized field has a text in every language the documents have.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkCollectionSite,
  columnRequests,
  derive,
  parseCollection,
  parseModel,
  project,
  readTable,
} from '@foliwake/tabular-core';

import { documentTable } from '../../dist/collections/document-snapshot.js';
import { codeOf, done, entitySite, previewed, T } from './entity-site.js';

const subtree = (name) => ({ acknowledgeSubtree: `all of ${name} is public` });
const RECIPE = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', required: true, public: true, localized: true },
    { name: 'tip', type: 'string', public: true, localized: true },
    { name: 'labels', type: 'json', public: true, ...subtree('labels') },
    { name: 'steps', type: 'json', public: true, ...subtree('steps') },
  ],
  display: { label: 'title' },
};
const CONFIG = {
  schema: 'foliwake-collection/1',
  model: 'event',
  from: {
    path: 'recipes',
    documents: {
      primaryLanguage: 'en',
      languages: ['en', 'fr'],
      metadata: { labels: 'labels', steps: 'steps' },
      sections: { title: { en: 'Title', fr: 'Titre' }, tip: { en: 'Tip', fr: 'Conseil' } },
    },
  },
  rows: { acknowledge: 'every row of events is public' },
};
const model = parseModel('event', JSON.stringify(RECIPE));
const collection = parseCollection('events', JSON.stringify(CONFIG));
checkCollectionSite([model], [collection]);

const MATTER = `labels: [winter, quick, soup]
steps:
  - do: Chop
    tools: [{ name: knife, size: 20 }, { name: board }]
  - do: Boil
    tools: [{ name: pot }]`;
const english = (matter) => `---\n${matter}\n---\n\n# Title\n\nLeek soup\n`;
const FRENCH = '# Titre\n\nSoupe aux poireaux\n';

const documents = (en, fr = FRENCH) => [
  { path: 'leek-soup/en.md', markdown: en },
  { path: 'leek-soup/fr.md', markdown: fr },
];
const versionOf = (...texts) =>
  derive(documentTable(documents(...texts), { collection, model, readers: null }), model, collection).version;

test('a list of texts and a list of nested objects are values with their order', () => {
  const version = versionOf(english(MATTER));
  const [row] = version.blobs.rows;
  const expected = {
    labels: ['winter', 'quick', 'soup'],
    steps: [
      { do: 'Chop', tools: [{ name: 'knife', size: 20 }, { name: 'board' }] },
      { do: 'Boil', tools: [{ name: 'pot' }] },
    ],
  };
  assert.equal(JSON.stringify({ labels: row.labels, steps: row.steps }), JSON.stringify(expected));
  const shown = project(model, row, ['labels', 'steps'], { language: 'fr', defaultLanguage: 'en' });
  assert.equal(JSON.stringify(shown), JSON.stringify(expected));
  const title = { en: 'Leek soup', fr: 'Soupe aux poireaux' };
  const config = parseCollection('events', JSON.stringify({ ...CONFIG, from: { path: 'recipes.json' } }));
  const bytes = Buffer.from(JSON.stringify([{ id: 'leek-soup', title, ...expected }]));
  const table = readTable(bytes, 'json', columnRequests(model, config));
  assert.equal(derive(table, model, config).version.id, version.id, 'the version a table gives');
});

test('the order of a list is part of the version, the order of the names in an object is not', () => {
  const { id } = versionOf(english(MATTER));
  const named = MATTER.replace('{ name: knife, size: 20 }', '{ size: 20, name: knife }');
  const moved = named.replace('- do: Boil\n    tools: [{ name: pot }]', '- tools: [{ name: pot }]\n    do: Boil');
  assert.notEqual(moved, named);
  const [labels, ...steps] = moved.split('\n');
  assert.equal(versionOf(english([...steps, labels].join('\n'))).id, id);
  assert.notEqual(versionOf(english(MATTER.replace('winter, quick', 'quick, winter'))).id, id);
  const swapped = MATTER.replace(
    '{ name: knife, size: 20 }, { name: board }',
    '{ name: board }, { name: knife, size: 20 }',
  );
  assert.notEqual(versionOf(english(swapped)).id, id);
});

test('a required text that one language lacks names the record, the field and the language', () => {
  const missing = /leek-soup\/fr\.md:1: required field title .*\bfr\b/;
  assert.throws(() => versionOf(english(MATTER), '# Conseil\n\nServez chaud.\n'), {
    code: 'INPUT_INVALID',
    message: missing,
  });
  assert.throws(() => versionOf(english(MATTER), '# Titre\n\n \n'), { code: 'INPUT_INVALID', message: missing });
  assert.throws(() => versionOf(english(MATTER).replace('Leek soup', '')), /en\.md:1: required field title .*\ben\b/);
  const [row] = versionOf(`${english(MATTER)}\n# Tip\n\nServe hot.\n`).blobs.rows;
  assert.deepEqual(row.tip, { en: 'Serve hot.' }, 'a field that is not required may lack a language');
});

test('a page never shows another language for a required text: its publication is refused', T, async () => {
  const files = Object.fromEntries(
    documents(english(MATTER)).map(({ path, markdown }) => [`content/recipes/${path}`, markdown]),
  );
  const pages = { menu: 'Today: `events:leek-soup`.' };
  const site = await entitySite({ code: { model: RECIPE, config: CONFIG }, pages, files });
  try {
    await previewed(site);
    await site.workspace.write('content/recipes/leek-soup/fr.md', '# Titre\n');
    const refused = await site.publisher.publish({ pages: ['menu'], requestedBy: 'test' });
    assert.equal(codeOf(refused), 'PUBLISH_CONTENT_INVALID', JSON.stringify(refused));
    assert.match(JSON.stringify(refused), /leek-soup\/fr\.md:1: required field title/);
    await site.workspace.write('content/recipes/leek-soup/fr.md', FRENCH);
    done(await site.publisher.publish({ pages: ['menu'], requestedBy: 'test' }));
  } finally {
    await site.close();
  }
});
