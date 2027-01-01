// The two bodies of a page with closed blocks: one reading of the file, the public body without a trace of what is
// closed, and the whole body for the holders of the right. Marks that are refused: test/content/access-marks.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import fsPromises, { writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

import sharp from 'sharp';

import { buildSite } from '../../dist/content/index.js';
import { pageCacheIn } from '../../dist/content/page-cache.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { pageMapperOf } from '../../dist/sources/mappings.js';
import { CLUB_PACK, READERS, V3, block, compiled, found, withPage } from './closed-blocks-pack.js';

const closed = (...content) => block(':::explanation {access=club.read}', ...content);
const invite = (...content) => block(':::invite {access=!club.read}', ...content);
const QUIZ = block(':::note wide', '### Which setting?', 'Open the aperture.');
const PAGE = [QUIZ, invite('Members see more.'), closed('### Why', 'More light.'), 'The end.'].join('\n\n');

const png = (red, width = 4) =>
  sharp({ create: { width, height: 3, channels: 3, background: { r: red, g: 9, b: 9 } } })
    .png()
    .toBuffer();

/** The page without errors; what the whole result holds for each reader. */
async function versions(body, options) {
  const page = await compiled(body, options);
  assert.deepEqual(
    page.diagnostics.filter(({ severity }) => severity === 'error'),
    [],
  );
  return page;
}

test('the public body has no closed block, the full one no invitation; the rest is the same', async () => {
  const page = await versions(PAGE);
  assert.match(page.body, /Members see more\./);
  assert.doesNotMatch(page.body, /More light|Why/);
  assert.equal(page.full.right, 'club.read');
  assert.match(page.full.body, /More light\./);
  assert.doesNotMatch(page.full.body, /Members see more/);
  for (const body of [page.body, page.full.body]) {
    assert.match(body, /data-variant="wide"/);
    assert.match(body, /The end\./);
    assert.doesNotMatch(body, /access|club\.read/);
  }
  assert.deepEqual(page.components, ['note', 'invite', 'explanation']);
  assert.deepEqual(Object.keys(page.siteBlocks).sort(), ['explanation', 'invite', 'note']);
  assert.equal(page.siteBlocks.explanation, CLUB_PACK.blocks.get('explanation').signature);
});

test('each body is the page an author would write without the other blocks', async () => {
  const [mine, ordinary, whole] = [
    await versions(PAGE),
    await versions([QUIZ, block(':::invite', 'Members see more.'), 'The end.'].join('\n\n')),
    await versions([QUIZ, block(':::explanation', '### Why', 'More light.'), 'The end.'].join('\n\n')),
  ];
  assert.equal(mine.body, ordinary.body);
  assert.equal(mine.full.body, whole.body);
});

test('a page without marks has one body, the same bytes with `readers` and without', async () => {
  const text = [QUIZ, '---', block(':::explanation', '### Why {#why}', 'More light.')].join('\n\n');
  const [without, withIt] = [await versions(text, { readers: null }), await versions(text)];
  assert.deepEqual(withIt, without);
  assert.equal(Object.hasOwn(withIt, 'full'), false);
});

test('nothing of a closed block is in the public result: its texts, its alt text and its anchor', async () => {
  const secrets = ['Secret title', 'secret-anchor', 'Secret text', 'Secret alt', 'Secret caption', 'hidden.png'];
  const picture = '![Secret alt](hidden.png "Secret caption")';
  const text = [QUIZ, closed('### Secret title {#secret-anchor}', 'Secret text', picture), 'The end.'].join('\n\n');
  const files = { 'hidden.png': await png(200) };
  const page = await versions(text, { files, pageImage: 'first' });
  for (const secret of secrets.slice(0, 5)) assert.ok(page.full.body.includes(secret), secret);
  const { full, images, media, ...open } = page;
  for (const secret of secrets) assert.ok(!JSON.stringify(open).includes(secret), secret);
  assert.equal(open.image, undefined, 'a closed picture is never the image of the page');
  // The files the page is made from and needs are listed: a change of one is a change of the page.
  assert.deepEqual(images, ['hidden.png']);
  assert.deepEqual([...new Set(media.map(({ source }) => source))], ['hidden.png']);
});

test('the page image is the public one; the files of both versions are listed once', async () => {
  const files = { 'open.png': await png(10), 'hidden.png': await png(200) };
  const text = [closed('Text.', '![Hidden](hidden.png)'), '![Open](open.png)'].join('\n\n');
  const page = await versions(text, { files, pageImage: 'first' });
  assert.deepEqual(page.images, ['hidden.png', 'open.png']);
  const shown = page.media.find(({ source }) => source === 'open.png');
  assert.equal(page.image, shown.url);
  assert.equal(new Set(page.media.map(({ url }) => url)).size, page.media.length);
});

