// pages.tree, pages.list and pages.search on a site written straight into filesystem storage: folders by
// path segment with their counts, a folder's own page first, paging cursors pinned to the releases, the
// pages that need attention, and search by title and path.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { asRole, coreErrorOf, operator } from './helpers.js';
import { HEADER, edited, lessonPages, pagesTreeSite } from './pages-tree-site.js';

const ids = (pages) => pages.map((page) => page.id);
const FRESH_TITLE = 'Новый урок про знаки';
const paths = (folders) => folders.map((folder) => folder.path);

describe('pages.tree, pages.list and pages.search', () => {
  let s;
  let core;
  let preview;
  let live;

  before(async () => {
    s = await pagesTreeSite();
    core = createCaller(s.runtime, { grant: asRole('acme', 'author') });
    const pages = lessonPages();
    live = await s.acme.release('live', [...pages, { id: 'gone', path: '/lessons/ge/topic-1/old', title: 'Old' }]);
    const next = edited(pages, ['t0-l0-ru', 't0-l0-en', 'header']).filter((page) => page.id !== 'form-1');
    next.push({ id: 'fresh', path: '/lessons/ge/topic-2/lesson-9/ru', title: FRESH_TITLE });
    next.push({ id: 'form-1', path: '/handbook/appendix/forms/one', title: 'Form 1' });
    preview = await s.acme.release('preview', next);
  });
  after(() => s?.close());

  test('the top level: the whole site counted, its folders and pages, and what needs attention', async () => {
    const tree = await core.pages.tree({ site: 'acme', path: '/' });
    assert.equal(tree.preview, preview);
    assert.equal(tree.live, live);
    assert.deepEqual(
      { pages: tree.folder.pages, toPublish: tree.folder.toPublish, notLive: tree.folder.notLive },
      { pages: 19, toPublish: 5, notLive: 1 },
    );
    assert.deepEqual(paths(tree.folders), ['/handbook', '/lessons', '/parts']);
    assert.deepEqual(ids(tree.pages), ['home']);
    assert.equal(tree.cursor, null);
    assert.deepEqual(ids(tree.attention.pages), ['form-1', 't0-l0-en', 't0-l0-ru', 'fresh', 'header']);
    assert.equal(tree.attention.total, 5);
    assert.deepEqual(paths(tree.attention.folders), [
      '/handbook',
      '/handbook/appendix',
      '/handbook/appendix/forms',
      '/lessons',
      '/lessons/ge',
      '/lessons/ge/topic-0',
      '/lessons/ge/topic-0/lesson-0',
      '/lessons/ge/topic-2',
      '/lessons/ge/topic-2/lesson-9',
      '/parts',
    ]);
  });

  test('statuses: changed, new, moved, the same, live only; the header is a shared part', async () => {
    const all = (await core.pages.list({ site: 'acme', limit: 500 })).pages;
    const of = (id) => all.find((page) => page.id === id);
    assert.equal(of('t0-l0-ru').status, 'changed');
    assert.equal(of('fresh').status, 'new');
    assert.deepEqual([of('form-1').status, of('form-1').livePath], ['moved', '/handbook/appendix/forms/1']);
    assert.deepEqual([of('t1-l0-ru').status, of('t1-l0-ru').publishable], ['same', false]);
    assert.deepEqual(
      [of('gone').status, of('gone').publishable, of('gone').folder],
      ['live-only', false, '/lessons/ge/topic-1'],
    );
    assert.deepEqual([of('header').shared, of('header').path], ['header', HEADER]);
    assert.deepEqual(of('header').links, { preview: 'https://preview.example.com/', live: 'https://www.example.com/' });
    assert.deepEqual(of('fresh').links, {
      preview: 'https://preview.example.com/lessons/ge/topic-2/lesson-9/ru',
      live: null,
    });
    assert.deepEqual(of('gone').links, { preview: null, live: 'https://www.example.com/lessons/ge/topic-1/old' });
    assert.equal(of('fresh').title, FRESH_TITLE);
    assert.equal(of('fresh').source, 'content', 'the one source of the site');
    assert.equal(of('home').folder, '/');
  });

  test('a folder: its own page first, then its subfolders with their counts', async () => {
    const tree = await core.pages.tree({ site: 'acme', path: '/lessons' });
    assert.deepEqual(ids(tree.pages), ['lessons']);
    assert.equal(tree.pages[0].folder, '/lessons');
    assert.deepEqual(tree.folders, [
      {
        path: '/lessons/ge',
        label: 'ge',
        pages: 14,
        toPublish: 3,
        notLive: 1,
        edited: 0,
        dataUpdated: 0,
        children: { folders: 3, pages: 0 },
      },
    ]);
    assert.equal(tree.attention, undefined, 'only the top level answers attention');
  });

  test('a single-child chain is visible from its counts, for the client to fold', async () => {
    const appendix = await core.pages.tree({ site: 'acme', path: '/handbook/appendix' });
    assert.deepEqual(appendix.folder.children, { folders: 1, pages: 0 });
    assert.deepEqual(paths(appendix.folders), ['/handbook/appendix/forms']);
  });

  test('a folder pages its pages; the cursor continues and is pinned to its folder and releases', async () => {
    const path = '/lessons/ge/topic-1';
    const lesson = `${path}/lesson-0`;
    const first = await core.pages.tree({ site: 'acme', path: lesson, limit: 1 });
    assert.deepEqual(ids(first.pages), ['t1-l0-en']);
    const second = await core.pages.tree({ site: 'acme', path: lesson, limit: 1, cursor: first.cursor });
    assert.deepEqual(ids(second.pages), ['t1-l0-ru']);
    assert.equal(second.cursor, null);
    const elsewhere = await coreErrorOf(core.pages.tree({ site: 'acme', path, cursor: first.cursor }));
    assert.equal(elsewhere.coreError.code, 'CURSOR_INVALID');
    const garbage = await coreErrorOf(core.pages.tree({ site: 'acme', path, cursor: 'bm90LWEtY3Vyc29y' }));
    assert.equal(garbage.coreError.code, 'CURSOR_INVALID');
  });

  test('an unknown folder, or a page that is no folder, is FOLDER_UNKNOWN', async () => {
    for (const path of ['/nowhere', '/lessons/ge/topic-0/lesson-0/ru']) {
      const failure = await coreErrorOf(core.pages.tree({ site: 'acme', path }));
      assert.deepEqual([failure.coreError.code, failure.coreError.category], ['FOLDER_UNKNOWN', 'not_found']);
    }
  });

  test('a folder path is checked: no trailing slash, no empty segment', async () => {
    for (const path of ['/lessons/', 'lessons', '/a//b']) {
      const failure = await coreErrorOf(core.pages.tree({ site: 'acme', path }));
      assert.equal(failure.coreError.code, 'INVALID_INPUT', path);
    }
  });

  test('the list: every page in path order, paged, with a total that holds; filters and source', async () => {
    const first = await core.pages.list({ site: 'acme', limit: 7 });
    assert.equal(first.total, 19);
    const seen = [...first.pages];
    for (let cursor = first.cursor; cursor;) {
      const next = await core.pages.list({ site: 'acme', limit: 7, cursor });
      assert.equal(next.total, 19);
      seen.push(...next.pages);
      cursor = next.cursor;
    }
    assert.equal(new Set(ids(seen)).size, 19);
    assert.deepEqual(
      seen.map((page) => page.path),
      seen.map((page) => page.path).sort(),
    );
    const toPublish = await core.pages.list({ site: 'acme', filter: 'toPublish' });
    assert.deepEqual(ids(toPublish.pages), ['form-1', 't0-l0-en', 't0-l0-ru', 'fresh', 'header']);
    assert.deepEqual(ids((await core.pages.list({ site: 'acme', filter: 'notLive' })).pages), ['fresh']);
    assert.equal((await core.pages.list({ site: 'acme', source: 'elsewhere' })).total, 0);
  });

  test('a list cursor is not one of another filter', async () => {
    const first = await core.pages.list({ site: 'acme', limit: 1 });
    const failure = await coreErrorOf(core.pages.list({ site: 'acme', filter: 'toPublish', cursor: first.cursor }));
    assert.equal(failure.coreError.code, 'CURSOR_INVALID');
  });

  test('search: titles and paths, any case and script, with the folders above the matches', async () => {
    const byTitle = await core.pages.search({ site: 'acme', q: 'LESSON 1 (EN)' });
    assert.deepEqual(ids(byTitle.pages), ['t0-l1-en', 't1-l1-en', 't2-l1-en']);
    assert.deepEqual(ids((await core.pages.search({ site: 'acme', q: 'знаки' })).pages), ['fresh']);
    const byPath = await core.pages.search({ site: 'acme', q: 'topic-2/lesson-0', limit: 1 });
    assert.equal(byPath.total, 2);
    assert.equal(byPath.pages.length, 1);
    assert.deepEqual(paths(byPath.folders), [
      '/lessons',
      '/lessons/ge',
      '/lessons/ge/topic-2',
      '/lessons/ge/topic-2/lesson-0',
    ]);
    assert.equal((await core.pages.search({ site: 'acme', q: 'zzzz' })).total, 0);
  });

  test('the preview read: refused when it is another one now; a cursor of other releases is stale', async () => {
    const tree = await core.pages.tree({ site: 'acme', path: '/', preview });
    assert.equal(tree.preview, preview);
    const page = await core.pages.list({ site: 'acme', limit: 2 });
    const moved = await s.acme.release('preview', lessonPages());
    try {
      const failure = await coreErrorOf(core.pages.tree({ site: 'acme', path: '/', preview }));
      assert.deepEqual([failure.coreError.code, failure.coreError.category], ['PREVIEW_CHANGED', 'conflict']);
      const stale = await coreErrorOf(core.pages.list({ site: 'acme', limit: 2, cursor: page.cursor }));
      assert.deepEqual([stale.coreError.code, stale.coreError.category], ['CURSOR_STALE', 'conflict']);
      assert.equal((await core.pages.tree({ site: 'acme', path: '/' })).preview, moved);
    } finally {
      const next = edited(lessonPages(), ['t0-l0-ru', 't0-l0-en', 'header']).filter((p) => p.id !== 'form-1');
      next.push({ id: 'fresh', path: '/lessons/ge/topic-2/lesson-9/ru', title: FRESH_TITLE });
      next.push({ id: 'form-1', path: '/handbook/appendix/forms/one', title: 'Form 1' });
      preview = await s.acme.release('preview', next);
    }
  });
});

