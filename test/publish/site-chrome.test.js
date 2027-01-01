// Site chrome (site.yaml `chrome`): the header and footer every page shows, written as ordinary content pages.
// The pure parts: the setting, the shell record, composition with and without it, the page override, the
// fragment set, the purge decision, indexes, the heading rule of fragment pages, the local and remote dev shells,
// website history and the review toolbar.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { HTML_CONTRACT } from '@foliwake/release-formats/constants';
import { composeReleasePage, insertAfterBodyStart } from '@foliwake/release-formats/release-page';
import { parseSiteConfig } from '@foliwake/release-formats/site-config';
import { parseQueryConfig } from '@foliwake/release-formats/query';
import {
  chromePathProblem,
  fragmentPaths,
  isFragmentPage,
  pageChromePaths,
  readPageChrome,
} from '@foliwake/release-formats/site-chrome';
import { buildSite } from '../../dist/content/site.js';
import { chromeChanged } from '../../dist/publish/chrome-purge.js';
import { buildCodeRelease, shellRecord } from '../../dist/publish/code.js';
import { buildIndexes } from '../../dist/publish/indexes.js';
import { historicalChrome } from '../../dist/history/page-body.js';
import { readReviewFrame } from '../../dist/integration/release.js';
import { localPageHtml } from '../../dist/server/dev-page.js';
import { renderPageShell } from '../../dist/server/html.js';
import { extractRemotePage } from '../../dist/server/remote-dev.js';
import { canonicalBytes, digestBytes, hexOf } from '../../dist/shared/canonical.js';

const CHROME = { header: '/nav', footer: '/footer' };
const NAV = '<ul><li><a href="/about">About</a></li></ul>';
const FOOTER = '<p>© Example</p>';

function entry(pageId, fields) {
  const metadata = { title: 'T', description: null, components: [], ...(fields ? { fields } : {}) };
  return { page_id: pageId, body: `sha256:${pageId.padEnd(64, '0')}`, metadata, media: [], source_digest: 'sha256:y' };
}

function composed(shell, { chrome = null, fields } = {}) {
  return composeReleasePage({
    entry: entry('p1', fields),
    codeBase: '/code/cd_x/',
    shell,
    htmlContract: HTML_CONTRACT,
    body: Buffer.from('<h1>T</h1>'),
    env: 'live',
    chrome,
  });
}

// The document compose/4 made for this page (engine before site chrome): a shell without `chrome` keeps it.
const COMPOSE_4_PAGE = [
  '<!doctype html>',
  '<html lang="en" data-env="live" data-html-contract="2">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<script type="importmap">{"imports":{"@foliwake/block-kit":"/code/cd_x/_foliwake/block-kit.js"}}</script>',
  '<title>T</title>',
  '<link rel="stylesheet" href="/code/cd_x/styles/styles.css">',
  '<script type="module" src="/code/cd_x/scripts/components.js"></script>',
  '</head>',
  '<body>',
  '<main>',
  '<h1>T</h1>',
  '</main>',
  '</body>',
  '</html>',
  '',
].join('\n');
const COMPOSE_4_SHELL_JSON =
  '{"html_contract":2,"lang":"en","metadata_fields":["title","description"],' +
  '"module_scripts":["scripts/components.js"],"schema":"page-shell/1","stylesheets":["styles/styles.css"]}';

test('site.yaml chrome: page paths of header and footer; anything else refuses the file', () => {
  const parse = (text) => parseSiteConfig(Buffer.from(text));
  assert.deepEqual(parse('version: 1\nchrome:\n  header: /nav\n  footer: /footer\n').config.chrome, CHROME);
  assert.deepEqual(parse('version: 1\nchrome:\n  footer: /site/footer\n').config.chrome, { footer: '/site/footer' });
  assert.equal(parse('version: 1\n').config.chrome, null, 'no key: no chrome');
  for (const [text, expected] of [
    ['version: 1\nchrome: /nav\n', /chrome must be a mapping/],
    ['version: 1\nchrome: {}\n', /chrome names no page/],
    ['version: 1\nchrome:\n  nav: /nav\n', /chrome: unknown key "nav"; allowed: header, footer/],
    ['version: 1\nchrome:\n  header: nav\n', /chrome.header "nav" is not a page path/],
    ['version: 1\nchrome:\n  header: /\n', /chrome.header "\/" cannot be the root page/],
    ['version: 1\nchrome:\n  footer: https://example.com/f\n', /chrome.footer .* is not a page path/],
    ['version: 1\nchrome:\n  footer: [/a]\n', /chrome.footer null must be a page path/],
  ]) {
    const { config, problems } = parse(text);
    assert.equal(config, undefined, text);
    assert.match(problems.join('\n'), expected, text);
  }
});

