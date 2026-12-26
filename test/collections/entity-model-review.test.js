// What a reviewer sees after a model change (structured-content.md §6.8). A migration lists exactly the pages it
// rebuilt from data read again, every one of them in its review. "Data updated" of a live page whose code removed or
// hid a field it shows answers instead of failing. A collection the code removed is found from live and preview
// bindings together: a preview entry without a binding, or the pins of a reviewed publication, never hide it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { usageIndexOf } from '../../dist/bindings/usage-cache.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { readChannelEntries } from '../../dist/collections/channel-marks.js';
import { readCodeCollections } from '../../dist/collections/code-configs.js';
import { entityUsage } from '../../dist/collections/entity-usage.js';
import { markPages } from '../../dist/collections/marking.js';
import { deployGates } from '../../dist/core/code/deploy.js';
import { pageDataUpdated } from '../../dist/collections/data-updated.js';
import { loadPageEntities } from '../../dist/collections/page-entities.js';
import { folderTables } from '../../dist/collections/table-source.js';
import {
  codeOf,
  collection,
  done,
  entitySite,
  page,
  preparedCode,
  previewed,
  publishReviewed,
  T,
} from './entity-site.js';
import { DATED, DATED_ROWS, migrationTo, publishedSite, QLD, UNDATED, warningsOf } from './model-change-site.js';

const leftOutCodes = (result, pageId) =>
  (result.leftOut ?? []).filter((p) => p.page === pageId).flatMap((p) => p.diagnostics.map((d) => d.code));

test('a migration lists only the pages it rebuilt from data read again, all of them in its review', T, async () => {
  const many = Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`p${String(i).padStart(2, '0')}`, QLD]));
  const { site } = await publishedSite({ model: UNDATED }, { ...many, gone: QLD, plain: QLD });
  try {
    await site.workspace.write('content/plain.md', page('plain', 'No reference now.'));
    const codeRelease = await preparedCode(site, { model: DATED }, 'year public');
    const prepared = await site.publisher.prepareMigration({ codeRelease, remove: ['gone'], requestedBy: 'test' });
    done(prepared);
    const listed = warningsOf(prepared, 'COLLECTION_NEEDS_SYNC');
    assert.equal(listed.length, 1, JSON.stringify(prepared.blockWarnings));
    assert.deepEqual([listed[0].block, listed[0].page_count, listed[0].pages.length], ['events', 22, 20]);
    assert.ok(!listed[0].pages.includes('gone') && !listed[0].pages.includes('plain'));
    const review = await site.publisher.reviewMigration(prepared.siteRelease);
    assert.deepEqual(review.dataRefreshed, [{ collection: 'events', pages: Object.keys(many).sort() }]);
  } finally {
    await site.close();
  }
});

/** The entities of live code now, read from the working folder's tables. */
async function entitiesNow(site) {
  const sr = await site.json(`site-releases/${(await site.json('refs/live.json')).site_release}.json`);
  const code = await readCodeCollections(site.store, sr.code_release);
  return loadPageEntities(code, folderTables(site.workspace.file('content')), 'en');
}

test('"data updated" of a retained live binding after the code hid or removed a field it shows', T, async () => {
  const { site } = await publishedSite();
  try {
    const entry = await site.live('history');
    assert.equal((await pageDataUpdated(site.store, entry, await entitiesNow(site))).updated, false);
    const hidden = await preparedCode(site, { model: UNDATED }, 'year private');
    done(await site.publisher.promoteCode({ codeRelease: hidden, requestedBy: 'test' }));
    assert.deepEqual(await site.live('history'), entry, 'the binding is retained');
    const private_ = await pageDataUpdated(site.store, entry, await entitiesNow(site));
    assert.deepEqual([private_.updated, private_.changed], [true, ['events:qld-1859']]);
    const fields = DATED.fields.filter((f) => f.name !== 'year');
    const removed = await preparedCode(site, { model: { ...DATED, fields, display: { label: 'title' } } }, 'no year');
    done(await site.publisher.promoteCode({ codeRelease: removed, requestedBy: 'test' }));
    const gone = await pageDataUpdated(site.store, entry, await entitiesNow(site));
    assert.deepEqual([gone.updated, gone.changed], [true, ['events:qld-1859']]);
  } finally {
    await site.close();
  }
});

