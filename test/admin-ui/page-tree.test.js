// Pages › Tree view (admin-ui/src/screens/pages/tree.ts): grouping by path segments, index pages,
// counts, the tri-state folder selection, the rows of open folders, and ~1,000 pages.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { buildTree, defaultOpen, defaultView, folderPaths, folderState, folderSummary, openForMatches, toggleFolder, visibleRows } from '../../admin-ui/src/screens/pages/tree.ts';

/** The node at `path` (depth-first). */
const at = (node, path) => (node.path === path && node.kind === 'folder' ? node : (node.children ?? []).map((c) => at(c, path)).find(Boolean) ?? null);
const page = (path, { state = 'changed', title = null, id = path } = {}) => ({ pageId: id, title, path, previewPath: state === 'live-only' ? null : path, livePath: path, state, selectable: state === 'changed' || state === 'new' || state === 'moved', source: 's', previewed: true, links: { preview: null, live: null }, problem: null });

describe('page tree', () => {
  const pages = [
    page('/lessons', { title: 'All lessons', state: 'same' }),
    page('/lessons/ge/signs/stop/en'),
    page('/lessons/ge/signs/stop/ka', { state: 'same' }),
    page('/lessons/ge/signs/yield/en', { state: 'new' }),
    page('/lessons/ge/lights/red/en', { state: 'same' }),
    page('/help', { state: 'same' }),
    page('/', { title: 'Home', state: 'same' }),
  ];

  test('grouped by path segments; folders named exactly by their segment, leaves by their last segment; an index page is listed first; counts', () => {
    const root = buildTree(pages, new Map([['/lessons/ge/signs/stop/en', {}]]));
    assert.deepEqual(root.children.map((c) => [c.kind, c.path]), [['folder', '/lessons'], ['page', '/'], ['page', '/help']]);
    const lessons = root.children[0];
    assert.equal(lessons.label, 'lessons', 'the segment, never a page title');
    assert.equal(lessons.children[0].kind, 'page');
    assert.equal(lessons.children[0].page.pageId, '/lessons');
    assert.equal(lessons.children[0].label, 'lessons');
    assert.equal(at(root, '/lessons/ge/signs/stop').children[0].label, 'en', 'a leaf is its last path segment');
    assert.equal(root.children[1].label, '/', 'the home page');
    assert.deepEqual(lessons.counts, { pages: 5, changed: 2, pending: 1 });
    const signs = at(root, '/lessons/ge/signs');
    assert.deepEqual([signs.path, signs.label, signs.counts], ['/lessons/ge/signs', 'signs', { pages: 3, changed: 2, pending: 1 }]);
    assert.deepEqual(signs.selectable.sort(), ['/lessons/ge/signs/stop/en', '/lessons/ge/signs/yield/en']);
    assert.equal(folderSummary(signs.counts, 'Drive'), '3 pages · 2 changed · 1 newer in Drive');
    assert.equal(folderSummary({ pages: 1, changed: 0, pending: 0 }, 'Drive'), '1 page');
  });

  test('rows: only open folders expand; at first only folders with changed pages or newer edits; aria level, position and size', () => {
    const root = buildTree(pages);
    assert.deepEqual([...defaultOpen(root)].sort(), ['/lessons', '/lessons/ge', '/lessons/ge/signs', '/lessons/ge/signs/stop', '/lessons/ge/signs/yield']);
    const top = visibleRows(root, new Set(['/lessons']));
    assert.deepEqual(top.map((r) => [r.node.path, r.level, r.position, r.size]), [['/lessons', 1, 1, 3], ['/lessons', 2, 1, 2], ['/lessons/ge', 2, 2, 2], ['/', 1, 2, 3], ['/help', 1, 3, 3]]);
    const pendingOnly = buildTree(pages.map((p) => ({ ...p, state: 'same', selectable: false })), new Map([['/lessons/ge/lights/red/en', {}]]));
    assert.deepEqual([...defaultOpen(pendingOnly)].sort(), ['/lessons', '/lessons/ge', '/lessons/ge/lights', '/lessons/ge/lights/red'], 'an edit newer in the source opens its folders too');
    const all = visibleRows(root, new Set(folderPaths(root)));
    assert.equal(all.filter((r) => r.node.kind === 'page').length, pages.length);
    assert.equal(all.find((r) => r.node.path === '/lessons/ge/signs/stop/en').parent, '/lessons/ge/signs/stop');
  });

  test('tri-state folder selection: none / some / all of the publishable pages beneath; other selections stay', () => {
    const signs = at(buildTree(pages), '/lessons/ge/signs');
    assert.equal(folderState(signs, []), 'none');
    assert.equal(folderState(signs, ['/lessons/ge/signs/stop/en']), 'some');
    assert.deepEqual(toggleFolder(signs, ['elsewhere', '/lessons/ge/signs/stop/en']), ['elsewhere', '/lessons/ge/signs/stop/en', '/lessons/ge/signs/yield/en']);
    const all = toggleFolder(signs, ['elsewhere']);
    assert.equal(folderState(signs, all), 'all');
    assert.deepEqual(toggleFolder(signs, all), ['elsewhere'], 'all → none of this folder');
    const lights = at(buildTree(pages), '/lessons/ge/lights');
    assert.deepEqual(lights.selectable, [], 'a folder without publishable pages selects nothing');
    assert.deepEqual(toggleFolder(lights, ['x']), ['x']);
  });

  test('filtering: the tree is built from the matches; a search keeps their folders open', () => {
    const matches = pages.filter((p) => p.path.includes('yield'));
    const root = buildTree(matches);
    const open = openForMatches(root);
    const rows = visibleRows(root, open);
    assert.deepEqual(rows.map((r) => r.node.path), ['/lessons', '/lessons/ge', '/lessons/ge/signs', '/lessons/ge/signs/yield', '/lessons/ge/signs/yield/en']);
  });

  test('~1,000 pages: built and flattened fast; default view Tree above 50 pages', () => {
    const many = [];
    for (let t = 0; t < 20; t += 1) for (let l = 0; l < 25; l += 1) for (const lang of ['en', 'ka']) many.push(page(`/lessons/ge/topic-${t}/lesson-${l}/${lang}`, { state: l % 3 ? 'same' : 'changed' }));
    assert.equal(many.length, 1000);
    const started = performance.now();
    const root = buildTree(many);
    const rows = visibleRows(root, new Set(folderPaths(root)));
    const ms = performance.now() - started;
    assert.equal(rows.filter((r) => r.node.kind === 'page').length, 1000);
    assert.equal(root.children[0].counts.pages, 1000);
    assert.ok(ms < 200, `${ms} ms`);
    assert.equal(defaultView(51), 'tree');
    assert.equal(defaultView(50), 'list');
  });
});
