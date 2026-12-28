// `channels.changes` with `detail`: moves, pages only on live, headers and footers, the three cases of code, long
// lists and the releases that move while they are read (docs/contracts/release-diff.md).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { detailedChanges } from '../../dist/core/channels/change-detail.js';
import { createCaller } from '../../dist/core/index.js';
import { asRole, coreErrorOf } from './helpers.js';
import { CODE, HEADER } from './pages-tree-site.js';
import { codesOf, newItem, pageIn, releaseDetailSite } from './release-detail-site.js';

const NEW_CODE = `cd_${'d'.repeat(64)}`;

let s;
before(async () => {
  s = await releaseDetailSite();
  await s.acme.writeCode({ header: '/parts/new-header' }, NEW_CODE);
});
after(() => s?.close());

describe('pages', () => {
  test('a move says which address the page leaves, and who takes it', async () => {
    const live = [await s.page('a', { path: '/a' }), await s.page('b', { path: '/b' })];
    const preview = [await s.page('a', { path: '/b' }), await s.page('b', { path: '/c' })];
    const answer = await s.changes(live, preview);
    const [a, b] = [pageIn(answer, 'a'), pageIn(answer, 'b')];
    assert.deepEqual([a.change, a.path, a.livePath, a.livePathTakenBy], ['moved', '/b', '/a', null]);
    assert.deepEqual([b.change, b.path, b.livePath, b.livePathTakenBy], ['moved', '/c', '/b', 'a']);
    assert.equal(a.difference.other, 'none', 'it only moved');
    assert.deepEqual(
      answer.pages.map(({ change }) => change),
      ['changed', 'changed'],
    );
  });

  test('a page only on live stays after a publication, and is told as a row and a warning', async () => {
    const answer = await s.changes([await s.page('p'), await s.page('gone')], [await s.page('p')]);
    const [gone, ...more] = answer.detail.pages;
    assert.deepEqual(more, []);
    assert.deepEqual(
      [gone.id, gone.change, gone.path, gone.livePath, gone.difference],
      ['gone', 'live-only', '/gone', '/gone', null],
    );
    assert.equal(answer.detail.publication.onlyLive, 'stay');
    assert.deepEqual(codesOf(answer), ['PAGES_ONLY_ON_LIVE']);
  });

  test('another HTML contract changes every page, and the entries are told to be equal', async () => {
    const pages = [await s.page('p')];
    const answer = await s.changes(pages, pages, { liveOptions: { contract: 1 } });
    assert.deepEqual([answer.detail.releases.live.htmlContract, answer.detail.releases.preview.htmlContract], [1, 2]);
    assert.equal(pageIn(answer, 'p').difference.other, 'none');
  });

  test('select: the chosen pages alone, with the pages only on live in the named folders', async () => {
    const live = [await s.page('gone', { path: '/x/gone' }), await s.page('p', { path: '/x/p' }), await s.page('q')];
    const preview = [await s.page('p', { path: '/x/p', text: 'other' }), await s.page('q', { text: 'other' })];
    const answer = await s.changes(live, preview, { input: { select: { folders: ['/x'] } } });
    assert.deepEqual(
      answer.selected.map(({ id }) => id),
      ['p'],
    );
    assert.deepEqual(
      answer.detail.pages.map(({ id, change }) => [id, change]),
      [
        ['gone', 'live-only'],
        ['p', 'changed'],
      ],
    );
  });
});

describe('headers and footers', () => {
  const other = '/parts/other';

  test('each channel by its own code and overrides, with the pages that show the part', async () => {
    const parts = async (text) => [
      await s.page('header', { path: HEADER, text }),
      await s.page('other', { path: other, text }),
    ];
    const special = await s.page('special', { fields: { header: other } });
    const live = [...(await parts('1')), await s.page('p'), await s.page('q')];
    const answer = await s.changes(live, [...(await parts('2')), await s.page('p'), await s.page('q'), special]);
    assert.deepEqual(pageIn(answer, 'header').shared, {
      live: { slots: ['header'], pages: 3 },
      preview: { slots: ['header'], pages: 2 },
    });
    assert.deepEqual(pageIn(answer, 'other').shared, { live: null, preview: { slots: ['header'], pages: 1 } });
    assert.equal(pageIn(answer, 'special').shared, null);
  });

  test('a code whose records cannot be read: not known, and said', async () => {
    const unknown = `cd_${'e'.repeat(64)}`;
    const answer = await s.changes([await s.page('p')], [await s.page('p', { text: 'other' })], {
      liveOptions: { code: unknown },
    });
    assert.deepEqual([answer.detail.partsKnown, answer.detail.complete], [false, false]);
    assert.equal(pageIn(answer, 'p').shared, null);
    assert.deepEqual(codesOf(answer), ['PARTS_NOT_KNOWN']);
  });
});

