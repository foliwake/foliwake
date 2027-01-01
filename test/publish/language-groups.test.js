// Which pages are one page in several languages (`languages` in site.yaml), what each of them is sent with, and whose
// links a change makes other ones: by address, with a lookup for each folder and never a walk through the pages.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compileGlob, globMatches } from '@foliwake/release-formats/query';
import { parseAccessConfig } from '@foliwake/release-formats/access';
import {
  leftOutAmong,
  leftOutLines,
  leftOutReport,
  pagesWithOtherLinks,
} from '@foliwake/release-formats/language-changes';
import { groupOf, headLinks, placeOf, readerFacts, releaseGroupReads } from '@foliwake/release-formats/language-groups';
import { parseSiteConfig } from '@foliwake/release-formats/site-config';

const settingsOf = (folders, more = '', list = 'folders') =>
  parseSiteConfig(Buffer.from(`version: 1\nlanguages:\n${more}  ${list}: ${folders}\n`)).config.languages;
const THREE = settingsOf('{ /: en, /de: de, /uk: en-GB }', '  default: en\n');

/** Pages as a group reads them: path → `lang`, or `[lang, 'noindex']`. `asked`: every path that was looked up. */
function pagesOf(pages) {
  const asked = [];
  const page = (path) => {
    asked.push(path);
    if (!Object.hasOwn(pages, path)) return null;
    const [lang, robots] = [pages[path]].flat();
    return { lang, noindex: robots === 'noindex' };
  };
  return { page, asked };
}

const linksOf = (settings, pages, path) => {
  const reads = pagesOf(pages);
  return headLinks(settings, groupOf(settings, path, reads), path).map(({ hreflang, path: to }) => `${hreflang} ${to}`);
};
const factsOf = (settings, pages, path) => {
  const reads = pagesOf(pages);
  return readerFacts(groupOf(settings, path, reads), path).map(({ lang, path: to }) => `${lang} ${to}`);
};

test('a path is in the longest folder that has it, by whole segments; the rest of it names its group', () => {
  const nested = settingsOf('{ /: en, /de: de, /de/at: de-AT, /shop/fr: fr }');
  const place = (path) => {
    const found = placeOf(nested, path);
    return found && [found.folder.folder, found.rest];
  };
  assert.deepEqual(place('/'), ['/', '/']);
  assert.deepEqual(place('/prices'), ['/', '/prices']);
  assert.deepEqual(place('/de'), ['/de', '/']);
  assert.deepEqual(place('/de/prices/small'), ['/de', '/prices/small']);
  assert.deepEqual(place('/de-info'), ['/', '/de-info']);
  assert.deepEqual(place('/de/at'), ['/de/at', '/']);
  assert.deepEqual(place('/de/at/prices'), ['/de/at', '/prices']);
  assert.deepEqual(place('/de/atlas'), ['/de', '/atlas']);
  assert.deepEqual(place('/shop'), ['/', '/shop']);
  assert.deepEqual(place('/shop/fr/a'), ['/shop/fr', '/a']);
  const noRoot = settingsOf('{ /en: en, /de: de }');
  assert.equal(placeOf(noRoot, '/prices'), null);
  assert.equal(placeOf(noRoot, '/'), null);
  assert.deepEqual(linksOf(noRoot, { '/prices': 'en', '/en/prices': 'en', '/de/prices': 'de' }, '/prices'), []);
});