const sectionsOf = (html) => [...html.matchAll(/<section[^>]*>/g)].map(([tag]) => tag);
const metadata = (...lines) => block(':::section-metadata', lines.join('\n'));

test('a section that only has closed blocks is not in the public body, nor is its ID or its style', async () => {
  const text = [
    '---',
    metadata('id: start'),
    QUIZ,
    '---',
    metadata('id: answers', 'style: secret'),
    closed('More light.'),
    '---',
    metadata('id: join', 'tone: warm'),
    invite('Join.'),
    '---',
    metadata('id: end'),
    closed('And more.'),
    'The end.',
  ].join('\n\n');
  const page = await versions(text);
  assert.deepEqual(sectionsOf(page.body), [
    '<section data-section>',
    '<section data-section id="start">',
    '<section data-section id="join" data-section-tone="warm">',
    '<section data-section id="end">',
  ]);
  assert.doesNotMatch(page.body, /answers|secret/);
  assert.deepEqual(sectionsOf(page.full.body), [
    '<section data-section>',
    '<section data-section id="start">',
    '<section data-section id="answers" data-section-style="secret">',
    '<section data-section id="end">',
  ]);
});

test('a section with anything else stays, and keeps its own content', async () => {
  const page = await versions([closed('More light.'), '---', metadata('id: rest'), 'The end.'].join('\n\n'));
  assert.deepEqual(sectionsOf(page.body), ['<section data-section>', '<section data-section id="rest">']);
  assert.match(page.body, /<section data-section>\s*<h1>T<\/h1>\s*<\/section>/);
});

test('IDs and empty sections are checked on the page as it is written', async () => {
  const twice = [closed('### One {#same}', 'A.'), invite('B.'), block(':::note', '### Two {#same}', 'C.')].join('\n\n');
  assert.ok(found(await compiled(twice)).some((each) => each.startsWith('CONTENT_HEADING_ID_DUPLICATE')));

  const sections = [QUIZ, '---', metadata('id: x'), closed('A.'), '---', metadata('id: x'), invite('B.')].join('\n\n');
  const page = await compiled(sections);
  assert.equal(page.body, null);
  assert.ok(
    found(page).some((each) => each.startsWith('SECTION_ID_DUPLICATE')),
    'though no version has both',
  );

  const only = await compiled([QUIZ, '---', metadata('id: x'), '---', closed('A.')].join('\n\n'));
  assert.equal(only.diagnostics.filter(({ code }) => code === 'SECTION_METADATA_ONLY').length, 1);
  const empty = await versions([QUIZ, '---', '---', closed('A.'), 'B.'].join('\n\n'));
  assert.deepEqual(
    empty.diagnostics.map(({ code }) => code),
    ['SECTION_EMPTY'],
  );
});

test('a problem of either version stops the page, and one of both is told once', async () => {
  for (const [text, code] of [
    [closed('See [the rules](/rules).'), 'BLOCKS_INLINE_UNSUPPORTED'],
    [invite('See [the rules](/rules).') + '\n\n' + closed('A.'), 'BLOCKS_INLINE_UNSUPPORTED'],
    [closed('A.', '![Gone](gone.png)'), 'CONTENT_IMAGE_NOT_FOUND'],
    [`${closed('A.')}\n\n<br>`, 'CONTENT_RAW_HTML'],
  ]) {
    const page = await compiled(text);
    assert.deepEqual([page.body, page.full], [null, undefined], text);
    assert.equal(page.diagnostics.filter((d) => d.code === code).length, 1, JSON.stringify(page.diagnostics));
  }
});

test('a link of the page is checked once, at its place', async () => {
  const page = await compiled(`${closed('A.')}\n\nSee [the rules](/rules).`);
  assert.deepEqual(found(page), ['CONTENT_LINK_UNKNOWN_PATH @7:5']);
  assert.match(page.body, /href="\/rules"/);
});

test('nested and unclosed blocks have no versions: the page is an error as ever', async () => {
  for (const [text, code] of [
    [':::explanation {access=club.read}\n\nSecret.', 'MARKDOWN_BLOCK_UNCLOSED'],
    [':::explanation {access=club.read}\n\n:::note\n\nSecret.\n\n:::\n\n:::', 'MARKDOWN_BLOCK_NESTED'],
    [`${closed('Secret.')}\n\n:::`, 'MARKDOWN_BLOCK_CLOSE_UNEXPECTED'],
  ]) {
    const page = await compiled(text, { soft: true });
    assert.deepEqual([page.body, page.full], [null, undefined], text);
    assert.ok(
      page.diagnostics.some((d) => d.code === code),
      JSON.stringify(page.diagnostics),
    );
  }
});

