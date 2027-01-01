// The two bodies of a page with closed blocks: one reading of the file, the public body without a trace of what is
// closed, and the whole body for the holders of the right. Marks that are refused: test/content/access-marks.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import sharp from 'sharp';

import { buildSite } from '../../dist/content/index.js';
import { pageCacheIn } from '../../dist/content/page-cache.js';
import { digestBytes } from '../../dist/shared/canonical.js';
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

test('the file is read once, and the page cache keeps both bodies until a closed picture changes', async () => {
  const files = { 'hidden.png': await png(200) };
  await withPage(closed('Secret.', '![Hidden](hidden.png)'), { files }, async (cwd) => {
    const digests = new Map([['hidden.png', digestBytes(files['hidden.png'])]]);
    const cache = pageCacheIn(path.join(cwd, 'state'), 'test', {}, { digestOf: (file) => digests.get(file) });
    const build = () => buildSite({ cwd, siteBlocks: { pack: CLUB_PACK }, readers: READERS, pageCache: cache });
    const [first] = (await build()).pages;
    assert.match(first.full.body, /Secret\./);

    const file = path.join(cwd, 'content', 'p.md');
    const again = (await build()).pages[0];
    assert.deepEqual(again, first);

    const wider = await png(200, 6);
    await writeFile(path.join(cwd, 'content', 'hidden.png'), wider);
    digests.set('hidden.png', digestBytes(wider));
    const [changed] = (await build()).pages;
    assert.notEqual(changed.full.body, first.full.body);
    assert.equal(changed.body, first.body);

    // Both versions come from the one reading that is given for the file, whatever the file has become.
    const text = `---\nid: p\npath: /p\ntitle: P\n${V3}---\n# T\n\nGiven.\n\n${closed('Given too.')}\n`;
    const reading = new Map([[file, { text }]]);
    const [given] = (await buildSite({ cwd, siteBlocks: { pack: CLUB_PACK }, readers: READERS, reading })).pages;
    assert.match(given.body, /Given\./);
    assert.match(given.full.body, /Given too\./);
  });
});