test('every member links every member, itself too, in the order of the tags, then x-default', () => {
  const pages = { '/prices': 'en', '/de/prices': 'de', '/uk/prices': 'en', '/': 'en', '/de': 'de', '/de/only': 'de' };
  const set = ['de /de/prices', 'en /prices', 'en-GB /uk/prices', 'x-default /prices'];
  for (const path of ['/prices', '/de/prices', '/uk/prices']) {
    assert.deepEqual(linksOf(THREE, pages, path), set, path);
    assert.deepEqual(factsOf(THREE, pages, path), set.slice(0, 3), path);
  }
  assert.deepEqual(linksOf(THREE, pages, '/'), ['de /de', 'en /', 'x-default /']);
  assert.deepEqual(linksOf(THREE, pages, '/de'), ['de /de', 'en /', 'x-default /']);
  assert.deepEqual(linksOf(THREE, pages, '/de/only'), [], 'a page alone links nothing, itself neither');
  assert.deepEqual(factsOf(THREE, pages, '/de/only'), []);
  assert.deepEqual(linksOf(THREE, pages, '/missing'), []);
  const noDefault = settingsOf('{ /: en, /de: de }');
  assert.deepEqual(linksOf(noDefault, pages, '/prices'), ['de /de/prices', 'en /prices']);
  assert.deepEqual(linksOf(THREE, { '/de/a': 'de', '/uk/a': 'en-GB' }, '/de/a'), ['de /de/a', 'en-GB /uk/a']);
});

test('a site whose addresses end with the language names endings, and is read the same way from the end', () => {
  const ENDINGS = settingsOf('{ /ru: ru, /en: en, /ka: ka }', '  default: ru\n', 'endings');
  const place = (settings, path) => {
    const found = placeOf(settings, path);
    return found && [found.folder.folder, found.rest];
  };
  assert.deepEqual(place(ENDINGS, '/lessons/signs/ru'), ['/ru', '/lessons/signs']);
  assert.deepEqual(place(ENDINGS, '/ru'), ['/ru', '/']);
  assert.equal(place(ENDINGS, '/lessons/signs'), null);
  assert.equal(place(ENDINGS, '/lessons/guru'), null, 'whole segments');
  assert.equal(place(ENDINGS, '/ru/lessons'), null, 'the end, not the start');
  const pages = { '/lessons/signs/ru': 'ru', '/lessons/signs/en': 'en', '/ru': 'ru', '/ka': 'ka', '/lessons/ka': 'ka' };
  const set = ['en /lessons/signs/en', 'ru /lessons/signs/ru', 'x-default /lessons/signs/ru'];
  assert.deepEqual(linksOf(ENDINGS, pages, '/lessons/signs/ru'), set);
  assert.deepEqual(linksOf(ENDINGS, pages, '/lessons/signs/en'), set);
  assert.deepEqual(linksOf(ENDINGS, pages, '/ka'), ['ka /ka', 'ru /ru', 'x-default /ru']);
  assert.deepEqual(linksOf(ENDINGS, pages, '/lessons/ka'), []);
  assert.deepEqual(refreshed({ '/a/ru': 'ru' }, { '/a/ru': 'ru', '/a/en': 'en' }, ENDINGS), ['/a/en', '/a/ru']);
  const [left] = leftOutAmong(ENDINGS, pagesOf({ '/a/en': null }), ['/a/en']);
  assert.match(leftOutLines(leftOutReport(ENDINGS, [left]))[0], /^1 page that ends in \/en \(\/a\/en\): no `lang`/);

  const plain = settingsOf('{ /: en, /de: de, /de/at: de-AT }', '', 'endings');
  assert.deepEqual(place(plain, '/prices'), ['/', '/prices']);
  assert.deepEqual(place(plain, '/prices/de/at'), ['/de/at', '/prices']);
  const mixed = { '/prices': 'en', '/prices/de': 'de', '/prices/de/at': 'de', '/': 'en', '/de': 'de' };
  assert.deepEqual(linksOf(plain, mixed, '/prices'), ['de /prices/de', 'de-AT /prices/de/at', 'en /prices']);
  assert.deepEqual(linksOf(plain, mixed, '/de'), ['de /de', 'en /']);
  assert.deepEqual(linksOf(plain, { '/de/x': 'en', '/de/x/de': 'de', '/x': 'en' }, '/de/x'), [
    'de /de/x/de',
    'en /de/x',
  ]);
});

test('a page in a folder is no page of another folder, so no link is one-sided', () => {
  const nested = settingsOf('{ /: en, /de: de, /fr: fr }');
  const pages = { '/de/x': 'de', '/fr/de/x': 'fr', '/x': 'en', '/fr/x': 'fr', '/de/de/x': 'de' };
  assert.deepEqual(linksOf(nested, pages, '/fr/de/x'), ['de /de/de/x', 'fr /fr/de/x']);
  assert.deepEqual(linksOf(nested, pages, '/de/x'), ['de /de/x', 'en /x', 'fr /fr/x']);
});