test('in a preview a closed block that the code cannot build is told in the full body only', async () => {
  const text = [QUIZ, closed('### One', '### Two')].join('\n\n');
  const page = await compiled(text, { soft: true });
  assert.doesNotMatch(page.body, /data-foliwake-problem|explanation/);
  assert.match(page.full.body, /data-foliwake-problem="BLOCKS_CONTENT_UNEXPECTED"/);
});

test('a page with closed blocks takes nothing of the media catalog, data files or references', async () => {
  for (const [text, options] of [
    [`${closed('A.', '![Alt](asset:club/reeds)')}`, {}],
    ['![Alt](asset:club/reeds)\n\n' + closed('A.'), {}],
    [
      `[List](list.csv)\n\n${closed('A.')}`,
      { files: { 'list.csv': 'a,b\n1,2\n' }, data: { allow: ['.csv'], maxReleaseBytes: 1024 } },
    ],
  ]) {
    const { diagnostics, body } = await compiled(text, options);
    assert.equal(body, null, text);
    assert.ok(
      diagnostics.some(({ code, message }) => code === 'ACCESS_UNSUPPORTED' && /cannot use/.test(message)),
      JSON.stringify(diagnostics),
    );
  }
});

test('a link to a place that only one version has is told, with the two ways out', async () => {
  const links = 'See [why](#why), [the answers](/p#answers), [again][w], [the quiz](#quiz) and [nothing](#gone).';
  const text = [
    `${links}\n\n[w]: #why`,
    block(':::note', '### Quiz {#quiz}', 'A.'),
    closed('### Why {#why}', 'More light.'),
    invite('Join.'),
    '---',
    metadata('id: answers'),
    closed('B.'),
  ].join('\n\n');
  const page = await versions(text);
  const told = page.diagnostics.filter(({ code }) => code === 'ACCESS_LINK_LOST');
  assert.deepEqual(
    told.map(({ severity, message }) => [severity, /`([^`]*)`/.exec(message)[1]]),
    [
      ['warning', '#why'],
      ['warning', '/p#answers'],
      ['warning', '#why'],
    ],
  );
  assert.deepEqual(found(page).slice(0, 2), ['ACCESS_LINK_LOST @1:5', 'ACCESS_LINK_LOST @1:18']);
  assert.match(told[0].message, /readers without `club\.read`/);
  assert.match(told[0].fix, /Move the anchor `why`.*or take the link out/);
  assert.match(page.body, /<a href="#why">why<\/a>/, 'nothing is rewritten');
});

test('a link to a place in an invitation is told for the readers who do not get it', async () => {
  const marked = block(':::note {access=!club.read}', '### Join {#join}', 'How to join.');
  const page = await versions([marked, closed('A.'), 'See [how](#join).'].join('\n\n'));
  const [told] = page.diagnostics.filter(({ code }) => code === 'ACCESS_LINK_LOST');
  assert.match(told.message, /readers with `club\.read`/);
  const open = await versions([closed('A.'), block(':::note', '### Here {#here}', 'B.'), '[x](#here)'].join('\n\n'));
  assert.deepEqual(found(open), []);
});

test('a query does not hide a link to a lost place of the same page; another page is not looked at', async () => {
  const lost = ['/p?from=index#why', '?from=index#why', '?#why', '/p?a=1&b=2#why'];
  const fine = ['/p?from=index#here', '?from=index', '/other?from=index#why', 'https://example.com/p?x=1#why'];
  const links = [...lost, ...fine].map((url) => `[x](${url})`).join(' and ');
  const text = [`See ${links}.`, '### Here {#here}', closed('### Why {#why}', 'More light.')].join('\n\n');
  const { diagnostics } = await versions(text);
  const told = diagnostics.filter(({ code }) => code === 'ACCESS_LINK_LOST');
  assert.deepEqual(
    told.map(({ message }) => /`([^`]*)`/.exec(message)[1]),
    lost,
  );
});

/** Counts how often `file` is read while `run` works. */
async function readsOf(file, run) {
  const { readFile } = fsPromises;
  let reads = 0;
  fsPromises.readFile = (name, ...rest) => {
    if (name === file) reads += 1;
    return readFile(name, ...rest);
  };
  syncBuiltinESMExports();
  try {
    return { result: await run(), reads };
  } finally {
    fsPromises.readFile = readFile;
    syncBuiltinESMExports();
  }
}

test('both versions come from one reading of the file', async () => {
  await withPage(closed('Secret.'), {}, async (cwd) => {
    const file = path.join(cwd, 'content', 'p.md');
    const build = (options) => buildSite({ cwd, siteBlocks: { pack: CLUB_PACK }, readers: READERS, ...options });
    const { result, reads } = await readsOf(file, () => build({}));
    assert.match(result.pages[0].full.body, /Secret\./);
    assert.equal(reads, 1);
    // A cache that is told the digest of the file, as a sync and a publication tell it, reads it once too.
    const pageCache = pageCacheIn(path.join(cwd, 'state'), 'test', {}, { digestOf: () => undefined });
    assert.ok(pageCache, 'the built engine has a build id');
    const digest = digestBytes(await fsPromises.readFile(file));
    const missed = await readsOf(file, () => build({ pageCache, digestOf: () => digest }));
    assert.deepEqual([missed.reads, missed.result.pages[0].full.right], [1, 'club.read']);
    const hit = await readsOf(file, () => build({ pageCache, digestOf: () => digest }));
    assert.equal(hit.reads, 0, 'the second build has the page from the cache');
    assert.deepEqual(hit.result, missed.result);
  });
});

/** Every entry of the page cache below `stateDir`, changed by `edit`; how many there are. */
async function editCached(stateDir, edit) {
  const dir = path.join(stateDir, 'cache', 'pages');
  const files = (await fsPromises.readdir(dir, { recursive: true })).filter((name) => name.endsWith('.json'));
  for (const name of files) {
    const entry = JSON.parse(await fsPromises.readFile(path.join(dir, name), 'utf8'));
    edit(entry.page.result);
    await writeFile(path.join(dir, name), JSON.stringify(entry));
  }
  return files.length;
}

test('the page cache keeps both bodies, until a closed picture changes', async () => {
  const files = { 'hidden.png': await png(200) };
  await withPage(closed('Secret.', '![Hidden](hidden.png)'), { files }, async (cwd) => {
    const digests = new Map([['hidden.png', digestBytes(files['hidden.png'])]]);
    const stateDir = path.join(cwd, 'state');
    const cache = pageCacheIn(stateDir, 'test', {}, { digestOf: (file) => digests.get(file) });
    assert.ok(cache, 'the built engine has a build id');
    const build = () => buildSite({ cwd, siteBlocks: { pack: CLUB_PACK }, readers: READERS, pageCache: cache });
    const [first] = (await build()).pages;
    assert.match(first.full.body, /Secret\./);
    assert.deepEqual((await build()).pages[0], first);

    const edited = await editCached(stateDir, (result) => Object.assign(result.full, { body: 'from the cache' }));
    assert.equal(edited, 1);
    assert.equal((await build()).pages[0].full.body, 'from the cache');

    const wider = await png(200, 6);
    await writeFile(path.join(cwd, 'content', 'hidden.png'), wider);
    digests.set('hidden.png', digestBytes(wider));
    const [changed] = (await build()).pages;
    assert.match(changed.full.body, /Secret\./);
    assert.notEqual(changed.full.body, first.full.body);
    assert.equal(changed.body, first.body);
  });
});

test('a page that gets its path from the mapping of its source has both bodies', async () => {
  const body = `${closed('### Why {#why}', 'More light.')}\n\nSee [why](/lessons/mapped#why).`;
  await withPage(body, {}, async (cwd) => {
    await writeFile(path.join(cwd, 'content', 'mapped.md'), `---\nid: m\ntitle: M\n${V3}---\n# M\n\n${body}\n`);
    const rules = [
      { match: 'p.md', ignore: true },
      { match: '{name}.md', path: '/lessons/{name}', metadata: { topic: '{name}' } },
    ];
    const mapper = pageMapperOf([{ prefix: '', source: 'content', rules }]);
    const { pages } = await buildSite({ cwd, siteBlocks: { pack: CLUB_PACK }, readers: READERS, mapper });
    const [page] = pages.filter(({ id }) => id === 'm');
    assert.equal(page.path, '/lessons/mapped');
    assert.deepEqual(page.fields, { topic: 'mapped' });
    assert.doesNotMatch(page.body, /More light/);
    assert.match(page.full.body, /More light/);
    assert.ok(
      page.diagnostics.some(({ code }) => code === 'ACCESS_LINK_LOST'),
      'its own path is the mapped one',
    );
  });
});
