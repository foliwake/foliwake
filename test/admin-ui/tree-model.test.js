// The Pages tree read a part at a time (admin-ui/src/screens/pages/tree-model.ts, sheet-rows.ts) over the
// fixture Pages API (admin-ui/dev/fixture-pages.js): the top level with the branches that need attention open
// and partial, a folder read on opening, single-child chains folded, Expand all from one list, search.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { fixturePages } from '../../admin-ui/dev/fixture-pages.js';
import { importSource } from './ts-source.js';

const { listData, rootData, searchData, visibleRows, withFolder } = await importSource('screens/pages/tree-model.ts');
const { sheetRows } = await importSource('screens/pages/sheet-rows.ts');

const page = (path, state = 'same', extra = {}) => ({
  pageId: path === '/' ? 'home' : path.slice(1).replaceAll('/', '-'),
  title: path,
  path,
  livePath: state === 'new' ? null : path,
  state,
  selectable: state === 'new' || state === 'changed',
  source: 'docs',
  links: { preview: null, live: null },
  ...extra,
});
const pages = [
  page('/'),
  page('/about'),
  page('/lessons/ge'),
  page('/lessons/ge/signs/ru', 'changed'),
  page('/lessons/ge/signs/en'),
  page('/lessons/ge/speed/ru'),
  page('/lessons/am/speed/ru'),
  page('/handbook/appendix/forms/a'),
  page('/handbook/appendix/forms/b'),
  page('/nav', 'changed', { shared: { slot: 'header', pages: 3, shownOn: '/' } }),
];
const api = fixturePages({ pages, preview: 'sr_p', live: 'sr_l' });
const none = { loading: new Set(), errors: new Map() };
const keys = (rows) =>
  rows.map((row) => `${row.depth}:${row.key}${row.kind === 'folder' && row.known !== null ? `(${row.known})` : ''}`);

describe('Pages tree model', () => {
  test('the top level, with the branches that need attention open and partial', () => {
    const { data, open } = rootData(api.tree({ path: '/' }));
    assert.deepEqual([...open].sort(), ['/lessons', '/lessons/ge', '/lessons/ge/signs']);
    assert.deepEqual(keys(visibleRows(data, { open, ...none })), [
      '0:page:home',
      '0:page:about',
      '0:page:nav',
      '0:folder:/handbook',
      '0:folder:/lessons(1)',
      '1:folder:/lessons/ge(1)',
      '2:folder:/lessons/ge/signs(1)',
      '3:page:lessons-ge-signs-ru',
    ]);
  });

  test('a folder read on opening keeps what was known beneath it; a single-child chain folds', () => {
    const root = rootData(api.tree({ path: '/' }));
    let data = withFolder(root.data, api.tree({ path: '/lessons/ge' }), false);
    data = withFolder(data, api.tree({ path: '/handbook' }), false);
    data = withFolder(data, api.tree({ path: '/handbook/appendix' }), false);
    const open = new Set([...root.open, '/handbook/appendix/forms']);
    const rows = keys(visibleRows(data, { open, ...none }));
    assert.ok(rows.includes('0:folder:/handbook/appendix/forms'), rows.join(' '));
    const folded = visibleRows(data, { open, ...none }).find((row) => row.key === 'folder:/handbook/appendix/forms');
    assert.equal(folded.label, 'handbook/appendix/forms');
    assert.ok(rows.includes('1:folder:/lessons/ge'), 'read: no longer partial');
    assert.ok(rows.includes('2:page:lessons-ge'), 'the folder own page is its first child');
    assert.ok(rows.includes('2:folder:/lessons/ge/speed'));
  });

  test('loading and failed folders show placeholders', () => {
    const { data } = rootData(api.tree({ path: '/' }));
    const open = new Set(['/handbook']);
    const loading = visibleRows(data, { open, loading: new Set(['/handbook']), errors: new Map() });
    assert.equal(loading.filter((row) => row.kind === 'skeleton').length, 1);
    const failed = visibleRows(data, { open, loading: new Set(), errors: new Map([['/handbook', 'timeout']]) });
    assert.equal(failed.find((row) => row.kind === 'error').message, 'timeout');
  });

  test('Expand all: one list, counted as the server counts', () => {
    const data = listData(api.list({ limit: 500 }).pages);
    assert.equal(data.summaries.get('/').pages, pages.length);
    assert.equal(data.summaries.get('/lessons').toPublish, 1);
    assert.deepEqual(data.summaries.get('/lessons/ge').children, { folders: 1 + 1, pages: 1 });
  });

  test('a search opens only the branches with matches; the list view is flat', () => {
    const answer = api.search({ q: 'speed' });
    const root = rootData(api.tree({ path: '/' })).data.summaries.get('/');
    const tree = keys(
      visibleRows(searchData(answer, root), { open: new Set(answer.folders.map((f) => f.path)), ...none }),
    );
    assert.deepEqual(tree, [
      '0:folder:/lessons',
      '1:folder:/lessons/am/speed',
      '2:page:lessons-am-speed-ru',
      '1:folder:/lessons/ge',
      '2:folder:/lessons/ge/speed',
      '3:page:lessons-ge-speed-ru',
    ]);
    const query = { view: 'list', filter: 'all', query: 'speed', source: '' };
    const search = { query: 'speed', answer, loading: false, error: null };
    const list = sheetRows({
      query,
      tree: { data: { summaries: new Map(), entries: new Map() }, open: new Set(), ...none },
      list: {},
      search,
      root,
    });
    assert.equal(list.inTree, false);
    assert.equal(list.rows.length, 2);
  });

  test('channels.changes resolves the nearest folder rule (fixture, as the server)', () => {
    const changes = api.changes({ select: { folders: ['/'], excludeFolders: ['/lessons'] } });
    assert.deepEqual(
      changes.selected.map((p) => p.id),
      ['nav'],
    );
  });
});