test('a page whose own lang is missing or another language is left out, and the others keep each other', () => {
  const pages = { '/a': 'en', '/de/a': null, '/uk/a': 'en-US', '/b': 'en', '/de/b': 'fr', '/uk/b': 'en' };
  assert.deepEqual(linksOf(THREE, pages, '/a'), ['en /a', 'en-GB /uk/a', 'x-default /a']);
  assert.deepEqual(linksOf(THREE, pages, '/de/a'), []);
  assert.deepEqual(factsOf(THREE, pages, '/de/a'), []);
  assert.deepEqual(linksOf(THREE, pages, '/de/b'), []);
  assert.deepEqual(factsOf(THREE, pages, '/b'), ['en /b', 'en-GB /uk/b']);
  const scripts = settingsOf('{ /: zh-Hans, /tw: zh-Hant, /sr: sr }');
  const written = { '/a': 'zh-Hans', '/tw/a': 'zh-TW', '/sr/a': 'sr-Latn', '/b': 'zh-Hans-CN', '/tw/b': 'zh-hant' };
  assert.deepEqual(linksOf(scripts, written, '/a'), ['sr /sr/a', 'zh-Hans /a']);
  assert.deepEqual(linksOf(scripts, written, '/b'), ['zh-Hans /b', 'zh-Hant /tw/b']);

  const left = leftOutAmong(THREE, pagesOf(pages), ['/a', '/de/a', '/de/b', '/uk/a', '/de/missing', '/de/c']);
  assert.deepEqual(
    left.map(({ folder, why, pages: count, examples }) => [folder.folder, why, count, examples]),
    [
      ['/de', 'no-lang', 1, ['/de/a']],
      ['/de', 'other-lang', 1, ['/de/b']],
    ],
  );
  const many = Object.fromEntries(Array.from({ length: 7 }, (_, n) => [`/de/p${n}`, null]));
  const [told] = leftOutAmong(THREE, pagesOf(many), Object.keys(many));
  assert.deepEqual([told.pages, told.examples], [7, ['/de/p0', '/de/p1', '/de/p2']]);
  assert.deepEqual(leftOutLines(leftOutReport(THREE, [told, left[1]])), [
    '7 pages in /de (/de/p0, /de/p1, /de/p2): no `lang`; write `lang: de`.',
    '1 page in /de (/de/b): its `lang` does not fit `lang: de`.',
    'No page in another language links these pages. ' +
      'Write `lang` in the front matter, or in a path mapping rule of the source.',
  ]);
});

test('search engines are sent no page that says noindex; the site code is told of it for its readers', () => {
  const pages = { '/a': 'en', '/de/a': ['de', 'noindex'], '/uk/a': 'en', '/b': ['en', 'noindex'], '/de/b': 'de' };
  assert.deepEqual(linksOf(THREE, pages, '/a'), ['en /a', 'en-GB /uk/a', 'x-default /a']);
  assert.deepEqual(linksOf(THREE, pages, '/de/a'), [], 'the page itself is not to be indexed');
  for (const path of ['/a', '/de/a', '/uk/a']) {
    assert.deepEqual(factsOf(THREE, pages, path), ['de /de/a', 'en /a', 'en-GB /uk/a'], path);
  }
  assert.deepEqual(linksOf(THREE, pages, '/de/b'), [], 'one page that may be indexed is no set');
  assert.deepEqual(factsOf(THREE, pages, '/de/b'), ['de /de/b', 'en /b']);
  const twoLeft = { '/c': ['en', 'noindex'], '/de/c': 'de', '/uk/c': 'en' };
  assert.deepEqual(linksOf(THREE, twoLeft, '/de/c'), ['de /de/c', 'en-GB /uk/c'], 'no x-default without its page');
});

