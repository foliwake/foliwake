// A site with the collection `recipes`, whose public part is a lookup, and a real publisher over a memory store. Not a
// test file: the tests import it. The collection has a private field `note`, and the texts of it hold PRIVATE_TEXT.
import assert from 'node:assert/strict';

import { entitySite } from '../collections/entity-site.js';

export { done, T } from '../collections/entity-site.js';

export const PRIVATE_TEXT = 'grandmother';

export const LOOKUP = {
  format: 'lookup',
  target: '/data/recipes',
  fields: ['hint', 'minutes', 'tags', 'title'],
  languages: ['en', 'de'],
  defaultLanguage: 'en',
};

export const recipeModel = (change = (model) => model) =>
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
      { name: 'note', type: 'string' },
    ],
  });

export const recipesCollection = (output = {}, change = (collection) => collection) =>
  change({
    schema: 'foliwake-collection/1',
    model: 'recipe',
    from: { path: 'data/recipes.json' },
    rows: { acknowledge: 'every row of recipes is public' },
    scope: { field: 'kitchen', page: 'kitchen' },
    outputs: [{ ...LOOKUP, ...output }],
  });

export const recipe = (id, title, more = {}) => ({
  id,
  kitchen: 'home',
  title: { en: title, de: `${title} (de)` },
  hint: { en: `Stir ${title}` },
  minutes: 10,
  tags: ['warm', 'quick'],
  note: `${PRIVATE_TEXT} ${title}`,
  ...more,
});

export const RECIPES = [recipe('soup', 'Soup'), recipe('bread', 'Bread'), recipe('10', 'Salad', { kitchen: 'inn' })];

/** The code files of the lookup, as `files` of a workspace. */
export const lookupCodeFiles = ({ model = recipeModel(), collection = recipesCollection() } = {}) => ({
  'models/recipe.json': JSON.stringify(model),
  ...(collection === null ? {} : { 'collections/recipes.json': JSON.stringify(collection) }),
});

const PAGES = { help: 'How to cook.', about: 'About us.' };

export async function lookupSite({ rows = RECIPES, code = {}, files = {}, ...options } = {}) {
  const table = { 'content/data/recipes.json': JSON.stringify(rows) };
  const site = await entitySite({ pages: PAGES, files: { ...lookupCodeFiles(code), ...table, ...files }, ...options });
  const { store, workspace, json } = site;
  /** The record of the release that a channel's reference names. */
  const release = async (channel) => {
    const prefix = channel === 'preview' ? 'preview/' : '';
    const { site_release: id } = await json(`refs/${channel}.json`);
    return json(`${prefix}site-releases/${id}.json`);
  };
  return Object.assign(site, {
    release,
    entry: async (channel, name = 'recipes') => (await release(channel)).lookups?.[name],
    writeRecipes: (next) => workspace.write('content/data/recipes.json', JSON.stringify(next)),
    version: (id) => json(`lookups/versions/${id.slice('cp_'.length)}.json`),
    /** The records of one language and scope of a version, by key. */
    async records(id, language, scope = 'home') {
      const { files: list } = await site.version(id);
      const file = list.find((item) => item.language === language && item.scope === scope);
      const { records } = await json(`lookups/files/sha256/${file.digest.slice('sha256:'.length)}`);
      return Object.fromEntries(records.map(({ key, fields }) => [key, fields]));
    },
    /** Every stored object below `lookups/`, as text. */
    async stored() {
      const texts = [];
      for (const key of store.keys().filter((name) => name.startsWith('lookups/'))) {
        texts.push([key, (await store.get(key)).body.toString('utf8')]);
      }
      return texts;
    },
  });
}

/** Runs a test body over a new site and closes it, whatever happens. */
export const withSite = (options, body) => async () => {
  const site = await lookupSite(options);
  try {
    await body(site);
  } finally {
    await site.close();
  }
};

/** Nothing that a private field holds, nor its name, is stored where lookups are. */
export async function assertNothingPrivate(site) {
  const stored = await site.stored();
  assert.ok(stored.length > 0);
  for (const [key, text] of stored) {
    assert.ok(!text.includes(PRIVATE_TEXT) && !text.includes('note'), `${key} holds a private field`);
  }
}
