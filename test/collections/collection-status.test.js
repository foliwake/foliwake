// `foliwake collection status` and `diff` (structured-content.md §6.9): the versions pages are bound to against the
// version derived now, the marked pages with the references as written, and a diff that names entities by the short
// hash of their key, never by key or value (P7). And the bulk guard: more than 200 marked pages wait for a yes.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { entityHash } from '@foliwake/tabular-core';

import { diffLines, statusLines } from '../../dist/cli/render/collection-status.js';
import { BULK_MARKED_PAGES, bulkPreviewRefusal } from '../../dist/collections/bulk-guard.js';
import { folderReading } from '../../dist/collections/reading.js';
import { collectionDiffs, collectionStatus } from '../../dist/collections/status.js';
import { entitySite, previewed, ROWS, T } from './entity-site.js';

const PAGES = { qld: 'In `events:qld-1859` it began.', nsw: 'In `events:nsw-1788` it began.' };
const ADDED = { id: 'vic-1851', title: 'Victoria', ready: true };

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
      after.pages.marked.map((page) => [page.path, page.update.changed, page.update.removed]),
      [
        ['/nsw', [], ['events:nsw-1788']],
        ['/qld', ['events:qld-1859'], []],
      ],
    );
    const text = statusLines(after).join('\n');
    assert.match(text, /\/qld: events:qld-1859 changed/);
    assert.match(text, /2 pages bound to cv_/);

    const [diff] = await collectionDiffs(reading, site.store, 'preview', 'events');
    assert.equal(diff.from, bound.now.version);
    assert.deepEqual(diff.changed, [{ entity: entityHash({ scope: '', key: 'qld-1859' }), pages: 1 }]);
    assert.deepEqual(diff.removed, [{ entity: entityHash({ scope: '', key: 'nsw-1788' }), pages: 1 }]);
    assert.deepEqual(diff.added, [{ entity: entityHash({ scope: '', key: 'vic-1851' }), pages: 0 }]);
    const lines = diffLines(diff).join('\n');
    assert.doesNotMatch(lines + JSON.stringify(diff), /qld|nsw|vic|Queensland|Victoria/, 'no key, no value');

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
  } finally {
    await site.close();
  }
});

test('the bulk guard: up to 200 marked pages preview at once; more wait for a confirmation', T, () => {
  assert.equal(BULK_MARKED_PAGES, 200);
  assert.equal(bulkPreviewRefusal(200, false), null);
  assert.match(bulkPreviewRefusal(201, false), /201 pages are marked "data updated", more than 200/);
  assert.equal(bulkPreviewRefusal(5000, true), null);
});