/** A small generator, so that a failure can be run again. */
function numbers(seed) {
  let state = seed;
  return (below) => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return Math.floor(state / 2 ** 16) % below; // the high bits: the low ones repeat
  };
}

const MIXED = '{ /: en, /de: de, /de/at: de-AT, /fr: fr, /fr/de: fr-BE }';

for (const list of ['folders', 'endings']) {
  test(`links are mutual on any site with ${list}: what a page links, links it back with the same set`, () => {
    const settings = settingsOf(MIXED, '  default: de\n', list);
    const places = ['', '/de', '/de/at', '/fr', '/fr/de'];
    const rests = ['', '/a', '/de', '/de/a', '/at', '/at/a', '/fr/a', '/fr/de'];
    const langs = ['en', 'de', 'fr', 'de-AT', null, ['de', 'noindex'], ['fr', 'noindex']];
    const pathOf = (place, rest) => (list === 'folders' ? `${place}${rest}` : `${rest}${place}`) || '/';
    for (let seed = 1; seed <= 200; seed++) {
      const next = numbers(seed);
      const pages = {};
      for (const place of places) {
        for (const rest of rests) if (next(3) > 0) pages[pathOf(place, rest)] = langs[next(langs.length)];
      }
      for (const path of Object.keys(pages)) {
        const links = linksOf(settings, pages, path);
        const facts = factsOf(settings, pages, path);
        assert.notEqual(links.length, 1, `seed ${seed}: ${path}`);
        for (const link of links) {
          const [, to] = link.split(' ');
          assert.deepEqual(linksOf(settings, pages, to), links, `seed ${seed}: ${path} → ${to}`);
        }
        for (const fact of facts) {
          const [, to] = fact.split(' ');
          assert.deepEqual(factsOf(settings, pages, to), facts, `seed ${seed}: ${path} ⇢ ${to}`);
        }
      }
    }
  });
}

const entry = (lang, fields = {}) => ({ metadata: { ...(lang ? { lang } : {}), fields } });
const rulesOf = (text) => ({ state: 'rules', config: parseAccessConfig(Buffer.from(`version: 1\n${text}`)).config });

test('of a release, only its own pages that a stranger can open now are members', () => {
  const entries = {
    '/a': entry('en'),
    '/de/a': entry('de'),
    '/uk/a': entry('en', { robots: 'noindex' }),
    '/nav': entry('en'),
    '/de/nav': entry('de'),
    '/uk/nav': entry('en'),
    '/b': entry('en'),
    '/de/b': entry('de'),
  };
  const linksIn = (release, path, isDenied) => {
    const reads = releaseGroupReads(entries, { fragments: new Set(), closedWithoutRules: false, ...release }, isDenied);
    const group = groupOf(THREE, path, reads);
    return [headLinks(THREE, group, path).length, readerFacts(group, path).length];
  };
  const open = { access: { state: 'none' } };
  assert.deepEqual(linksIn(open, '/a'), [3, 3], 'two links and x-default; three counterparts');
  assert.deepEqual(linksIn({ ...open, fragments: new Set(['/de/nav']) }, '/nav'), [3, 2]);
  assert.deepEqual(linksIn({ ...open, fragments: new Set(['/de/nav']) }, '/de/nav'), [0, 0]);
  assert.deepEqual(linksIn({ ...open, closedWithoutRules: true }, '/a'), [0, 0], 'a Worker without access.yaml');
  assert.deepEqual(linksIn({ access: { state: 'unreadable', problem: 'access.yaml is missing' } }, '/a'), [0, 0]);
  const closesGerman = { access: rulesOf('allow: ["/**"]\ndeny: ["/de/**"]\n') };
  assert.deepEqual(linksIn(closesGerman, '/b'), [0, 0], 'its only counterpart is closed');
  assert.deepEqual(linksIn(closesGerman, '/a'), [0, 2]);
  const denied = compileGlob('/de/**');
  assert.deepEqual(
    linksIn(open, '/b', (path) => globMatches(denied, path)),
    [0, 0],
    'an emergency restriction',
  );
});

