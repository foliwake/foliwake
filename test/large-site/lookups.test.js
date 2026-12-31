// Looking up a page of a loaded release by its ID: the list of pages is walked once per release, however many pages
// are asked for, and the answer is the one a search through the list gives.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sharedParts } from '../../dist/admin/release-chrome.js';
import { pinnedEntry } from '../../dist/integration/release.js';
import { sharedSlot } from '../../dist/operations/rollback-shared.js';
import { findEntry, liveEntryDigest, pagesById } from '../../dist/publish/records.js';
import { workCounter } from '../../tools/large-site/work.mjs';
import { releaseOf } from './counts.js';

const { measure } = workCounter({});

const visitsOf = async (run) => (await measure(run)).work.visited;

/** The search the map replaced. */
function searched({ entries }, pageId) {
  const found = Object.entries(entries).find(([, entry]) => entry.page_id === pageId);
  return found ? { path: found[0], entry: found[1] } : null;
}

test('a page is found by its ID as a search finds it; an unknown ID is null and "absent"', () => {
  const release = releaseOf(30);
  for (const { page_id: id } of Object.values(release.entries)) {
    assert.deepEqual(findEntry(release, id), searched(release, id));
  }
  for (const unknown of ['page-30', '', '__proto__', 'constructor']) {
    assert.equal(findEntry(release, unknown), null);
    assert.equal(liveEntryDigest(release, unknown), 'absent');
  }
});

test('an ID that a damaged release names twice is the first of the two pages', () => {
  const [first, second] = Object.values(releaseOf(2).entries);
  const release = { entries: { '/a': first, '/b': { ...second, page_id: first.page_id } } };
  assert.deepEqual(findEntry(release, first.page_id), { path: '/a', entry: first });
});

test('a review shows a path with the page it pinned there, and nothing for a path without a pinned page', () => {
  const [page, other] = Object.values(releaseOf(2).entries);
  const damaged = { ...other, page_id: undefined };
  const release = { cr: { entries: { '/a': page, '/b': other, '/c': damaged } } };
  assert.equal(pinnedEntry(release, '/a', page.page_id), page);
  assert.equal(pinnedEntry(release, '/b', page.page_id), null);
  assert.equal(pinnedEntry(release, '/c', undefined), null);
  assert.equal(pinnedEntry(release, 'constructor', undefined), null);
});

test('the pages of a release are walked once for any number of lookups, and again for another release', async () => {
  const release = releaseOf(100);
  const ids = Object.values(release.entries).map((entry) => entry.page_id);
  const askForAll = () => {
    for (const id of ids) findEntry(release, id);
  };
  const askingAlone = 100; // the loop over the IDs
  assert.equal(
    await visitsOf(askForAll),
    askingAlone + 2 * 100 + 2 * 100,
    'the list made, walked, each pair taken apart',
  );
  assert.equal(await visitsOf(askForAll), askingAlone);
  assert.equal(pagesById({ entries: release.entries }), pagesById(release), 'one map per list of entries');
  assert.notEqual(pagesById({ entries: { ...release.entries } }), pagesById(release));
});

/** A site whose every tenth page has a header of its own. */
function sitesWithHeaders(pages) {
  const { entries } = releaseOf(pages);
  const paths = Object.keys(entries);
  paths.slice(pages / 10).forEach((path, n) => {
    entries[path].metadata.fields.header = paths[n % (pages / 10)];
  });
  return { entries, headers: paths.slice(0, pages / 10) };
}

const CHROME = { header: '/en/part-0/text-0' };

test('the shared parts of the dashboard cost the same for each page, however many headers a site has', async () => {
  const visitsAt = (pages) => {
    const { entries } = sitesWithHeaders(pages);
    const side = new Map(Object.entries(entries).map(([path, entry]) => [entry.page_id, { path, entry }]));
    return visitsOf(() => assert.equal(sharedParts(CHROME, side, side).size, pages / 10));
  };
  assert.ok((await visitsAt(400)) <= (await visitsAt(100)) * 4.1);
});

test('a header of its own is a shared part on the pages that name it, the first of them shown', () => {
  const { entries, headers } = sitesWithHeaders(40);
  const side = new Map(Object.entries(entries).map(([path, entry]) => [entry.page_id, { path, entry }]));
  const parts = sharedParts(CHROME, side, null);
  const shownBy = (header) =>
    Object.keys(entries)
      .filter((path) => !headers.includes(path) && (entries[path].metadata.fields.header ?? CHROME.header) === header)
      .sort();
  for (const header of headers) {
    const pages = shownBy(header);
    const expected = { slot: 'header', pages: pages.length, shownOn: pages[0] };
    assert.deepEqual(parts.get(entries[header].page_id), expected);
  }
});

test('the slots of the fragments a rollback changes are told from one walk through each side', async () => {
  const visitsAt = (pages) => {
    const { entries, headers } = sitesWithHeaders(pages);
    const side = { chrome: CHROME, entries };
    return visitsOf(() => headers.forEach((path) => assert.equal(sharedSlot([side], [path]), 'header')));
  };
  assert.ok((await visitsAt(400)) <= (await visitsAt(100)) * 4.1);
  const { entries } = sitesWithHeaders(100);
  assert.equal(sharedSlot([{ chrome: CHROME, entries }], ['/not-a-part']), null);
  assert.equal(sharedSlot([{ chrome: null, entries }], [CHROME.header]), null);
});