test('shell.json: `chrome` only when site.yaml has it, so every other shell keeps its bytes', async () => {
  assert.equal(canonicalBytes(shellRecord(HTML_CONTRACT)).toString('utf8'), COMPOSE_4_SHELL_JSON);
  assert.deepEqual(shellRecord(HTML_CONTRACT, [], CHROME).chrome, CHROME);
  const base = [
    ['scripts/components.js', Buffer.from('')],
    ['styles/styles.css', Buffer.from('')],
    ['components/note/note.json', Buffer.from(JSON.stringify({ fields: [{ name: 'text', type: 'text' }] }))],
  ];
  const site = ['site.yaml', Buffer.from('version: 1\nchrome:\n  header: /nav\n')];
  const built = await buildCodeRelease({ inputs: new Map([...base, site]), htmlContract: HTML_CONTRACT });
  assert.equal(built.problems, undefined, JSON.stringify(built.problems));
  assert.deepEqual(JSON.parse(built.files.get('shell.json')).chrome, { header: '/nav' });
  const without = await buildCodeRelease({ inputs: new Map(base), htmlContract: HTML_CONTRACT });
  assert.equal(without.files.get('shell.json').toString('utf8'), COMPOSE_4_SHELL_JSON);
});

test('compose without chrome: byte for byte the compose/4 document, even when fragments are passed', () => {
  const plain = shellRecord(HTML_CONTRACT);
  assert.equal(composed(plain), COMPOSE_4_PAGE);
  assert.equal(composed(plain, { chrome: { header: NAV, footer: FOOTER } }), COMPOSE_4_PAGE);
});

test('compose with chrome: <header> before <main>, <footer> after it; a missing fragment has no landmark', () => {
  const shell = shellRecord(HTML_CONTRACT, [], CHROME);
  const both = composed(shell, { chrome: { header: NAV, footer: FOOTER } });
  const body = both.slice(both.indexOf('<body>'));
  assert.equal(
    body,
    `<body>\n<header>\n${NAV}\n</header>\n<main>\n<h1>T</h1>\n</main>\n` +
      `<footer>\n${FOOTER}\n</footer>\n</body>\n</html>\n`,
  );
  const headerOnly = composed(shell, { chrome: { header: NAV } });
  assert.match(headerOnly, /<\/main>\n<\/body>/);
  assert.doesNotMatch(headerOnly, /<footer>/);
  assert.equal(composed(shell, { chrome: {} }), COMPOSE_4_PAGE, 'no fragment found: no landmark at all');
});

test('stored fragments lose only high image priority, even when the main body has no picture', () => {
  const text = '<p>Use fetchpriority="high" in the example.</p>';
  const logo = '<img src="/logo.png" alt="A > B"';
  const lazy = '<img src="/small.png" loading="lazy" decoding="async">';
  const header = `${text}${logo} fetchpriority="high">${lazy}`;
  const footer = '<img fetchpriority="high" src="/badge.png" alt="Badge">';
  const chrome = Object.freeze({ header, footer });
  const shell = shellRecord(HTML_CONTRACT, [], CHROME);
  const expected = {
    header: `${text}${logo}>${lazy}`,
    footer: '<img src="/badge.png" alt="Badge">',
  };
  const html = composed(shell, { chrome });
  assert.ok(html.includes(`<header>\n${expected.header}\n</header>`));
  assert.ok(html.includes(`<footer>\n${expected.footer}\n</footer>`));
  assert.equal(html, composed(shell, { chrome: expected }));
});

test('the page override: its own header/footer field when it is a page path; nothing without site chrome', () => {
  assert.deepEqual(pageChromePaths(CHROME, undefined), CHROME);
  assert.deepEqual(pageChromePaths(CHROME, { header: '/docs/nav' }), { header: '/docs/nav', footer: '/footer' });
  assert.deepEqual(pageChromePaths({ footer: '/footer' }, { header: '/docs/nav' }), {
    header: '/docs/nav',
    footer: '/footer',
  });
  for (const value of ['Welcome!', 'https://example.com/nav', '/', ['/nav'], '/Nav']) {
    assert.deepEqual(pageChromePaths(CHROME, { header: value }), CHROME, `${JSON.stringify(value)} is ignored`);
  }
  assert.deepEqual(pageChromePaths(null, { header: '/docs/nav' }), {}, 'an ordinary page field without chrome');
  assert.equal(chromePathProblem('/docs/nav'), null);
});

