// channels.changes and channels.publish with `select`: folders resolved on the server to the pages in
// them that differ from live, named pages as they are, `exclude` taken out, under the `expect.preview`
// guard; a retry answers the pages its first request resolved to.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { asRole, coreErrorOf } from './helpers.js';
import { edited, lessonPages, pagesTreeSite } from './pages-tree-site.js';

const ids = (pages) => pages.map((page) => page.id);

describe('channels.changes and channels.publish with select', () => {
  let s;
  let core;
  let preview;

  before(async () => {
    s = await pagesTreeSite();
    core = createCaller(s.runtime, { grant: asRole('acme', 'admin') });
    const pages = lessonPages();
    await s.acme.release('live', [...pages, { id: 'gone', path: '/lessons/ge/topic-0/old', title: 'Old' }]);
    const next = edited(pages, ['t0-l0-ru', 't0-l0-en', 't0-l1-ru', 't2-l0-ru', 'header']);
    next.push({ id: 'fresh', path: '/lessons/ge/topic-0/lesson-9/ru', title: 'Fresh' });
    preview = await s.acme.release('preview', next);
  });
  beforeEach(() => s.requests.splice(0));
  after(() => s?.close());

  test('changes: a folder resolves to its pages that differ from live, less exclude', async () => {
    const select = { folders: ['/lessons/ge/topic-0'], exclude: ['t0-l0-en'] };
    const changes = await core.channels.changes({ site: 'acme', preview, select });
    assert.deepEqual(ids(changes.selected), ['t0-l0-ru', 't0-l1-ru', 'fresh']);
    assert.deepEqual(
      changes.pages.map((page) => [page.id, page.change]),
      [
        ['t0-l0-ru', 'changed'],
        ['t0-l1-ru', 'changed'],
        ['fresh', 'new'],
      ],
    );
    assert.deepEqual(changes.onlyLive, [{ id: 'gone', path: '/lessons/ge/topic-0/old' }]);
  });

  test('changes: named pages are taken as they are; a page unchanged is sent, not counted as a change', async () => {
    const changes = await core.channels.changes({ site: 'acme', preview, select: { pages: ['t1-l0-ru', 'fresh'] } });
    assert.deepEqual(ids(changes.selected), ['fresh', 't1-l0-ru']);
    assert.deepEqual(ids(changes.pages), ['fresh']);
    assert.deepEqual(changes.onlyLive, []);
  });

  test('changes without select is unchanged: every page live lacks or renders otherwise', async () => {
    const changes = await core.channels.changes({ site: 'acme', preview });
    assert.equal(changes.selected, undefined);
    assert.equal(changes.pages.length, 6);
  });

  test('a shared part in a named folder is selected like any page there', async () => {
    const changes = await core.channels.changes({ site: 'acme', preview, select: { folders: ['/parts'] } });
    assert.deepEqual(
      changes.selected.map((page) => [page.id, page.shared]),
      [['header', 'header']],
    );
  });

  test('excludeFolders leaves a folder out of a named one; the nearest named folder decides', async () => {
    const select = { folders: ['/', '/lessons/ge/topic-0/lesson-1'], excludeFolders: ['/lessons/ge/topic-0'] };
    const changes = await core.channels.changes({ site: 'acme', preview, select });
    assert.deepEqual(ids(changes.selected), ['t0-l1-ru', 't2-l0-ru', 'header']);
    const unknown = await coreErrorOf(
      core.channels.changes({ site: 'acme', preview, select: { folders: ['/'], excludeFolders: ['/nowhere'] } }),
    );
    assert.equal(unknown.coreError.code, 'FOLDER_UNKNOWN');
  });

  test('the whole site is the folder `/`', async () => {
    const changes = await core.channels.changes({ site: 'acme', preview, select: { folders: ['/'] } });
    assert.equal(changes.selected.length, 6);
  });

  test('publish: the server resolves the selection, the publisher gets those pages with expect.preview', async () => {
    const select = { folders: ['/lessons/ge/topic-0', '/lessons/ge/topic-2'], exclude: ['fresh'] };
    const answer = await core.channels.publish({ site: 'acme', select, expect: { preview } });
    assert.deepEqual(answer.selected, [
      { id: 't0-l0-en', path: '/lessons/ge/topic-0/lesson-0/en' },
      { id: 't0-l0-ru', path: '/lessons/ge/topic-0/lesson-0/ru' },
      { id: 't0-l1-ru', path: '/lessons/ge/topic-0/lesson-1/ru' },
      { id: 't2-l0-ru', path: '/lessons/ge/topic-2/lesson-0/ru' },
    ]);
    const done = await core.operations.wait({ site: 'acme', id: answer.id, until: 'commit', timeoutMs: 30_000 });
    assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
    assert.equal(s.requests.length, 1);
    assert.deepEqual(s.requests[0].pages, ['t0-l0-en', 't0-l0-ru', 't0-l1-ru', 't2-l0-ru']);
    assert.deepEqual(s.requests[0].expect, { preview });
  });

  test('publish with pages, as before, answers no selection', async () => {
    const answer = await core.channels.publish({ site: 'acme', pages: ['fresh'], expect: { preview } });
    assert.equal(answer.selected, undefined);
    await core.operations.wait({ site: 'acme', id: answer.id, until: 'commit', timeoutMs: 30_000 });
    assert.deepEqual(s.requests[0].pages, ['fresh']);
  });

  test('a retry answers the same operation and pages after live changed; another request is refused', async () => {
    const request = {
      site: 'acme',
      select: { folders: ['/lessons/ge/topic-2'] },
      expect: { preview },
      idempotencyKey: 'retry-select-1',
    };
    const first = await core.channels.publish(request);
    await core.operations.wait({ site: 'acme', id: first.id, until: 'commit', timeoutMs: 30_000 });
    const live = await s.acme.release('live', edited(lessonPages(), ['t2-l0-ru']));
    try {
      const again = await core.channels.publish(request);
      assert.equal(again.id, first.id);
      assert.deepEqual(again.selected, first.selected);
      assert.deepEqual(ids(first.selected), ['t2-l0-ru']);
      const other = { ...request, select: { folders: ['/lessons/ge/topic-0'] } };
      const failure = await coreErrorOf(core.channels.publish(other));
      assert.equal(failure.coreError.code, 'IDEMPOTENCY_CONFLICT');
    } finally {
      assert.ok(live);
      await s.acme.release('live', [...lessonPages(), { id: 'gone', path: '/lessons/ge/topic-0/old', title: 'Old' }]);
    }
  });

  test('refused: preview moved on, nothing to publish, unknown page or folder, pages and select', async () => {
    const stale = `sr_${'0'.repeat(32)}`;
    const cases = [
      [{ select: { folders: ['/lessons'] }, expect: { preview: stale } }, 'PREVIEW_CHANGED'],
      [{ select: { folders: ['/lessons/ge/topic-1'] }, expect: { preview } }, 'NOTHING_SELECTED'],
      [
        {
          select: { folders: ['/lessons/ge/topic-0'], exclude: ['t0-l0-ru', 't0-l0-en', 't0-l1-ru', 'fresh'] },
          expect: { preview },
        },
        'NOTHING_SELECTED',
      ],
      [{ select: { pages: ['nope'] }, expect: { preview } }, 'PAGE_NOT_IN_PREVIEW'],
      [{ select: { pages: ['gone'] }, expect: { preview } }, 'PAGE_NOT_IN_PREVIEW'],
      [{ select: { folders: ['/nowhere'] }, expect: { preview } }, 'FOLDER_UNKNOWN'],
      [{ select: { exclude: ['fresh'] }, expect: { preview } }, 'INVALID_INPUT'],
      [{ pages: ['fresh'], select: { pages: ['fresh'] }, expect: { preview } }, 'INVALID_INPUT'],
    ];
    for (const [input, code] of cases) {
      const failure = await coreErrorOf(core.channels.publish({ site: 'acme', ...input }));
      assert.equal(failure.coreError.code, code, JSON.stringify(input));
    }
    const changes = await coreErrorOf(
      core.channels.changes({ site: 'acme', preview: stale, select: { folders: ['/'] } }),
    );
    assert.equal(changes.coreError.code, 'PREVIEW_CHANGED');
    assert.equal(s.requests.length, 0, 'nothing reached the publisher');
  });
});

