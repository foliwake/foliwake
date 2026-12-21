// "Data updated" at scale (structured-content.md §6.6, §6.9): the usage index of a preview names the pages that use
// an entity, child rows of a `ref` included; marking diffs the bound version against the one derived now and
// compares only the pages that use a changed entity. A field no page reads marks nothing; a ref target change marks
// the referring pages, also after the index is rebuilt from the records alone.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { usageIndexOf, usageKey } from '../../dist/bindings/usage-cache.js';
import { readChannelEntries } from '../../dist/collections/channel-marks.js';
import { readCodeCollections } from '../../dist/collections/code-configs.js';
import { entityKey, entityUsage } from '../../dist/collections/entity-usage.js';
import { markPages } from '../../dist/collections/marking.js';
import { loadPageEntities } from '../../dist/collections/page-entities.js';
import { folderTables } from '../../dist/collections/table-source.js';
import { entitySite, hidingStore, previewed, T } from './entity-site.js';

/** Events with a public summary no display shows, and a place shown as the title. */
const EVENT = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'title', type: 'string', required: true, public: true },
    { name: 'summary', type: 'string', public: true },
    { name: 'place', type: 'ref', collection: 'places', public: true },
  ],
  display: { label: 'title', title: 'place' },
};
const PLACE = {
  schema: 'foliwake-model/1',
  key: 'id',
  fields: [
    { name: 'id', type: 'string', public: true },
    { name: 'name', type: 'string', public: true },
  ],
  display: { label: 'name' },
};
const PLACES_CONFIG = {
  schema: 'foliwake-collection/1',
  model: 'place',
  from: { path: 'data/places.json' },
  rows: { acknowledge: 'every row of places is public' },
};
const EVENTS = [
  { id: 'qld-1859', title: 'Queensland', summary: 'A colony', place: 'brisbane' },
  { id: 'nsw-1788', title: 'New South Wales', summary: 'The first', place: 'sydney' },
];
const PLACES = [
  { id: 'brisbane', name: 'Brisbane' },
  { id: 'sydney', name: 'Sydney' },
];

const PAGES = {
  qld: 'In `events:qld-1859` it began.',
  nsw: 'In `events:nsw-1788` it began.',
  city: 'The city of `places:brisbane`.',
  plain: 'No reference here.',
};

async function markedSite() {
  const files = {
    'models/place.json': JSON.stringify(PLACE),
    'collections/places.json': JSON.stringify(PLACES_CONFIG),
    'content/data/places.json': JSON.stringify(PLACES),
  };
  const site = await entitySite({ pages: PAGES, rows: EVENTS, code: { model: EVENT }, files });
  await previewed(site);
  return site;
}

/** The entities of the preview's code, derived now from the working folder. */
async function entitiesNow(site, channel) {
  const code = await readCodeCollections(site.store, channel.code);
  return loadPageEntities(code, folderTables(site.workspace.file('content')), 'en');
}

async function marks(site, store = site.store) {
  const channel = await readChannelEntries(store, 'preview');
  const { index, origin } = await usageIndexOf(store, entityUsage, channel.siteRelease, channel.entries);
  const marking = await markPages(store, channel.entries, await entitiesNow(site, channel), index);
  return { channel, index, origin, marking, marked: [...marking.marked.keys()].sort() };
}

/** An index as its stored JSON has it (built dictionaries have no prototype). */
const plain = (index) => JSON.parse(JSON.stringify(index));

const writePlaces = (site, rows) => site.workspace.write('content/data/places.json', JSON.stringify(rows));