/** Code without the collection `name`: its config file removed, prepared and promoted. */
async function withoutCollection(site, name) {
  await site.workspace.git('rm', '-q', `collections/${name}.json`);
  await site.workspace.commit(`no ${name}`);
  const prepared = await site.publisher.prepareCode({ requestedBy: 'test' });
  done(prepared);
  done(await site.publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' }));
}

test('a preview entry without a binding does not hide the live binding of a removed collection', T, async () => {
  const { site } = await publishedSite();
  try {
    await site.workspace.write('content/history.md', page('history', 'No reference for now.'));
    await previewed(site);
    assert.equal((await site.preview('history')).metadata.entities, undefined);
    await withoutCollection(site, 'events');
    await site.workspace.write('content/history.md', page('history', QLD));
    const result = await site.publisher.preview({ requestedBy: 'test' });
    done(result);
    assert.ok(leftOutCodes(result, 'history').includes('COLLECTION_REMOVED'), JSON.stringify(result.leftOut));
  } finally {
    await site.close();
  }
});

test('the pins of a reviewed publication do not hide a removed collection on another page', T, async () => {
  const tour = 'At `places:brisbane`.';
  const { site } = await publishedSite({ model: DATED }, { history: QLD, tour });
  try {
    const places = { ...collection(), from: { path: 'data/places.json' } };
    places.rows = { acknowledge: 'every row of places is public' };
    await site.workspace.write('content/data/places.json', JSON.stringify([{ ...DATED_ROWS[0], id: 'brisbane' }]));
    await site.workspace.write('collections/places.json', JSON.stringify(places));
    // A label too: without places the code then differs from the first one, which another commit prepared.
    await site.workspace.write('models/event.json', JSON.stringify({ ...DATED, label: { en: 'Event' } }));
    await site.workspace.commit('places');
    const withPlaces = await site.publisher.prepareCode({ requestedBy: 'test' });
    done(withPlaces);
    done(await site.publisher.promoteCode({ codeRelease: withPlaces.codeRelease, requestedBy: 'test' }));
    done(await publishReviewed(site, ['history', 'tour'], await previewed(site)));
    assert.ok((await site.live('tour')).metadata.entities.versions.places);
    await withoutCollection(site, 'places');
    await site.workspace.write('content/tour.md', page('tour', 'No reference for now.'));
    const reviewed = await previewed(site);
    await site.workspace.write('content/tour.md', page('tour', tour));
    const refused = await publishReviewed(site, ['history', 'tour'], reviewed);
    assert.equal(codeOf(refused), 'PUBLISH_CONTENT_INVALID', JSON.stringify(refused));
    const codes = (refused.error?.diagnostics ?? refused.diagnostics ?? []).map((d) => d.code);
    assert.ok(codes.includes('COLLECTION_REMOVED'), JSON.stringify(refused));
  } finally {
    await site.close();
  }
});

/** Events with a public `ref` to places that the display does not show yet. */
const PLACED = {
  ...DATED,
  fields: [...DATED.fields, { name: 'place', type: 'ref', collection: 'places', public: true }],
  display: { label: 'title' },
};
const PLACE_MODEL = {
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
const placeFiles = (places) => ({
  'models/place.json': JSON.stringify(PLACE_MODEL),
  'collections/places.json': JSON.stringify(PLACES_CONFIG),
  'content/data/places.json': JSON.stringify(places),
});

test('a live page that newly shows a collection through a `ref` shows data read again: auto holds', T, async () => {
  const rows = DATED_ROWS.map((row) => ({ ...row, place: 'brisbane' }));
  const files = placeFiles([{ id: 'brisbane', name: 'Brisbane' }]);
  const site = await entitySite({ pages: { history: QLD }, rows, code: { model: PLACED }, files });
  try {
    done(await publishReviewed(site, ['history'], await previewed(site)));
    assert.deepEqual(Object.keys((await site.live('history')).metadata.entities.versions), ['events']);
    const shown = { ...PLACED, display: { label: 'title', title: 'place' } };
    const prepared = await migrationTo(site, { model: shown }, 'the place is shown');
    const listed = warningsOf(prepared, 'COLLECTION_NEEDS_SYNC');
    assert.deepEqual(
      listed.map((w) => [w.block, w.pages]),
      [['places', ['history']]],
      JSON.stringify(listed),
    );
    assert.match(listed[0].message, /they did not show this collection on live/);
    const review = await site.publisher.reviewMigration(prepared.siteRelease);
    assert.deepEqual(review.dataRefreshed, [{ collection: 'places', pages: ['history'] }]);
    const input = { rev: 'x', codeRelease: prepared.codeRelease, previewRelease: prepared.siteRelease };
    const gates = deployGates(input, await site.publisher.previewVersion(), review, (text) => text);
    assert.equal(gates.find((g) => g.gate === 'data')?.ok, false, JSON.stringify(gates));
  } finally {
    await site.close();
  }
});

test(
  'marking a retained binding whose `ref` target now shows a `ref` of its own: changed, never a throw',
  T,
  async () => {
    const rows = DATED_ROWS.map((row) => ({ ...row, place: 'brisbane' }));
    const files = {
      ...placeFiles([{ id: 'brisbane', name: 'Brisbane', region: 'qld' }]),
      'models/region.json': JSON.stringify({ ...PLACE_MODEL }),
      'collections/regions.json': JSON.stringify({
        ...PLACES_CONFIG,
        model: 'region',
        from: { path: 'data/regions.json' },
        rows: { acknowledge: 'every row of regions is public' },
      }),
      'content/data/regions.json': JSON.stringify([{ id: 'qld', name: 'Queensland' }]),
    };
    const shown = { ...PLACED, display: { label: 'title', title: 'place' } };
    const site = await entitySite({ pages: { history: QLD }, rows, code: { model: shown }, files });
    try {
      await previewed(site);
      const recorded = (await site.preview('history')).metadata.entities.versions;
      assert.deepEqual(Object.keys(recorded).sort(), ['events', 'places']);
      // New code: events no longer show the place (still public); places show their region, a `ref` itself.
      await site.workspace.write('models/event.json', JSON.stringify(PLACED));
      const regioned = {
        ...PLACE_MODEL,
        fields: [...PLACE_MODEL.fields, { name: 'region', type: 'ref', collection: 'regions', public: true }],
        display: { label: 'name', title: 'region' },
      };
      await site.workspace.write('models/place.json', JSON.stringify(regioned));
      await site.workspace.commit('regions shown by places');
      const next = await site.publisher.prepareCode({ requestedBy: 'test' });
      done(next);
      const channel = await readChannelEntries(site.store, 'preview');
      const { index } = await usageIndexOf(site.store, entityUsage, channel.siteRelease, channel.entries);
      const code = await readCodeCollections(site.store, next.codeRelease);
      const entities = await loadPageEntities(code, folderTables(site.workspace.file('content')), 'en');
      const marking = await markPages(site.store, channel.entries, entities, index);
      assert.deepEqual(
        marking.marked.get('history')?.changed,
        ['events:qld-1859'],
        JSON.stringify([...marking.marked]),
      );
    } finally {
      await site.close();
    }
  },
);

/** A preview write that loses to another preview, or gets no answer; `then`: what the operation ends as. */
const NOT_LANDED = {
  'another preview was saved first': {
    before: async (site) => {
      const other = await site.another();
      done(await other.preview({ pages: ['side'], requestedBy: 'test' }));
      other.close();
    },
    state: 'conflict',
  },
  'the write got no answer': {
    before: async (_site, memory) => {
      memory.injectFault({ op: 'putIfMatch', key: 'refs/preview.json', when: 'before', kind: 'ambiguous' });
      memory.injectFault({ op: 'get', key: 'refs/preview.json', when: 'before', kind: 'unavailable' });
    },
    state: 'commit_unknown',
  },
};
for (const [how, { before, state }] of Object.entries(NOT_LANDED)) {
  test(`a migration preview that did not land asks for no review: ${how}`, T, async () => {
    const memory = createMemoryStore();
    let race = null;
    const hooks = {
      beforeCas: async (intent) => {
        if (intent.preview_mode !== 'migration' || race === null) return;
        const run = race;
        race = null;
        await run();
      },
    };
    const pages = { history: QLD, side: 'No references.' };
    const site = await entitySite({
      pages,
      rows: DATED_ROWS,
      code: { model: UNDATED },
      store: memory,
      options: { hooks },
    });
    try {
      done(await publishReviewed(site, Object.keys(pages), await previewed(site)));
      const codeRelease = await preparedCode(site, { model: DATED }, 'year public again');
      race = () => before(site, memory);
      const lost = await site.publisher.prepareMigration({ codeRelease, requestedBy: 'test' });
      assert.equal(lost.state, state, JSON.stringify(lost));
      assert.equal(lost.blockWarnings, undefined, JSON.stringify(lost));
      const listed = async () =>
        (await site.publisher.status()).operations.find(({ operation_id: id }) => id === lost.operationId);
      assert.deepEqual((await listed()).block_warnings, []);
      if (state !== 'commit_unknown') return;
      const [landed] = (await site.publisher.recover()).operations; // it did land: now its pages are to be reviewed
      done(landed);
      assert.equal(warningsOf(landed, 'COLLECTION_NEEDS_SYNC').length, 1);
      assert.equal((await listed()).block_warnings.length, 1);
    } finally {
      await site.close();
    }
  });
}