describe('what a publication does about code', () => {
  const cases = [
    ['no new code', {}, 'pages-only', null, 'stay', true],
    ['prepared for new code', { record: { prepared_for_code: NEW_CODE } }, 'pages-and-code', NEW_CODE, 'stay', true],
    ['prepared for code that is live now', { record: { prepared_for_code: CODE } }, 'pages-only', null, 'stay', true],
    ['new code waits', { update: 'migration', code: NEW_CODE }, 'code-waits', NEW_CODE, 'removed-with-the-code', false],
    ['a migration whose code is live', { update: 'migration' }, 'pages-only', null, 'stay', true],
  ];
  for (const [name, previewOptions, code, newCode, onlyLive, sameCode] of cases) {
    test(`${name}: ${code}`, async () => {
      const { detail } = await s.changes([await s.page('p')], [await s.page('p')], { previewOptions });
      assert.deepEqual(detail.publication, { code, newCode, onlyLive, blocked: [] });
      assert.equal(detail.sameCode, sameCode);
    });
  }

  test('live runs other code than the preview was built on: known now to be refused', async () => {
    const { detail } = await s.changes([await s.page('p')], [await s.page('p')], { liveOptions: { code: NEW_CODE } });
    assert.equal(detail.publication.code, 'pages-only');
    assert.deepEqual(detail.publication.blocked, [{ code: 'CODE_CHANGED', source: null }]);
  });

  test('while code waits, a page made from the same is told so, although its stored HTML differs', async () => {
    const live = [await s.page('p'), await s.page('q')];
    const built = [{ ...live[0], body: 'by-new-code' }, await s.page('q', { text: 'other' })];
    const answer = await s.changes(live, built, { previewOptions: { update: 'migration', code: NEW_CODE } });
    assert.deepEqual(
      ['p', 'q'].map((id) => pageIn(answer, id).difference.sameInputs),
      [true, false],
    );
  });

  test('nothing is live: every page is new, and nothing is said of a publication', async () => {
    const empty = await releaseDetailSite();
    try {
      const { detail, live } = await empty.changes(null, [await empty.page('p')]);
      assert.deepEqual([live, detail.releases.live, detail.sameCode, detail.publication], [null, null, null, null]);
      assert.deepEqual(
        detail.pages.map(({ change, difference }) => [change, difference]),
        [['new', null]],
      );
    } finally {
      await empty.close();
    }
  });
});

