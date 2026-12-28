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
      live: { slots: ['header'], pages: 3, present: true },
      preview: { slots: ['header'], pages: 2, present: true },
    });
    assert.deepEqual(pageIn(answer, 'other').shared, {
      live: null,
      preview: { slots: ['header'], pages: 1, present: true },
    });
    assert.equal(pageIn(answer, 'special').shared, null);
  });

  /** The changes where the page `p` takes `/x` for its header on the sides named; `x`: where the page `x` is. */
  async function withOverride({ live, preview, x = {}, input }) {
    const side = async (isOver, text, hasX) => {
      const p = await s.page('p', { text, ...(isOver ? { fields: { header: '/x' } } : {}) });
      return hasX ? [p, await s.page('x')] : [p];
    };
    return s.changes(await side(live, '1', true), await side(preview, '2', x.preview ?? true), { input });
  }

  test('an equal page that becomes a header has a row and a warning: its address goes', async () => {
    const answer = await withOverride({ live: false, preview: true });
    const x = pageIn(answer, 'x');
    assert.deepEqual([x.change, x.difference.other], ['role', 'none']);
    assert.deepEqual(x.shared, { live: null, preview: { slots: ['header'], pages: 1, present: true } });
    assert.deepEqual(codesOf(answer), ['PAGE_BECOMES_PART x']);
    assert.deepEqual(
      answer.pages.map(({ id }) => id),
      ['p'],
      'a publication sends the page with the field alone',
    );
  });

  test('the reverse gives it an address; the same role on both sides is no row', async () => {
    const answer = await withOverride({ live: true, preview: false });
    assert.equal(pageIn(answer, 'x').change, 'role');
    assert.deepEqual(codesOf(answer), ['PART_BECOMES_PAGE x']);
    const same = await withOverride({ live: true, preview: true });
    assert.deepEqual([pageIn(same, 'x'), codesOf(same)], [undefined, []]);
  });

  test('a page only on live stays at its address, and loses it to a field of the preview all the same', async () => {
    const answer = await withOverride({ live: false, preview: true, x: { preview: false } });
    assert.equal(pageIn(answer, 'x').change, 'live-only');
    assert.deepEqual(codesOf(answer), ['PAGE_BECOMES_PART x', 'PAGES_ONLY_ON_LIVE']);
  });

  test('a selection never leaves the role out', async () => {
    const answer = await withOverride({ live: false, preview: true, input: { select: { pages: ['p'] } } });
    assert.deepEqual(
      answer.detail.pages.map(({ id, change }) => [id, change]),
      [
        ['p', 'changed'],
        ['x', 'role'],
      ],
    );
  });

  const whenOf = (answer, code) => answer.detail.warnings.find((warning) => warning.code === code)?.when;

  test('a page that moves in the preview but is not selected is judged where it stays: it becomes the header', async () => {
    const live = [await s.page('p'), await s.page('x')];
    const preview = [await s.page('p', { fields: { header: '/x' } }), await s.page('x', { path: '/y' })];
    const chosen = await s.changes(live, preview, { input: { select: { pages: ['p'] } } });
    assert.deepEqual(codesOf(chosen), ['PAGE_BECOMES_PART x']);
    assert.deepEqual(whenOf(chosen, 'PAGE_BECOMES_PART'), ['pages']);
    assert.equal(pageIn(chosen, 'x').change, 'moved');
    const all = await s.changes(live, preview);
    assert.deepEqual(codesOf(all), [], 'with its move published it is no header');
  });

  test('a selection without the page that names it changes no role', async () => {
    const live = [await s.page('p'), await s.page('q'), await s.page('x')];
    const over = await s.page('p', { fields: { header: '/x' } });
    const preview = [over, await s.page('q', { text: 'other' }), await s.page('x')];
    const answer = await s.changes(live, preview, { input: { select: { pages: ['q'] } } });
    assert.deepEqual(codesOf(answer), []);
    assert.deepEqual(
      answer.detail.pages.map(({ id }) => id),
      ['q'],
    );
  });

  test('waiting code that names another header: told with the results in which it counts', async () => {
    const pages = [await s.page('p'), await s.page('new-header', { path: '/parts/new-header' })];
    const answer = await s.changes(pages, pages, { previewOptions: { update: 'migration', code: NEW_CODE } });
    assert.deepEqual(codesOf(answer), ['PAGE_BECOMES_PART new-header']);
    assert.deepEqual(whenOf(answer, 'PAGE_BECOMES_PART'), ['new-code', 'migration']);
    const named = await s.changes(pages, pages, { previewOptions: { record: { prepared_for_code: NEW_CODE } } });
    assert.deepEqual(whenOf(named, 'PAGE_BECOMES_PART'), ['new-code']);
  });

  test('pages that name a header the release does not have are counted as names, and it is told to be absent', async () => {
    const answer = await s.changes([await s.page('x')], [await s.page('p', { fields: { header: '/x' } })]);
    assert.deepEqual(pageIn(answer, 'x').shared.preview, { slots: ['header'], pages: 1, present: false });
  });

  test('another header field is another content of the page, whatever its pictures do', async () => {
    const live = [await s.page('p', { items: [`${newItem()}@1`] })];
    const answer = await s.changes(live, [await s.page('p', { fields: { header: '/nowhere' } })]);
    assert.equal(pageIn(answer, 'p').difference.other, 'differs');
  });

  test('a code whose records cannot be read: not known, and said', async () => {
    const unknown = `cd_${'e'.repeat(64)}`;
    const answer = await s.changes([await s.page('p')], [await s.page('p', { text: 'other' })], {
      liveOptions: { code: unknown },
    });
    assert.deepEqual([answer.detail.partsKnown, answer.detail.complete], [false, false]);
    assert.equal(pageIn(answer, 'p').shared, null);
    assert.deepEqual(codesOf(answer), ['PARTS_NOT_KNOWN', 'ADDRESSES_NOT_KNOWN']);
    assert.equal(answer.detail.addressesGone, null);
  });
});

