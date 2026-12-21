// Pictures are not in a collection version (structured-content.md §6.9): a picture the code ships at the same path
// may change while the version a page is bound to stays the same. Marking compares the pages of collections whose
// display shows a picture even then, for a picture the page shows itself and for one a `ref` target shows, with a
// stored usage index and with one rebuilt from the records.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { usageIndexOf, usageKey } from '../../dist/bindings/usage-cache.js';
import { readChannelEntries } from '../../dist/collections/channel-marks.js';
import { readCodeCollections } from '../../dist/collections/code-configs.js';
import { releasePictures } from '../../dist/collections/code-pictures.js';
import { entityUsage } from '../../dist/collections/entity-usage.js';
import { markPages } from '../../dist/collections/marking.js';
import { loadPageEntities } from '../../dist/collections/page-entities.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { codeReleaseKey } from '../../dist/publish/records.js';
import { entitySite, hidingStore, previewed, T } from './entity-site.js';

const ID = { name: 'id', type: 'string', public: true };
const model = (fields, display) => JSON.stringify({ schema: 'foliwake-model/1', key: 'id', fields, display });
const collection = (modelName, name) =>
  JSON.stringify({
    schema: 'foliwake-collection/1',
    model: modelName,
    from: { path: `data/${name}.json` },
    rows: { acknowledge: `every row of ${name} is public` },
  });

const PICTURE = { name: 'picture', type: 'file', kinds: ['image'], public: true, from: 'code' };
const FILES = {
  'models/mark.json': model([ID, PICTURE, { name: 'name', type: 'string', public: true }], {
    image: 'picture',
    alt: 'name',
  }),
  'models/badge.json': model(
    [
      ID,
      { name: 'title', type: 'string', public: true },
      { name: 'mark', type: 'ref', collection: 'marks', public: true },
    ],
    { label: 'title', title: 'mark' },
  ),
  'collections/marks.json': collection('mark', 'marks'),
  'collections/badges.json': collection('badge', 'badges'),
  'collections/marks/set/dot.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  'content/data/marks.json': JSON.stringify([{ id: 'dot', picture: 'set/dot.svg', name: 'A dot' }]),
  'content/data/badges.json': JSON.stringify([{ id: 'gold', title: 'Gold', mark: 'dot' }]),
};
const DOT = 'collections/marks/set/dot.svg';
const PAGES = { direct: 'See `marks:dot`.', child: 'See `badges:gold`.', plain: 'See `events:qld-1859`.' };

/** The code's pictures, with the dot replaced by other bytes at the same path when `replaced`. */
async function pictures(site, code, replaced) {
  const record = await site.json(codeReleaseKey(code));
  const real = releasePictures(record.files);
  const other = `sha256:${'f'.repeat(64)}`;
  return { url: real.url, digest: (at) => (replaced && at === DOT ? other : real.digest(at)) };
}

async function marked(site, store, replaced) {
  const channel = await readChannelEntries(store, 'preview');
  const code = await readCodeCollections(store, channel.code);
  const shown = await pictures(site, channel.code, replaced);
  const entities = await loadPageEntities(code, folderTables(site.workspace.file('content')), 'en', null, shown);
  const { index, origin } = await usageIndexOf(store, entityUsage, channel.siteRelease, channel.entries);
  const marking = await markPages(store, channel.entries, entities, index);
  return { origin, siteRelease: channel.siteRelease, marked: [...marking.marked.keys()].sort() };
}

test('a picture replaced at the same path marks the pages that show it, directly or through a ref', T, async () => {
  const site = await entitySite({ pages: PAGES, files: FILES });
  try {
    await previewed(site);
    const same = await marked(site, site.store, false);
    assert.deepEqual(same.marked, [], 'the same pictures mark nothing');

    const warm = await marked(site, site.store, true);
    assert.equal(warm.origin, 'stored');
    assert.deepEqual(warm.marked, ['child', 'direct'], 'equal versions, another picture');

    const { store, hidden } = hidingStore(site.store);
    hidden.add(usageKey('entities', warm.siteRelease));
    const rebuilt = await marked(site, store, true);
    assert.equal(rebuilt.origin, 'built');
    assert.deepEqual(rebuilt.marked, ['child', 'direct']);
  } finally {
    await site.close();
  }
});

test('a picture replaced while an unrelated row of its collection changes still marks its pages', T, async () => {
  const site = await entitySite({ pages: PAGES, files: FILES });
  try {
    await previewed(site);
    const rows = [
      { id: 'dot', picture: 'set/dot.svg', name: 'A dot' },
      { id: 'ring', picture: 'set/dot.svg', name: 'A ring' },
    ];
    await site.workspace.write('content/data/marks.json', JSON.stringify(rows));
    const unrelated = await marked(site, site.store, false);
    assert.deepEqual(unrelated.marked, [], 'another row alone marks nothing');

    const warm = await marked(site, site.store, true);
    assert.equal(warm.origin, 'stored');
    assert.deepEqual(warm.marked, ['child', 'direct'], 'the picture, directly and through a ref');

    const { store, hidden } = hidingStore(site.store);
    hidden.add(usageKey('entities', warm.siteRelease));
    assert.deepEqual((await marked(site, store, true)).marked, ['child', 'direct'], 'also with a rebuilt index');
  } finally {
    await site.close();
  }
});