describe('long lists and releases that move', () => {
  const many = async (count, options) => {
    const names = Array.from({ length: count }, (_, at) => `p${String(at).padStart(3, '0')}`);
    return Promise.all(names.map((id) => s.page(id, options)));
  };
  const ask = (preview, more) => s.as().channels.changes({ site: 'acme', preview, detail: true, ...more });

  test('a cursor goes on to the end, each page once', async () => {
    await s.acme.release('live', [...(await many(6)), await s.page('gone')]);
    const preview = await s.acme.release('preview', await many(6, { text: 'other' }));
    const seen = [];
    let cursor;
    do {
      const { detail } = await ask(preview, { limit: 3, ...(cursor ? { cursor } : {}) });
      assert.equal(detail.total, 7);
      seen.push(detail.pages.map(({ id }) => id));
      cursor = detail.cursor;
    } while (cursor);
    assert.deepEqual(seen, [['gone', 'p000', 'p001'], ['p002', 'p003', 'p004'], ['p005']]);
  });

  test('a cursor of another live, another preview or another list is refused', async () => {
    await s.acme.release('live', await many(3));
    const pages = await many(3, { text: 'other' });
    const preview = await s.acme.release('preview', pages);
    const { cursor } = (await ask(preview, { limit: 1 })).detail;
    const codeOf = async (work) => (await coreErrorOf(work)).coreError.code;
    assert.equal(await codeOf(ask(preview, { cursor, select: { folders: ['/'] } })), 'CURSOR_INVALID');
    await s.acme.release('live', await many(3));
    assert.equal(await codeOf(ask(preview, { cursor })), 'CURSOR_STALE');
    await s.acme.release('preview', pages);
    assert.equal(await codeOf(ask(preview, { cursor })), 'PREVIEW_CHANGED');
  });

  /** Answers through a store that calls `onGet` before each read. */
  async function through(onGet, input) {
    const [site] = await s.runtime.sites();
    const config = await s.runtime.siteSettings('acme');
    const ctx = { runtime: s.runtime, grant: asRole('acme', 'author') };
    const reads = { ctx, runtime: s.runtime, site, config, store: await s.watched(onGet) };
    return detailedChanges(reads, { site: 'acme', detail: true, ...input });
  }

  test('a ref that moves while the only answer is made is told in it', async () => {
    const pages = await many(2);
    const live = await s.acme.release('live', pages);
    const preview = await s.acme.release('preview', await many(2, { text: 'other' }));
    let isMoved = false;
    const answer = await through(
      async (key) => {
        if (key.startsWith('refs/') || isMoved) return;
        isMoved = true;
        await s.acme.release('live', pages);
        await s.acme.release('preview', pages);
      },
      { preview },
    );
    assert.deepEqual(codesOf(answer), ['PREVIEW_MOVED', 'LIVE_MOVED']);
    assert.deepEqual([answer.detail.releases.preview.id, answer.detail.releases.live.id], [preview, live]);
    assert.deepEqual(
      answer.detail.pages.map(({ change }) => change),
      ['changed', 'changed'],
    );
  });

  test('300 changed pages with pictures: three answers, and two records a page at most', async () => {
    const item = newItem();
    const [before, now] = [[], []];
    for (let at = 0; at < 300; at += 1) {
      const id = `p${at}`;
      before.push(await s.page(id, { items: Array(2).fill(`${item}@${at + 1}`) }));
      now.push(await s.page(id, { items: [`${item}@${at + 1}`] }));
    }
    await s.acme.release('live', before);
    const preview = await s.acme.release('preview', now);
    const reads = {};
    const kindOf = (key) =>
      key
        .split('/')
        .slice(0, key.startsWith('bindings/') ? 1 : -1)
        .join('/') || key;
    const count = (key) => (reads[kindOf(key)] = (reads[kindOf(key)] ?? 0) + 1);
    let cursor;
    const perAnswer = [];
    do {
      const from = reads.bindings ?? 0;
      const { detail } = await through(count, { preview, ...(cursor ? { cursor } : {}) });
      assert.equal(detail.pages.length, 100);
      perAnswer.push(reads.bindings - from);
      cursor = detail.cursor;
    } while (cursor);
    assert.deepEqual(perAnswer, [200, 200, 200]);
    const { bindings, refs, ...others } = reads;
    assert.deepEqual([bindings, refs], [600, 12], 'two refs before and two after each answer');
    const rest = Object.values(others).reduce((sum, n) => sum + n, 0);
    assert.ok(rest <= 12, `the releases and codes once, and the catalog's root: ${JSON.stringify(others)}`);
  });
});

describe('access', () => {
  test('the site must be readable; another organisation and no grant are refused', async () => {
    await s.acme.release('live', [await s.page('p')]);
    const preview = await s.acme.release('preview', [await s.page('p', { text: 'other' })]);
    const ask = (grant) => createCaller(s.runtime, { grant }).channels.changes({ site: 'acme', preview, detail: true });
    for (const role of ['admin', 'developer', 'author', 'ci']) {
      assert.equal((await ask(asRole('acme', role))).detail.total, 1, role);
    }
    assert.equal((await coreErrorOf(ask(asRole('other', 'admin')))).coreError.code, 'FORBIDDEN');
    assert.equal((await coreErrorOf(ask(null))).coreError.code, 'UNAUTHORIZED');
  });
});