test('fragment pages: the configured paths and every page override, only with site chrome', () => {
  const entries = {
    '/': entry('home'),
    '/nav': entry('nav'),
    '/docs/a': entry('docs-a', { header: '/docs/nav' }),
    '/docs/nav': entry('docs-nav'),
    '/blog': entry('blog', { header: 'Latest posts' }),
  };
  assert.deepEqual([...fragmentPaths(CHROME, entries)].sort(), ['/docs/nav', '/footer', '/nav']);
  assert.equal(isFragmentPage(CHROME, entries, '/docs/nav'), true);
  assert.equal(isFragmentPage(CHROME, entries, '/blog'), false);
  assert.equal(isFragmentPage(undefined, entries, '/nav'), false, 'without chrome /nav is an ordinary page');
});

test('readPageChrome: each slot from its page; a page `find` does not have gives none', async () => {
  const pages = { '/nav': NAV };
  const html = await readPageChrome(
    CHROME,
    (path) => pages[path] ?? null,
    (page) => page,
  );
  assert.deepEqual(html, { header: NAV });
});

test('purge: a changed, added or removed fragment page, or a changed fragment set, refreshes all HTML', () => {
  const before = { chrome: CHROME, entries: { '/nav': entry('nav'), '/a': entry('a'), '/b': entry('b') } };
  assert.equal(chromeChanged(before, before, ['/a']), false, 'an ordinary page: its paths only');
  assert.equal(chromeChanged(before, before, ['/nav']), true, 'the nav changed');
  assert.equal(chromeChanged(before, { ...before, entries: { '/a': entry('a') } }, ['/nav']), true, 'unpublished');
  const override = { ...before, entries: { ...before.entries, '/a': entry('a', { header: '/b' }) } };
  assert.equal(chromeChanged(before, override, ['/a']), true, '/b became a fragment');
  assert.equal(chromeChanged(override, before, ['/a']), true, '/b is a page again');
  assert.equal(chromeChanged({ chrome: null, entries: before.entries }, before, []), true, 'chrome turned on');
  const none = { chrome: null, entries: before.entries };
  assert.equal(chromeChanged(none, none, ['/nav']), false, 'no chrome: /nav is an ordinary page');
});

test('indexes and the sitemap leave fragment pages out', () => {
  const query =
    'version: 1\nindices:\n  pages:\n    include: ["/**"]\n    target: /query-index.json\n    properties: [title]\n';
  const { config, problems } = parseQueryConfig(Buffer.from(query));
  assert.equal(problems, undefined, JSON.stringify(problems));
  const entries = {
    '/': entry('home'),
    '/nav': entry('nav'),
    '/a': entry('a', { header: '/a-nav' }),
    '/a-nav': entry('an'),
  };
  const rows = (chrome) => buildIndexes(entries, { config, shellLang: 'en', chrome }).indexes[0].bytes.toString('utf8');
  assert.match(rows(undefined), /"\/nav"/);
  assert.doesNotMatch(rows(CHROME), /"\/nav"|"\/a-nav"/);
  assert.match(rows(CHROME), /"\/a"/);
});

test('local dev shell: the same landmarks around <main>, the fragment from the working pages', async () => {
  const page = { path: '/a', title: 'A', description: null, body: '<h1>A</h1>', components: [], fields: {} };
  const nav = { path: '/nav', title: 'Nav', description: null, body: NAV, components: [] };
  const siteCode = { chrome: { header: '/nav' }, templates: null, headFields: [] };
  const local = await localPageHtml(page, 'en', siteCode, null, [page, nav]);
  const release = composed(shellRecord(HTML_CONTRACT, [], { header: '/nav' }), { chrome: { header: NAV } });
  const landmark = (html) => /<header>\n([\s\S]*?)\n\s*<\/header>/.exec(html)[1];
  assert.equal(landmark(local), landmark(release));
  assert.match(local, /<\/header>\n {2}<main>\n<h1>A<\/h1>\n {2}<\/main>\n<\/body>/);
  const broken = { ...nav, body: null };
  assert.doesNotMatch(await localPageHtml(page, 'en', siteCode, null, [page, broken]), /<header>/, 'nav with errors');
  assert.doesNotMatch(await localPageHtml(nav, 'en', siteCode, null, [page, nav]), /<header>/, 'the nav alone');
  const noChrome = await localPageHtml(page, 'en', { ...siteCode, chrome: null }, null, [page, nav]);
  assert.equal(noChrome, renderPageShell({ page, lang: 'en', htmlContract: HTML_CONTRACT, componentCss: [] }));
});

test('foliwake dev --remote: <main> is still extracted, and the landmarks are kept as chrome', () => {
  const html = composed(shellRecord(HTML_CONTRACT, [], CHROME), {
    chrome: { header: '<nav data-component="menu">x</nav>', footer: FOOTER },
  });
  const page = extractRemotePage(html);
  assert.equal(page.body.trim(), '<h1>T</h1>');
  assert.deepEqual(page.chrome, { header: '<nav data-component="menu">x</nav>', footer: FOOTER });
  assert.deepEqual(page.components, ['menu']);
  const plain = extractRemotePage(COMPOSE_4_PAGE);
  assert.deepEqual(plain.chrome, {});
  assert.equal(plain.body.trim(), '<h1>T</h1>');
});

