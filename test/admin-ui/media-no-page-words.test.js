// What Media says of the files that stand on no page (admin-ui/src/screens/media/no-page-words.ts), and the address of
// that list (no-page-route.ts): never more than was read, and never that a file is of no use.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const words = await importSource('screens/media/no-page-words.ts');
const { parseNoPageQuery, noPageQuery } = await importSource('no-page-route.ts');
const { mediaHash, parseRoute } = await importSource('routes.ts');

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const row = (path, bytes, days, kind = 'image') => ({
  ...{ id: `as_${path}`, path, kind, title: path, original: null },
  current: { n: 1, bytes, at: new Date(NOW - days * DAY).toISOString() },
});
const release = (pages) => ({ state: 'read', release: 'sr_1', pages });
const NONE = { state: 'none', release: null, pages: null };
const UNREAD = { state: 'unread', release: 'sr_2', pages: null };

function answer(items, more = {}) {
  const bytes = items.reduce((sum, { current }) => sum + current.bytes, 0);
  return { live: release(12), preview: release(14), complete: true, total: items.length, bytes, items, ...more };
}
const TWO = [row('a', 10, 30), row('b', 1000, 30)];

describe('the order', () => {
  test('is by size, then by path, and what is new stands apart', () => {
    const items = [row('small', 1, 90), row('new', 900, 6.9), row('b', 50, 8), row('a', 50, 7.1), row('newer', 990, 0)];
    const { older, newer } = words.apart(items, NOW);
    assert.deepEqual(
      older.map(({ path }) => path),
      ['a', 'b', 'small'],
    );
    assert.deepEqual(
      newer.map(({ path }) => path),
      ['newer', 'new'],
    );
  });
});

describe('the sentence', () => {
  test('names the pages of both places', () => {
    const text =
      'Looked at 12 pages of the live site and 14 pages of the preview: no reference to these 2 pictures was found.';
    assert.equal(words.foundText(answer(TWO)), text);
    const one = answer([row('a', 10, 30, 'file')], { live: release(1) });
    assert.match(
      words.foundText(one),
      /^Looked at 1 page of the live site and .*: no reference to this file was found[.]$/,
    );
  });

  test('says which place has no page', () => {
    assert.match(
      words.foundText(answer(TWO, { live: NONE })),
      /^Looked at 14 pages of the preview: .* Nothing is published yet[.]$/,
    );
    assert.match(words.foundText(answer(TWO, { live: release(0) })), /The live site has no page yet[.]$/);
    assert.match(
      words.foundText(answer(TWO, { preview: NONE })),
      /^Looked at 12 pages of the live site: .* There is no preview yet[.]$/,
    );
    assert.match(words.foundText(answer(TWO, { preview: release(0) })), /The preview has no page[.]$/);
  });

  test('of an empty answer claims every file only when the selection is known to have some', () => {
    const none = answer([]);
    const looked = 'Looked at 12 pages of the live site and 14 pages of the preview:';
    assert.equal(words.noneText(none, 3, true), `${looked} every file in Media is on at least one of them.`);
    assert.equal(words.noneText(none, 3, false), `${looked} every file of this selection is on at least one of them.`);
    assert.doesNotMatch(words.noneText(none, null, false), /every/);
  });

  test('of the sizes does not call them space that is won', () => {
    assert.match(
      words.sumText(answer(TWO)),
      /^The current versions together: 1 KB[.] That is not the space they take/i,
    );
    assert.match(words.sumText(answer([TWO[0]])), /^Its current version has 10 bytes[.]/);
  });
});

describe('no list', () => {
  const unknown = { complete: false, total: null, bytes: null };

  test('when a release was not read, and it is named', () => {
    const live = words.noListText(answer([], { live: UNREAD, ...unknown }));
    assert.equal(live, 'the live site could not be read, and any file may stand there.');
    const both = words.noListText(answer([], { live: UNREAD, preview: UNREAD, ...unknown }));
    assert.match(both, /the live site and the preview could not be read/);
    assert.match(
      words.noListText(answer(TWO, { preview: UNREAD })),
      /the preview could not be read/,
      'whatever is told',
    );
  });

  test('when nobody knows how many there are, or there was no page to look at', () => {
    assert.match(words.noListText(answer([], unknown)), /could not tell/);
    for (const items of [[], TWO])
      assert.match(words.noListText(answer(items, { complete: false })), /could not tell/, 'not all, and not how many');
    assert.equal(words.noListText(answer(TWO, { complete: false, total: 9 })), null, 'a cut list is one');
    for (const live of [NONE, release(0)]) {
      const text = words.noListText(answer(TWO, { live, preview: NONE }));
      assert.match(text, /the site has no page yet/);
    }
    assert.equal(words.noListText(answer(TWO, { live: NONE })), null);
  });
});

test('a list that is cut says so, with the way to a whole one', () => {
  const cut = answer(TWO, { total: 6010, complete: false });
  assert.equal(words.isCut(cut), true);
  assert.equal(words.isCut(answer(TWO)), false);
  assert.match(words.foundText(cut), /: no reference to 6,010 files was found[.]$/);
  const text = 'the server names the 2 with the oldest current version of 6,010. Narrow it by folder, kind or tag.';
  assert.equal(words.cutText(cut), text);
});

test('no text calls a file unused or speaks of deleting it', () => {
  const answers = [answer(TWO), answer([]), answer(TWO, { live: UNREAD }), answer(TWO, { total: 9, complete: false })];
  const texts = answers.flatMap((told) => [
    ...[words.foundText(told), words.noneText(told, 1, true), words.noListText(told) ?? '', words.cutText(told)],
    words.sumText(told),
  ]);
  for (const text of [...texts, ...words.NOT_LOOKED_AT]) assert.doesNotMatch(text, /unused|delet|remov|safe|free/i);
});

describe('the address', () => {
  const EVERY = { folder: '', kind: '', tag: '' };

  test('holds all that narrows the list, beside an open item too', () => {
    const route = { folder: 'signs/old', kind: 'image', tag: 'a & b' };
    const hash = mediaHash('learn', 'as_1', route);
    assert.equal(hash, '#/sites/learn/media/as_1?pages=none&folder=signs/old&kind=image&tag=a%20%26%20b');
    const parsed = parseRoute(hash);
    assert.deepEqual(parsed.route.noPage, route);
    assert.deepEqual([parsed.route.sub, parsed.canonical], ['as_1', null]);
    assert.equal(mediaHash('learn', null, null), '#/sites/learn/media');
  });

  test('without the filter is the plain one, and what the server cannot take is left out', () => {
    assert.equal(parseNoPageQuery('folder=signs'), null);
    assert.equal(parseRoute('#/sites/learn/media?folder=signs').canonical, '#/sites/learn/media');
    assert.deepEqual(parseNoPageQuery('pages=none&folder=../x&kind=nope&tag=%20'), EVERY);
    assert.equal(noPageQuery(EVERY), 'pages=none');
    const { route, canonical } = parseRoute('#/sites/learn/media?pages=none&folder=A');
    assert.deepEqual([route.noPage, canonical], [EVERY, '#/sites/learn/media?pages=none']);
    assert.equal(parseRoute('#/sites/learn/code?pages=none').canonical, '#/sites/learn/code');
  });
});
