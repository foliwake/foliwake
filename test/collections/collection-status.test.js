// `foliwake collection status` and `diff` (structured-content.md §6.9): the versions pages are bound to against the
// version derived now, the marked pages, and a diff; both name a reference or an entity by its collection and the short
// hash of its scope and key, never by key or value (P7), in lines and in JSON, removed entities included. Page counts
// of a diff are lower bounds while some usage is unknown. And the bulk guard: more than 200 marked pages wait for a yes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { entityHash } from '@foliwake/tabular-core';

import { capturedJson } from '../../dist/cli/captured-json.js';
import { diffLines, statusJson, statusLines } from '../../dist/cli/render/collection-status.js';
import { BULK_MARKED_PAGES, bulkPreviewRefusal } from '../../dist/collections/bulk-guard.js';
import { collectionDiffs } from '../../dist/collections/collection-diff.js';
import { folderReading } from '../../dist/collections/reading.js';
import { collectionStatus } from '../../dist/collections/status.js';
import { entitySite, hidingStore, previewed, ROWS, T } from './entity-site.js';

const PAGES = { qld: 'In `events:qld-1859` it began.', nsw: 'In `events:nsw-1788` it began.' };
const ADDED = { id: 'vic-1851', title: 'Victoria', ready: true };
const KEYS = /qld-1859|nsw-1788|vic-1851|Queensland|Victoria|New South Wales/;
const hash = (key) => `events:${entityHash({ scope: '', key })}`;

test('status lists bound versions and the marked pages; diff names entities by hash only', T, async () => {
  const site = await entitySite({ pages: PAGES });
  try {
    await previewed(site);
    const reading = folderReading(site.workspace.file('content'));
    const before = await collectionStatus(reading, site.store, 'preview');
    const bound = before.collections.find((c) => c.name === 'events');
    assert.equal(bound.bound.length, 1);
    assert.equal(bound.bound[0].version, bound.now.version, 'bound to the version of now');
    assert.equal(bound.bound[0].pages, 2);
    assert.deepEqual(before.pages.marked, []);
    assert.equal(before.usage.origin, 'built');
    assert.equal((await collectionStatus(reading, site.store, 'preview')).usage.origin, 'stored');

    const edited = ROWS.map((row) => (row.id === 'qld-1859' ? { ...row, title: 'Queensland!' } : row));
    await site.writeRows([...edited.filter((row) => row.id !== 'nsw-1788'), ADDED]);
    const after = await collectionStatus(reading, site.store, 'preview');
    assert.deepEqual(
      after.pages.marked.map((page) => [page.path, page.changed, page.removed]),
      [
        ['/nsw', [], [hash('nsw-1788')]],
        ['/qld', [hash('qld-1859')], []],
      ],
    );
    const text = statusLines(after).join('\n');
    assert.ok(text.includes(`/qld: ${hash('qld-1859')} changed`), text);
    assert.ok(text.includes(`/nsw: ${hash('nsw-1788')} removed`), text);
    assert.match(text, /2 pages bound to cv_/);
    assert.doesNotMatch(text, KEYS, 'no key and no value in the lines');
    assert.doesNotMatch(JSON.stringify(statusJson(after)), KEYS, 'nor in the JSON result');

    const [diff] = await collectionDiffs(reading, site.store, 'preview', 'events');
    assert.equal(diff.from, bound.now.version);
    assert.deepEqual(diff.changed, [{ entity: entityHash({ scope: '', key: 'qld-1859' }), pages: 1 }]);
    assert.deepEqual(diff.removed, [{ entity: entityHash({ scope: '', key: 'nsw-1788' }), pages: 1 }]);
    assert.deepEqual(diff.added, [{ entity: entityHash({ scope: '', key: 'vic-1851' }), pages: 0 }]);
    assert.equal(diff.unknownPages, 0, 'exact counts');
    const lines = diffLines(diff).join('\n');
    assert.doesNotMatch(lines + JSON.stringify(diff), KEYS, 'no key, no value');

    const [same] = await collectionDiffs(reading, site.store, 'preview', 'events', { to: bound.now.version });
    assert.equal(same.diff.equal, true);
  } finally {
    await site.close();
  }
});