describe('public addresses that are no pages', () => {
  const query = (targets, sitemap) =>
    [
      'version: 1',
      'indices:',
      ...targets.flatMap((target, at) => [
        `  i${at}:`,
        "    include: ['/**']",
        `    target: ${target}`,
        '    properties: [title]',
      ]),
      ...(sitemap ? ['sitemap:', '  source: i0', `  target: ${sitemap}`] : []),
      '',
    ].join('\n');
  const code = (letter) => `cd_${letter.repeat(64)}`;
  const [WITH, WITHOUT, BROKEN] = [code('1'), code('2'), code('3')];
  const digest = `sha256:${'0'.repeat(64)}`;
  const onLive = {
    code: WITH,
    record: {
      indexes: { '/a.json': { digest, rows: 0, columns: [] }, '/b.json': { digest, rows: 0, columns: [] } },
      sitemap: { digest, origin: 'https://www.example.com', urls: 1, target: '/map.xml' },
    },
  };

  before(async () => {
    const head = { icon: 'icons/site.png' };
    await s.acme.writeCode(null, WITH, { head, query: query(['/a.json', '/b.json'], '/map.xml'), access: 'one' });
    await s.acme.writeCode(null, WITHOUT, { query: query(['/b.json', '/c.json']), access: 'two' });
    await s.acme.writeCode(null, BROKEN, { query: 'version: nothing' });
  });
  after(() => Object.assign(s.settings, { sitemapOrigin: undefined }));

  const goneIn = async (previewOptions, pages = {}) => {
    const answer = await s.changes(pages.live ?? [await s.page('p')], pages.preview ?? [await s.page('p')], {
      liveOptions: onLive,
      previewOptions,
    });
    return { answer, gone: answer.detail.addressesGone };
  };

  test('an index, the sitemap and the icon that new code no longer has, with the results they go in', async () => {
    s.settings.sitemapOrigin = 'https://www.example.com';
    const { answer, gone } = await goneIn({ code: WITHOUT, update: 'migration' });
    const when = ['new-code', 'migration'];
    assert.deepEqual(gone, [
      { path: '/a.json', kind: 'index', when },
      { path: '/favicon.ico', kind: 'icon', when },
      { path: '/map.xml', kind: 'sitemap', when },
    ]);
    const told = answer.detail.warnings.filter(({ page }) => page === null);
    assert.deepEqual(told, [
      { code: 'PUBLIC_ADDRESS_GONE', page: null, when },
      { code: 'ACCESS_RULES_DIFFER', page: null, when },
    ]);
  });

  test('live keeps its code: every address stays, but the sitemap of a site without its origin goes', async () => {
    s.settings.sitemapOrigin = 'https://www.example.com';
    const kept = await goneIn({ code: WITH });
    assert.deepEqual([kept.gone, codesOf(kept.answer)], [[], []]);
    s.settings.sitemapOrigin = null;
    const { answer, gone } = await goneIn({ code: WITH });
    assert.deepEqual(gone, [{ path: '/map.xml', kind: 'sitemap', when: ['pages'] }]);
    assert.deepEqual(codesOf(answer), ['PUBLIC_ADDRESS_GONE']);
  });

  test('a page /index beside the root page: their one plain address answers neither', async () => {
    s.settings.sitemapOrigin = 'https://www.example.com';
    const root = await s.page('root', { path: '/' });
    const both = { live: [root], preview: [root, await s.page('index', { path: '/index' })] };
    const { gone } = await goneIn({ code: WITH }, both);
    assert.deepEqual(gone, [{ path: '/index.plain.html', kind: 'plain', when: ['pages'] }]);
    const moved = { live: [root], preview: [{ ...root, path: '/start' }] };
    assert.deepEqual((await goneIn({ code: WITH }, moved)).gone, [], 'gone with its page, which is told');
  });

  test('a query.yaml that cannot be read: not known, never none', async () => {
    const { answer, gone } = await goneIn({ record: { prepared_for_code: BROKEN }, code: WITH });
    assert.equal(gone, null);
    assert.ok(codesOf(answer).includes('ADDRESSES_NOT_KNOWN'));
    assert.equal(answer.detail.complete, false);
  });
});