/** The pages that get other links when `before` becomes `after`, for the paths whose pages differ. */
function refreshed(before, after, settings = THREE) {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [...paths].filter((path) => JSON.stringify(before[path]) !== JSON.stringify(after[path]));
  return pagesWithOtherLinks(settings, pagesOf(before), pagesOf(after), changed);
}

test('a change refreshes exactly the pages that are sent with other links or facts', () => {
  const two = { '/a': 'en', '/de/a': 'de' };
  const three = { ...two, '/uk/a': 'en' };
  assert.deepEqual(refreshed({}, { '/a': 'en' }), [], 'the first language of a page');
  assert.deepEqual(refreshed({ '/a': 'en' }, two), ['/a', '/de/a'], 'its second one');
  assert.deepEqual(refreshed(two, three), ['/a', '/de/a', '/uk/a']);
  assert.deepEqual(refreshed(three, two), ['/a', '/de/a', '/uk/a'], 'unpublished');
  assert.deepEqual(refreshed(two, { '/a': 'en' }), ['/a', '/de/a']);
  assert.deepEqual(refreshed(two, { ...two, '/de/a': null }), ['/a', '/de/a'], 'its lang was removed');
  assert.deepEqual(refreshed(two, { ...two, '/de/a': 'de-AT' }), [], 'the same language, written otherwise');
  assert.deepEqual(refreshed(two, { ...two, '/de/a': ['de', 'noindex'] }), ['/a', '/de/a']);
  const hidden = { ...three, '/uk/a': ['en', 'noindex'] };
  assert.deepEqual(refreshed(three, hidden), ['/a', '/de/a', '/uk/a'], 'their links lose it, its own go');
  assert.deepEqual(refreshed({ '/a': 'en' }, { '/a': ['en', 'noindex'] }), [], 'a page alone had no links');
  const moved = { '/a': 'en', '/de/b': 'de', '/b': 'en', '/uk/b': 'en' };
  assert.deepEqual(refreshed({ ...two, '/b': 'en', '/uk/b': 'en' }, moved), ['/a', '/b', '/de/a', '/de/b', '/uk/b']);
  assert.deepEqual(refreshed(two, { ...two, '/other': 'en', '/de/x': 'de' }), [], 'pages of other groups');
  const outside = settingsOf('{ /en: en, /de: de }');
  assert.deepEqual(refreshed({ '/a': 'en' }, { '/a': 'de', '/b': 'en' }, outside), [], 'pages in no folder');
});

/** A site of `count` groups in every folder of `settings`, and what its pages are read as. */
function siteOf(settings, count) {
  const pages = {};
  for (const { folder, audience } of settings.folders) {
    for (let n = 0; n < count; n++) pages[`${folder === '/' ? '' : folder}/page-${n}`] = audience.language;
  }
  return pages;
}

test('the work of a change grows with the changed pages and the folders, never with the site', () => {
  const countries = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE'.split(' ');
  const twenty = countries.map((country, n) => `/l${n}: en-${country}`);
  const settings = settingsOf(`{ ${twenty.join(', ')} }`);
  const lookupsAt = (count) => {
    const before = siteOf(settings, count);
    const after = { ...before };
    delete after['/l3/page-1'];
    after['/l5/page-2'] = null;
    const [was, is] = [pagesOf(before), pagesOf(after)];
    const paths = pagesWithOtherLinks(settings, was, is, ['/l3/page-1', '/l5/page-2', '/l7/page-2']);
    return { paths: paths.length, lookups: was.asked.length + is.asked.length };
  };
  const [small, large] = [lookupsAt(10), lookupsAt(1000)];
  assert.deepEqual(small, { paths: 40, lookups: 80 }, 'two groups of 20 pages, each read once before and once after');
  assert.deepEqual(large, small, 'a site of 20,000 pages asks for the same 80 pages as one of 200');
  const one = pagesOf(siteOf(settings, 1000));
  headLinks(settings, groupOf(settings, '/l0/page-999', one), '/l0/page-999');
  assert.equal(one.asked.length, 20, 'a page is sent with its links after one lookup for each folder');
});