describe('pages.* without a preview, and while new code waits in the preview', () => {
  let s;
  let core;

  before(async () => {
    s = await pagesTreeSite();
    core = createCaller(s.runtime, { grant: operator });
  });
  after(() => s?.close());

  test('no preview yet: an empty site', async () => {
    const tree = await core.pages.tree({ site: 'acme', path: '/' });
    assert.deepEqual([tree.preview, tree.folder.pages, tree.pages, tree.attention.total], [null, 0, [], 0]);
    assert.equal((await core.pages.list({ site: 'acme' })).total, 0);
  });

  test('new code waits: a page differs from live by its text, not by its rendering', async () => {
    const pages = [
      { id: 'a', path: '/a', title: 'A', body: 'old', source: 'text-a' },
      { id: 'b', path: '/b', title: 'B', body: 'old', source: 'text-b' },
    ];
    await s.acme.release('live', pages);
    const rebuilt = [
      { ...pages[0], body: 'new' },
      { ...pages[1], body: 'new', source: 'text-b2' },
    ];
    await s.acme.release('preview', rebuilt, { update: 'migration', code: `cd_${'d'.repeat(64)}` });
    const list = await core.pages.list({ site: 'acme' });
    assert.deepEqual(
      list.pages.map((page) => [page.id, page.status]),
      [
        ['a', 'same'],
        ['b', 'changed'],
      ],
    );
  });

  const USES = (digit) => `sha256:${digit.repeat(64)}`;
  const file = (digit) => ({ sha256: digit.repeat(64), ext: 'png', kind: 'image', bytes: 1, class: 'private' });
  const bound = (n, uses) => ({ assets: { versions: { [`as_${'a'.repeat(20)}@${n}`]: file(n) }, uses: USES(uses) } });
  const rows = (id, uses) => ({ entities: { versions: { events: `cv_${id.repeat(64)}` }, uses: USES(uses) } });

  /** Page → its bindings on live and in the preview; its text is the same. */
  const BOUND = {
    'another-version': [bound('1', '1'), bound('2', '2')],
    'another-alt': [bound('1', '1'), bound('1', '3')],
    'other-rows': [rows('1', '1'), rows('2', '1')],
    'other-values': [rows('1', '1'), rows('1', '2')],
    'first-picture': [undefined, bound('1', '1')],
    'no-picture-now': [bound('1', '1'), undefined],
    'same-picture': [bound('1', '1'), bound('1', '1')],
    'same-rows': [rows('1', '1'), rows('1', '1')],
  };
  const CHANGED = Object.keys(BOUND)
    .filter((id) => !id.startsWith('same-'))
    .sort();

  test('new code waits: a page bound to other pictures or rows is a change wherever pages are chosen', async () => {
    const at = (side, body) =>
      Object.entries(BOUND).map(([id, bindings]) => {
        return { id, path: `/bound/${id}`, title: id, body, source: 'text', bindings: bindings[side] };
      });
    await s.acme.release('live', at(0, 'old'));
    const code = `cd_${'d'.repeat(64)}`;
    const preview = await s.acme.release('preview', at(1, 'new'), { update: 'migration', code });
    const list = await core.pages.list({ site: 'acme' });
    assert.deepEqual(ids(list.pages.filter(({ status }) => status === 'changed')).sort(), CHANGED);
    assert.deepEqual(ids((await core.pages.list({ site: 'acme', filter: 'toPublish' })).pages).sort(), CHANGED);
    for (const select of [{ folders: ['/bound'] }, { pages: Object.keys(BOUND) }]) {
      const changes = await core.channels.changes({ site: 'acme', preview, select });
      assert.deepEqual(ids(changes.pages).sort(), CHANGED, JSON.stringify(select));
    }
    const site = await s.runtime.siteSettings('acme');
    const { selectedWork } = await import('../../dist/core/channels/select.js');
    const request = { site: 'acme', select: { folders: ['/bound'] }, expect: { preview } };
    const work = await selectedWork(s.runtime, { id: 'acme', ...site }, request, null);
    assert.deepEqual([...work.pages].sort(), CHANGED);
  });
});