describe('pages.* and select: roles and tenancy', () => {
  let s;
  let preview;
  const callerOf = (grant) => createCaller(s.runtime, { grant });

  before(async () => {
    s = await pagesTreeSite();
    await s.acme.release('live', lessonPages());
    preview = await s.acme.release('preview', edited(lessonPages(), ['t0-l0-ru']));
    await s.other.release('preview', [{ id: 'secret', path: '/other/secret', title: 'Other organisation' }]);
  });
  after(() => s?.close());

  const reads = (core, site, preview) => [
    core.pages.tree({ site, path: '/' }),
    core.pages.list({ site }),
    core.pages.search({ site, q: 'a' }),
    core.channels.changes({ site, preview, select: { folders: ['/'] } }),
  ];

  test('every role of the organisation reads, the ci key too', async () => {
    for (const role of ['admin', 'developer', 'author', 'ci']) {
      const answers = await Promise.all(reads(callerOf(asRole('acme', role)), 'acme', preview));
      assert.equal(answers[0].folder.pages, 17, role);
    }
  });

  test('another organisation is FORBIDDEN, no grant UNAUTHORIZED; nothing of the other site leaks', async () => {
    for (const call of reads(callerOf(asRole('acme', 'admin')), 'other', preview)) {
      assert.equal((await coreErrorOf(call)).coreError.code, 'FORBIDDEN');
    }
    for (const call of reads(callerOf(null), 'acme', preview)) {
      assert.equal((await coreErrorOf(call)).coreError.code, 'UNAUTHORIZED');
    }
    const restricted = callerOf(asRole('acme', 'admin', { sites: ['elsewhere'] }));
    assert.equal((await coreErrorOf(restricted.pages.tree({ site: 'acme', path: '/' }))).coreError.code, 'FORBIDDEN');
    const own = await callerOf(asRole('other', 'author')).pages.list({ site: 'other' });
    assert.deepEqual(ids(own.pages), ['secret']);
    const acme = await callerOf(asRole('acme', 'author')).pages.search({ site: 'acme', q: 'secret' });
    assert.equal(acme.total, 0);
  });

  test('publishing a selection needs publish.live: ci and a developer without live are ROLE_FORBIDS', async () => {
    const input = { site: 'acme', select: { folders: ['/'] }, expect: { preview } };
    for (const grant of [asRole('acme', 'ci'), asRole('acme', 'developer')]) {
      assert.equal((await coreErrorOf(callerOf(grant).channels.publish(input))).coreError.code, 'ROLE_FORBIDS');
    }
    assert.equal(
      (await coreErrorOf(callerOf(asRole('other', 'admin')).channels.publish(input))).coreError.code,
      'FORBIDDEN',
    );
    const answer = await callerOf(asRole('acme', 'author')).channels.publish(input);
    assert.deepEqual(ids(answer.selected), ['t0-l0-ru']);
  });
});