describe('what a publication does about code', () => {
  const cases = [
    ['no new code', {}, 'pages-only', null, 'stay', true],
    ['prepared for new code', { record: { prepared_for_code: NEW_CODE } }, 'pages-and-code', NEW_CODE, 'stay', true],
    ['prepared for code that is live now', { record: { prepared_for_code: CODE } }, 'pages-only', null, 'stay', true],
    ['new code waits', { update: 'migration', code: NEW_CODE }, 'code-waits', NEW_CODE, 'removed-by-migration', false],
    ['a migration on the code live has', { update: 'migration' }, 'pages-only', null, 'removed-by-migration', true],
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

  /**
   * A runtime that keeps nothing from before. The settings of the site are not read through it: a part of an answer
   * that opened a store of its own would be read past the counted one.
   */
  const ownRuntime = () => ({ ...s.runtime, siteSettings: () => assert.fail('a second store for one answer') });

  /** Answers through a store that calls `onGet` before each read. */
  async function through(onGet, input, { onOther, runtime = ownRuntime() } = {}) {
    const [site] = await s.runtime.sites();
    const config = await s.runtime.siteSettings('acme');
    const ctx = { runtime, grant: asRole('acme', 'author') };
    const reads = { ctx, runtime, site, config, store: await s.watched(onGet, onOther) };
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

  /** Both releases with 300 changed pages that show pictures. */
  async function threeHundred() {
    const item = newItem();
    const [before, now] = [[], []];
    for (let at = 0; at < 300; at += 1) {
      const id = `p${at}`;
      before.push(await s.page(id, { items: Array(2).fill(`${item}@${at + 1}`) }));
      now.push(await s.page(id, { items: [`${item}@${at + 1}`] }));
    }
    await s.acme.release('live', before);
    return s.acme.release('preview', now);
  }

  /** The keys each answer of a list reads, and every other call of the store. */
  async function readsOf(input) {
    const [answers, others] = [[], []];
    const runtime = ownRuntime();
    const onOther = (key, name) => others.push(`${name} ${key}`);
    let cursor;
    do {
      const keys = [];
      const answer = await through(
        (key) => keys.push(key),
        { ...input, ...(cursor ? { cursor } : {}) },
        { onOther, runtime },
      );
      answers.push({ keys, answer });
      cursor = answer.detail.cursor;
    } while (cursor);
    return { answers, others };
  }

  for (const [name, more] of [
    ['every page', {}],
    ['a selection of folders', { select: { folders: ['/'] } }],
    ['a selection of pages', { select: { pages: Array.from({ length: 300 }, (_, at) => `p${at}`) } }],
  ]) {
    test(`300 changed pages, ${name}: 200 records an answer, nothing twice, nothing written`, async () => {
      const preview = await threeHundred();
      const { answers, others } = await readsOf({ preview, ...more });
      assert.deepEqual(others, [], 'reads only');
      assert.deepEqual(
        answers.map(({ answer }) => answer.detail.pages.length),
        [100, 100, 100],
      );
      for (const [at, { keys }] of answers.entries()) {
        const records = keys.filter((key) => key.startsWith('bindings/'));
        assert.deepEqual([records.length, new Set(records).size], [200, 200], `answer ${at}`);
        assert.equal(keys.filter((key) => key.startsWith('refs/')).length, 4);
        const rest = keys.filter((key) => !/^(bindings|refs)\//.test(key));
        assert.equal(new Set(rest).size, rest.length, `read once: ${rest}`);
        const kept = rest.filter((key) => !key.startsWith('catalog/'));
        assert.equal(kept.length, at === 0 ? 6 : 0, 'the releases and the code are kept for the next answer');
      }
    });
  }

  test('with a selection the marks that were not asked for are told to be unknown', async () => {
    const preview = await s.acme.release('preview', [await s.page('p', { items: [`${newItem()}@1`], isKept: false })]);
    const answer = await ask(preview, { select: { pages: ['p'] } });
    assert.deepEqual(answer.detail.marks, { editsKnown: false, dataKnown: false });
    assert.equal((await ask(preview)).detail.marks, null);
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
