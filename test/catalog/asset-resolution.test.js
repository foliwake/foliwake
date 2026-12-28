// The resolvers of `asset:` references (src/catalog/page-assets.ts, docs/contracts/media-catalog.md §6.1, §7.4): what a
// sync refuses, and what a preview takes from the snapshot instead of looking again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { boundAssets, checkedAssets } from '../../dist/catalog/index.js';
import { noLongerShown } from '../../dist/sources/sync-assets.js';
import { validateGeneratedPage } from '../../dist/sources/plugin-helpers.js';
import { page } from './asset-site.js';

const ID = (c) => `as_${c.repeat(20)}`;
const version = (n, bytes = 100) => ({ n, sha256: String(n).repeat(64), ext: 'png', bytes, class: 'private' });
const item = (id, path, more = {}) => ({
  ...{ id, path, kind: 'image', aliases: [], fields: {}, current: 1, versions: [version(1)] },
  ...more,
});
const catalogOf = (...items) => {
  const catalog = {
    reads: 0,
    read: async () => {
      catalog.reads += 1;
      return { state: { items: Object.fromEntries(items.map((each) => [each.id, each])) } };
    },
  };
  return catalog;
};
const place = (reference) => ({ reference, occ: 'body:image:1', source: 'a.md', pageId: 'a' });
const outcome = async (assets, reference) => {
  const found = await assets.resolve(place(reference));
  return found.kind === 'bound' ? `${found.item}@${found.n}` : found.code;
};
const options = { maxBytes: 1000, suggest: true };

const IN_TRASH = item(ID('1'), 'a/b', { state: 'trashed', aliases: ['a/old'] });
const CHECKED = {
  'an item': [item(ID('1'), 'a/b'), 'asset:a/b', {}, `${ID('1')}@1`],
  'an unknown name': [item(ID('1'), 'a/b'), 'asset:x/y', {}, 'CONTENT_ASSET_UNKNOWN'],
  'a name of no form': [item(ID('1'), 'a/b'), 'asset:A', {}, 'CONTENT_ASSET_INVALID'],
  'an item of another kind': [item(ID('1'), 'a/b', { kind: 'audio' }), 'asset:a/b', {}, 'CONTENT_ASSET_KIND'],
  'a picture over the limit of the site': [
    item(ID('1'), 'a/b', { versions: [version(1, 1001)] }),
    'asset:a/b',
    {},
    'CONTENT_ASSET_TOO_LARGE',
  ],
  'an item in the trash, by its path': [IN_TRASH, 'asset:a/b', {}, 'CONTENT_ASSET_TRASHED'],
  'an item in the trash, by a former path': [IN_TRASH, 'asset:a/old', {}, 'CONTENT_ASSET_TRASHED'],
  'an item in the trash, by its id': [IN_TRASH, `asset:~${ID('1')}`, {}, 'CONTENT_ASSET_TRASHED'],
  'an item in the trash that the snapshot before names': [
    IN_TRASH,
    'asset:a/b',
    { 'asset:a/b': ID('1') },
    'CONTENT_ASSET_TRASHED',
  ],
  'a name that meant the same item': [item(ID('1'), 'a/b'), 'asset:a/b', { 'asset:a/b': ID('1') }, `${ID('1')}@1`],
  'a name that meant another item': [
    item(ID('2'), 'a/b'),
    'asset:a/b',
    { 'asset:a/b': ID('1') },
    'CONTENT_ASSET_REBOUND',
  ],
  'an edited reference to the item now there': [
    item(ID('2'), 'a/b'),
    `asset:~${ID('2')}`,
    { 'asset:a/b': ID('1') },
    `${ID('2')}@1`,
  ],
};
for (const [name, [found, reference, before, expected]] of Object.entries(CHECKED)) {
  test(`a sync and ${name}: ${expected}`, async () => {
    const names = Object.fromEntries(Object.entries(before).map(([ref, id]) => [ref, { item: id }]));
    const assets = checkedAssets({ ...options, catalog: catalogOf(found), before: async () => names });
    assert.equal(await outcome(assets, reference), expected);
  });
}

test('a rebound name tells both items', async () => {
  const before = async () => ({ 'asset:a/b': { item: ID('1') } });
  const assets = checkedAssets({ ...options, catalog: catalogOf(item(ID('2'), 'a/b')), before });
  const { message, fix } = await assets.resolve(place('asset:a/b'));
  for (const id of [ID('1'), ID('2')]) assert.ok(message.includes(id) && fix.includes(id), message);
});

test('near names are told only to who may see them', async () => {
  const fixOf = async (suggest) =>
    (
      await checkedAssets({ ...options, suggest, catalog: catalogOf(item(ID('1'), 'a/bcd')) }).resolve(
        place('asset:a/bce'),
      )
    ).fix;
  assert.match(await fixOf(true), /asset:a\/bcd/);
  assert.doesNotMatch(await fixOf(false), /asset:a\/bcd/);
});