test('a site without the setting reads no table and marks nothing', T, async () => {
  const site = await entitySite({ pages: PAGES });
  try {
    await previewed(site);
    await site.writeRows([]);
    const status = await collectionStatus(null, site.store, 'preview');
    assert.deepEqual(status.pages.marked, []);
    assert.equal(status.usage.origin, null);
    assert.deepEqual(status.collections, [
      { name: 'events', now: null, problem: null, bound: status.collections[0].bound },
    ]);
    assert.equal((await collectionStatus(null, site.store, 'live')).pages.bound, 0, 'nothing bound live yet');
    assert.deepEqual(statusJson(null), { status: null }, 'a channel without a release is still one JSON document');
  } finally {
    await site.close();
  }
});

test('page counts of a diff are lower bounds while some usage is unknown', T, async () => {
  const site = await entitySite({ pages: PAGES });
  try {
    await previewed(site);
    const reading = folderReading(site.workspace.file('content'));
    const preview = await site.preview('nsw');
    const { store, hidden } = hidingStore(site.store);
    hidden.add(`bindings/v1/entities/uses/${preview.metadata.entities.uses.slice('sha256:'.length)}.json`);
    await site.writeRows(ROWS.filter((row) => row.id !== 'nsw-1788'));
    const [diff] = await collectionDiffs(reading, store, 'preview', 'events');
    assert.equal(diff.unknownPages, 1);
    assert.deepEqual(diff.removed, [{ entity: entityHash({ scope: '', key: 'nsw-1788' }), pages: 0 }]);
    const lines = diffLines(diff).join('\n');
    assert.match(lines, /1 bound page with unknown usage: page counts are lower bounds/);
    assert.match(lines, /at least 0 pages/);
  } finally {
    await site.close();
  }
});

test('collections are derived without bound pages; a version of another collection is refused', T, async () => {
  const files = {
    'models/place.json': JSON.stringify({
      schema: 'foliwake-model/1',
      key: 'id',
      fields: [{ name: 'id', type: 'string', public: true }],
      display: { label: 'id' },
    }),
    'collections/places.json': JSON.stringify({
      schema: 'foliwake-collection/1',
      model: 'place',
      from: { path: 'data/places.json' },
      rows: { acknowledge: 'every row of places is public' },
    }),
    'content/data/places.json': JSON.stringify([{ id: 'brisbane' }]),
  };
  const site = await entitySite({ pages: { ...PAGES, city: 'In `places:brisbane`.' }, files });
  try {
    await previewed(site);
    const reading = folderReading(site.workspace.file('content'));
    const live = await collectionStatus(reading, site.store, 'live');
    assert.equal(live.pages.bound, 0, 'no live page is bound yet');
    const now = Object.fromEntries(live.collections.map((c) => [c.name, c.now?.version]));
    assert.match(now.events, /^cv_/, 'derived although no page binds it');
    assert.match(now.places, /^cv_/);

    const [fromNow] = await collectionDiffs(reading, site.store, 'live', 'events', { from: now.events });
    assert.equal(fromNow.diff.equal, true);
    assert.equal(fromNow.unknownPages, null, 'no index without bound pages');
    await assert.rejects(
      collectionDiffs(reading, site.store, 'live', 'events', { from: now.places }),
      (error) => error.code === 'COLLECTION_VERSION_OTHER' && /is not a version of events/.test(error.message),
    );
    await assert.rejects(
      collectionDiffs(reading, site.store, 'live', 'events', { from: now.events, to: now.places }),
      (error) => error.code === 'COLLECTION_VERSION_OTHER',
    );
  } finally {
    await site.close();
  }
});

test('one JSON document: what an inner command prints is captured and parsed', T, async () => {
  const print = async () => console.log(JSON.stringify({ state: 'committed', pages: ['qld'] }, null, 2));
  assert.deepEqual(await capturedJson(print), { state: 'committed', pages: ['qld'] });
  const failing = async () => {
    console.log('{"partial":');
    throw new Error('stopped');
  };
  await assert.rejects(capturedJson(failing), /stopped/);
  assert.equal(typeof console.log, 'function', 'console.log is given back');
});

test('the bulk guard: up to 200 marked pages preview at once; more wait for a confirmation', T, () => {
  assert.equal(BULK_MARKED_PAGES, 200);
  assert.equal(bulkPreviewRefusal(200, false), null);
  assert.match(bulkPreviewRefusal(201, false), /201 pages are marked "data updated", more than 200/);
  assert.equal(bulkPreviewRefusal(5000, true), null);
});