test('review toolbar: first in <body>, before the header; a document without <body> is refused', () => {
  const html = composed(shellRecord(HTML_CONTRACT, [], CHROME), { chrome: { header: NAV } });
  const toolbar = '<aside data-foliwake-review-toolbar>Review</aside>';
  const reviewed = insertAfterBodyStart(html, toolbar);
  assert.match(reviewed, /<body>\n<aside data-foliwake-review-toolbar>Review<\/aside>\n<header>\n/);
  assert.match(reviewed, /<main>\n<h1>T<\/h1>\n<\/main>/, 'the body inside <main> is unchanged');
  assert.match(insertAfterBodyStart(COMPOSE_4_PAGE, toolbar), /<body>\n<aside[^\n]*\n<main>/);
  assert.throws(() => insertAfterBodyStart('<main></main>', toolbar), /no <body> line/);
});

test('review frame: the fragments of the reviewed preview release', async () => {
  const navBody = Buffer.from(NAV);
  const navEntry = { ...entry('nav'), body: digestBytes(navBody) };
  const shell = shellRecord(HTML_CONTRACT, [], CHROME);
  const objects = {
    'code/cd_x/shell.json': canonicalBytes(shell),
    [`preview/blobs/sha256/${hexOf(navEntry.body)}`]: navBody,
  };
  const store = { get: async (key) => (objects[key] ? { status: 'ok', body: objects[key] } : { status: 'missing' }) };
  const release = { sr: { code_release: 'cd_x' }, cd: { shell: 'shell.json' }, cr: { entries: { '/nav': navEntry } } };
  const frame = await readReviewFrame(store, release, entry('p1'));
  assert.deepEqual(frame.chrome, { header: NAV });
  assert.deepEqual(frame.shell.chrome, CHROME);
});

test('a fragment page needs no `#` heading; its links are checked; another `fragment` value is reported', async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-chrome-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(path.join(cwd, 'content'));
  const write = (name, front, body) => writeFile(path.join(cwd, 'content', name), `---\n${front}---\n\n${body}\n`);
  await write('nav.md', 'id: nav\npath: /nav\ntitle: Nav\nfragment: header\n', '- [A](/a)\n\n### Docs');
  await write('odd.md', 'id: odd\npath: /odd\ntitle: Odd\nfragment: aside\n', 'Text');
  await write('plain.md', 'id: plain\npath: /plain\ntitle: Plain\n', 'Text');
  const site = await buildSite({ cwd });
  const byPath = (pagePath) => site.pages.find((page) => page.path === pagePath);
  // Its links are checked like any page's: /a is no page of this site.
  assert.deepEqual(
    byPath('/nav').diagnostics.map((d) => `${d.code} ${d.severity}`),
    ['CONTENT_LINK_UNKNOWN_PATH warning'],
  );
  assert.match(byPath('/nav').body, /<a href="\/a">A<\/a>/);
  assert.deepEqual(
    byPath('/odd')
      .diagnostics.map((d) => d.code)
      .sort(),
    ['CONTENT_FRONT_MATTER_FIELD_TYPE', 'CONTENT_H1_COUNT'],
  );
  assert.deepEqual(
    byPath('/plain').diagnostics.map((d) => d.code),
    ['CONTENT_H1_COUNT'],
  );
});

test('website history: the fragments of the viewed version, digest-checked', async () => {
  const navBody = Buffer.from(NAV);
  const navEntry = { ...entry('nav'), body: digestBytes(navBody) };
  const objects = { [`blobs/sha256/${hexOf(navEntry.body)}`]: navBody };
  const readObjectRaw = async (key) => (objects[key] ? { status: 'ok', body: objects[key] } : { status: 'missing' });
  const state = { reader: { readObjectRaw }, hosts: new Set() };
  const view = { cr: { entries: { '/nav': navEntry, '/a': entry('a') } } };
  const shell = shellRecord(HTML_CONTRACT, [], CHROME);
  assert.deepEqual(await historicalChrome(state, view, shell, entry('a')), { header: NAV });
  assert.equal(await historicalChrome(state, view, shellRecord(HTML_CONTRACT), entry('a')), null);
  objects[`blobs/sha256/${hexOf(navEntry.body)}`] = Buffer.from('<p>replaced</p>');
  await assert.rejects(historicalChrome(state, view, shell, entry('a')), /failed its digest check/);
});