test('the name of an item in the trash is said to be there, with the way back, and never suggested', async () => {
  const assets = checkedAssets({ ...options, catalog: catalogOf(IN_TRASH) });
  const { message, fix } = await assets.resolve(place('asset:a/old'));
  assert.match(message, /"asset:a\/old" is in the trash/);
  assert.match(fix, /`foliwake asset restore a\/old`/);
  const unknown = await assets.resolve(place('asset:a/bb'));
  assert.equal(unknown.code, 'CONTENT_ASSET_UNKNOWN');
  assert.doesNotMatch(unknown.fix, /asset:a\/b\b/);
  assert.deepEqual(await assets.meaning('asset:a/b'), { kind: 'item', item: ID('1') }, 'a name kept for later');
});

test('a name near a link is that of a file, not of a picture', async () => {
  const items = [item(ID('1'), 'a/bcd', { kind: 'audio' }), item(ID('2'), 'a/bcf')];
  const link = { ...place('asset:a/bce'), use: 'file' };
  const { fix } = await checkedAssets({ ...options, catalog: catalogOf(...items) }).resolve(link);
  assert.match(fix, /`asset:a\/bcd`\?/);
});

test('the second question of a sync judges a linked file as a file, and one put in the trash meanwhile', async () => {
  const recording = (state) => item(ID('1'), 'a/b', { kind: 'audio', state });
  const uses = [{ occ: 'body:file:1', as: 'asset:a/b', use: 'file', to: `${ID('1')}@1`, took: { name: 'b.mp3' } }];
  const page = { assets: { uses, items: { 'asset:a/b': ID('1') } }, assetNames: [] };
  const problems = async (state) => {
    const found = await noLongerShown([page], { ...options, catalog: catalogOf(recording(state)) });
    return found.map(({ problem }) => problem.code);
  };
  assert.deepEqual(await problems('active'), []);
  assert.deepEqual(await problems('trashed'), ['CONTENT_ASSET_TRASHED']);
});

test('only pictures are suggested in the place of a picture', async () => {
  const items = [item(ID('1'), 'a/bcd', { kind: 'audio' }), item(ID('2'), 'a/bcf', { kind: 'file' })];
  const near = async (...more) =>
    (await checkedAssets({ ...options, catalog: catalogOf(...items, ...more) }).resolve(place('asset:a/bce'))).fix;
  assert.doesNotMatch(await near(), /asset:a/);
  assert.match(await near(item(ID('3'), 'a/bch')), /`asset:a\/bch`\?/);
});

const taken = item(ID('2'), 'a/b');
const moved = item(ID('1'), 'c/d', { current: 2, versions: [version(1), version(2)] });
const BOUND = {
  'the item the snapshot names, whatever has the path now': [{ 'asset:a/b': { item: ID('1') } }, `${ID('1')}@2`],
  'a reference the snapshot does not know': [{}, 'CONTENT_ASSET_UNKNOWN'],
  'an item the catalog does not have': [{ 'asset:a/b': { item: ID('3') } }, 'CONTENT_ASSET_UNKNOWN'],
  'a working folder, by the names of now': [null, `${ID('2')}@1`],
  'an item put in the trash since the sync': [{ 'asset:a/b': { item: ID('4') } }, 'CONTENT_ASSET_TRASHED'],
};
const thrown = item(ID('4'), 'e/f', { state: 'trashed' });
for (const [name, [frozen, expected]] of Object.entries(BOUND)) {
  test(`a preview binds ${name}: ${expected}`, async () => {
    const names = async () => frozen;
    const assets = boundAssets({ catalog: catalogOf(taken, moved, thrown), names, maxBytes: 1000 });
    assert.equal(await outcome(assets, 'asset:a/b'), expected);
  });
}

test('one build reads the catalog once, and none without a reference', async () => {
  const catalog = catalogOf(taken);
  const assets = boundAssets({ catalog, names: async () => null, maxBytes: 1000 });
  assert.equal(catalog.reads, 0);
  await Promise.all([1, 2, 3].map(() => assets.resolve(place('asset:a/b'))));
  assert.equal(catalog.reads, 1);
});

const GENERATED = {
  '![x](asset:a/b)': [],
  '![x](asset:A/B)': ['CONTENT_ASSET_INVALID'],
  '[x](asset:a/b)': [],
  '[x](asset:A/B)': ['CONTENT_ASSET_INVALID'],
  '[x](ASSET:a/b)': ['CONTENT_URL_SCHEME'],
};
for (const [body, codes] of Object.entries(GENERATED)) {
  test(`a page a plugin made, with ${body}: ${codes.join() || 'nothing to say'}`, async () => {
    const found = await validateGeneratedPage(Buffer.from(page('a', body)), 'a.md');
    assert.deepEqual(
      found.map(({ code }) => code),
      codes,
    );
  });
}
