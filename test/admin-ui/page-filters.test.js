// Rows and filters of the Pages screen (admin-ui/src/screens/pages/filters.ts): changed pages first, then by
// path; folder, source, status and search combine; the List | Tree choice is remembered per site when the
// browser lets it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { filterPages, pageFolders, readViewChoice, sortedPages, sourcesWithPages, writeViewChoice } =
  await importSource('screens/pages/filters.ts');

const page = (pageId, path, { selectable = true, source = 'docs', title = null, livePath = null } = {}) => ({
  pageId,
  path,
  selectable,
  source,
  title,
  livePath,
});
const pages = [
  page('same', '/a/same', { selectable: false }),
  page('b', '/b/page', { source: 'blog', title: 'Hello World' }),
  page('a', '/a/new'),
  page('moved', '/c/new-place', { livePath: '/a/old-place' }),
];
const none = { query: '', statusFilter: 'changed', sourceFilter: '', folderFilter: '' };
const ids = (list) => list.map((p) => p.pageId);

describe('Pages rows and filters', () => {
  test('changed pages come first, each group by path', () => {
    assert.deepEqual(ids(sortedPages(pages)), ['a', 'b', 'moved', 'same']);
    assert.deepEqual(ids(pages), ['same', 'b', 'a', 'moved'], 'the view is not sorted in place');
  });

  test('folders count the live path of a moved page; sources are listed by name', () => {
    assert.deepEqual(pageFolders(pages), [...pageFolders(pages)].sort());
    assert.ok(pageFolders(pages).includes('/a'));
    assert.ok(pageFolders(pages).includes('/c'));
    const names = { docs: 'Zeta docs', blog: 'Alpha blog' };
    assert.deepEqual(
      sourcesWithPages(pages, (id) => names[id]),
      ['blog', 'docs'],
    );
  });

  test('«Changed pages» hides the unchanged ones; with no other filter an empty list means nothing differs', () => {
    const changed = filterPages(sortedPages(pages), none);
    assert.deepEqual(ids(changed.visible), ['a', 'b', 'moved']);
    assert.deepEqual([...changed.visibleIds].sort(), ['a', 'b', 'moved']);
    assert.equal(changed.nothingDiffers, true);
    assert.equal(filterPages(pages, { ...none, statusFilter: 'all' }).visible.length, 4);
    assert.equal(filterPages(pages, { ...none, query: 'x' }).nothingDiffers, false);
  });

  test('search, source and folder combine', () => {
    assert.deepEqual(
      ids(filterPages(pages, { ...none, query: '  hello ' }).visible),
      ['b'],
      'the title, ignoring case and spaces',
    );
    assert.equal(filterPages(pages, { ...none, query: ' Hello ' }).needle, 'hello');
    assert.deepEqual(ids(filterPages(pages, { ...none, sourceFilter: 'blog' }).visible), ['b']);
    assert.deepEqual(
      ids(filterPages(pages, { ...none, folderFilter: '/a' }).visible),
      ['a', 'moved'],
      'a moved page is in its live folder too',
    );
    assert.deepEqual(ids(filterPages(pages, { ...none, folderFilter: '/a', query: 'old-place' }).visible), ['moved']);
  });

  test('the List | Tree choice is remembered per site, and storage that throws is ignored', () => {
    const store = new Map();
    globalThis.window = { localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) } };
    assert.equal(readViewChoice('s1'), null);
    writeViewChoice('s1', 'tree');
    assert.equal(readViewChoice('s1'), 'tree');
    assert.equal(readViewChoice('s2'), null);
    store.set('foliwake:pages-view:s2', 'grid');
    assert.equal(readViewChoice('s2'), null, 'an unknown value is no choice');
    globalThis.window = {
      localStorage: {
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {
          throw new Error('blocked');
        },
      },
    };
    assert.equal(readViewChoice('s1'), null);
    assert.doesNotThrow(() => writeViewChoice('s1', 'list'));
    delete globalThis.window;
  });
});