test(
  'the usage index names each page by entity, child rows included; it is stored and rebuilt when missing',
  T,
  async () => {
    const site = await markedSite();
    try {
      const first = await marks(site);
      assert.equal(first.origin, 'built');
      assert.equal(first.index.pages, 3, 'three pages have a binding; the plain one has none');
      assert.deepEqual(first.index.uses.events[entityKey('', 'qld-1859')], ['qld']);
      assert.deepEqual(first.index.uses.places[entityKey('', 'brisbane')], ['city', 'qld'], 'a ref target is a use');
      assert.deepEqual(first.index.unknown, []);
      assert.deepEqual(first.marked, [], 'nothing changed');

      const again = await marks(site);
      assert.equal(again.origin, 'stored');
      assert.deepEqual(plain(again.index), plain(first.index));

      const { store, hidden } = hidingStore(site.store);
      hidden.add(usageKey('entities', first.channel.siteRelease));
      const rebuilt = await marks(site, store);
      assert.equal(rebuilt.origin, 'built', 'a missing index is rebuilt from the uses records');
      assert.deepEqual(plain(rebuilt.index), plain(first.index));
    } finally {
      await site.close();
    }
  },
);

test('a field no page reads marks nothing; a field a page shows marks only that page', T, async () => {
  const site = await markedSite();
  try {
    await site.writeRows(EVENTS.map((row) => (row.id === 'qld-1859' ? { ...row, summary: 'Edited' } : row)));
    const unread = await marks(site);
    assert.deepEqual(unread.marked, [], 'the summary is shown nowhere');
    assert.equal(unread.marking.compared, 1, 'only the page that uses the changed entity is compared');

    await site.writeRows(EVENTS.map((row) => (row.id === 'qld-1859' ? { ...row, title: 'Queensland!' } : row)));
    const shown = await marks(site);
    assert.deepEqual(shown.marked, ['qld']);
    assert.deepEqual(shown.marking.marked.get('qld').changed, ['events:qld-1859']);
  } finally {
    await site.close();
  }
});

test('a ref target change marks the referring pages, also after the index is rebuilt from the records', T, async () => {
  const site = await markedSite();
  try {
    await writePlaces(
      site,
      PLACES.map((row) => (row.id === 'brisbane' ? { ...row, name: 'Meanjin' } : row)),
    );
    const renamed = await marks(site);
    assert.deepEqual(renamed.marked, ['city', 'qld'], 'the page that names the place and the one that shows it');
    assert.deepEqual(renamed.marking.marked.get('qld').changed, ['events:qld-1859'], 'the reference as written');

    const { store, hidden } = hidingStore(site.store);
    hidden.add(usageKey('entities', renamed.channel.siteRelease));
    const rebuilt = await marks(site, store);
    assert.equal(rebuilt.origin, 'built');
    assert.deepEqual(rebuilt.marked, ['city', 'qld']);

    await writePlaces(site, PLACES);
    await site.writeRows(EVENTS.map((row) => (row.id === 'nsw-1788' ? { ...row, place: 'brisbane' } : row)));
    const retargeted = await marks(site);
    assert.deepEqual(retargeted.marked, ['nsw'], 'a retargeted ref changes its parent entity');
  } finally {
    await site.close();
  }
});

test('a uses record the store does not have makes usage unknown, never empty', T, async () => {
  const site = await markedSite();
  try {
    const channel = await readChannelEntries(site.store, 'preview');
    const qld = channel.entries.find((entry) => entry.page_id === 'qld');
    const { store, hidden } = hidingStore(site.store);
    const hex = qld.metadata.entities.uses.slice('sha256:'.length);
    hidden.add(`bindings/v1/entities/uses/${hex}.json`);
    const lost = await marks(site, store);
    assert.equal(lost.origin, 'built');
    assert.deepEqual(lost.index.unknown, ['qld']);
    assert.deepEqual(lost.marking.unknown, ['qld']);
    const kept = await site.store.get(usageKey('entities', channel.siteRelease));
    assert.equal(kept.status, 'missing', 'an index with unknown pages is not stored');

    assert.equal((await marks(site)).origin, 'built', 'whole now: stored');
    const warm = await marks(site, store);
    assert.equal(warm.origin, 'stored');
    assert.deepEqual(warm.marking.unknown, ['qld'], 'a record removed after the index was stored');
    assert.equal(warm.marking.compared, 0);
  } finally {
    await site.close();
  }
});
