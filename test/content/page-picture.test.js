// The page image of a page that names none (`pageImage: first`, src/content/page-picture.ts): which picture of the body
// is the first one that may stand for the page, and that nothing else of the page depends on the choice.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import sharp from 'sharp';

import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { LOCAL_REFERENCE_ASSETS } from '../../dist/content/reference-resolve.js';
import { readSiteCode } from '../../dist/content/site-code.js';
import { pageMapperOf } from '../../dist/sources/mappings.js';

const dirs = [];
after(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))));

const BLOCKS = {
  photo: { fields: [{ name: 'picture', type: 'image' }] },
  card: { fields: [{ name: 'caption', type: 'text' }] },
  strict: { fields: [{ name: 'title', type: 'heading', level: 3 }] },
};
const PACK = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: BLOCKS })).pack;
const SIGN = {
  schema: 'foliwake-references/1',
  render: 'image',
  pattern: '^[0-9]+$',
  by: 'country',
  sets: { ge: { 1: { image: 'sign/1.svg', name: { en: 'Sign' } } } },
};

const coloured = (red) => sharp({ create: { width: 24, height: 12, channels: 3, background: { r: red, g: 9, b: 9 } } });
const FILES = {
  'references/sign.json': JSON.stringify(SIGN),
  'references/sign/1.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>',
  'content/images/road.jpg': await coloured(10).jpeg().toBuffer(),
  'content/images/next.jpg': await coloured(200).jpeg().toBuffer(),
  'content/images/moving.gif': await coloured(90).gif().toBuffer(),
  'content/_art/default/road.png': await coloured(50).png().toBuffer(),
};

/** What `asset:<kind>` means here: an item of the catalog, a draft of the author, or a name nobody could check. */
const ASSETS = {
  drawn: {
    kind: 'bound',
    item: `as_${'2'.repeat(20)}`,
    n: 1,
    version: { sha256: 'b'.repeat(64) },
    alt: () => null,
  },
  bound: { kind: 'bound', item: `as_${'1'.repeat(20)}`, n: 1, version: { sha256: 'a'.repeat(64) }, alt: () => null },
  draft: { kind: 'draft', name: 'draft', alt: () => 'A draft' },
  unchecked: { kind: 'unchecked', note: { message: 'Not checked.', fix: 'Sign in.' } },
};
const assets = {
  resolve: async ({ reference }) => ASSETS[reference.slice('asset:'.length)],
  describe: async ({ kind, item }) => {
    if (item === ASSETS.drawn.item) {
      const src = '/media/drawn.svg';
      return { ok: true, width: 24, height: 12, src, srcset: [], stored: [{ width: 24, url: src }], isVector: true };
    }
    const url = `/media/${kind}.png`;
    return { ok: true, width: 24, height: 12, src: url, srcset: [{ width: 24, url }] };
  },
};

/** One page `p` with the body, compiled as `foliwake dev` does; the setting is on unless `pageImage` says otherwise. */
async function pageOf(body, { front = 'authoring: blocks-v3\n', pageImage = 'first', rules = null } = {}) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'foliwake-page-picture-'));
  dirs.push(cwd);
  const page = {
    'content/p.md': `---\nid: p\npath: /p\ntitle: P\nlang: en\ncountry: ge\n${front}---\n# P\n\n${body}\n`,
  };
  for (const [name, data] of Object.entries({ ...FILES, ...page })) {
    await mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
    await writeFile(path.join(cwd, name), data);
  }
  const { references, issues } = await readSiteCode(cwd);
  assert.deepEqual(issues, []);
  const built = await buildSite({
    cwd,
    pageImage,
    assets,
    references: { tables: references, assets: LOCAL_REFERENCE_ASSETS },
    siteBlocks: { pack: PACK, soft: true },
    mapper: rules && pageMapperOf([{ prefix: '', source: 'main', rules }]),
  });
  return built.pages[0];
}

const errorsOf = ({ diagnostics }) =>
  diagnostics.filter(({ severity }) => severity === 'error').map(({ code }) => code);
const FENCES = 'authoring: blocks-v1\n';
const fence = (yaml) => `\`\`\`component\n${yaml}\n\`\`\``;
const hero = (alt) => fence(`name: hero\ntitle: Title\nimage:\n  src: ./images/road.jpg\n  alt: ${alt}`);
const lesson = (alt) =>
  fence(
    `name: lesson\nlessonId: l\nsteps:\n  - id: a\n    title: Step\n    body: Text.\n` +
      `    image:\n      src: ./images/road.jpg\n      alt: ${alt}`,
  );
const question = (image) => `:::question\n\n## Which one?\n\n${image}\n\n- [ ] One\n- [x] Two\n\n> Because.\n\n:::`;

const ROAD = '/media/images/road.jpg';
const NEXT = '/media/images/next.jpg';
const next = '![Next](images/next.jpg)';
const road = '![Road](images/road.jpg)';

/** Name → a body that starts with the place in question; the picture `next` follows it. `image`: what is chosen. */
const PLACES = {
  'a Markdown picture': { body: road, image: ROAD },
  'a reference-style picture': { body: '![Road][r]\n\n[r]: images/road.jpg', image: ROAD },
  'a picture in a link': { body: '[![Road](images/road.jpg)](/p)', image: ROAD },
  'a picture in a table': { body: '| A |\n| --- |\n| ![Road](images/road.jpg) |', image: ROAD },
  'a picture in a list': { body: `- One\n- ${road}`, image: ROAD },
  'a picture in a quote': { body: `> ${road}`, image: ROAD },
  'a picture in a later section': { body: `Text.\n\n---\n\n${road}`, image: ROAD },
  'the image field of a site block': { body: `:::photo\n\n${road}\n\n:::`, image: ROAD },
  'a picture in the text of a site block': { body: `:::card\n\nBeside ${road} it.\n\n:::`, image: ROAD },
  'a hero in YAML': { front: FENCES, body: hero('A road'), image: ROAD },
  'a hero in Markdown': { front: FENCES, body: `:::hero\n\n## Title\n\n${road}\n\n:::`, image: ROAD },
  'a lesson step': { front: FENCES, body: lesson('A road'), image: ROAD },
  'a question': { front: FENCES, body: question(road), image: ROAD },
  'an art key': { body: '![Road](art:road)', image: '/media/_art/default/road.png' },
  'a picture of the media catalog': { body: '![Road](asset:bound)', image: '/media/bound.png' },
  'an SVG, which social networks do not show': { body: '![Sign](asset:drawn)', image: NEXT },
  'a GIF': { body: '![Moving](images/moving.gif)', image: '/media/images/moving.gif' },
  'a picture without a description': { body: '![](images/road.jpg)', image: ROAD },
  'the same in a site block': { body: ':::photo\n\n![](images/road.jpg)\n\n:::', image: ROAD },
  'the same in a hero': { front: FENCES, body: ':::hero\n\n## Title\n\n![](images/road.jpg)\n\n:::', image: ROAD },
  'the same from the media catalog': { body: '![](asset:bound)', image: '/media/bound.png' },
  'a decorative picture': { body: '![ ](images/road.jpg)', image: NEXT },
  'a decorative picture in a site block': { body: ':::photo\n\n![ ](images/road.jpg)\n\n:::', image: NEXT },
  'a decorative hero in YAML': { front: FENCES, body: hero('""'), image: NEXT },
  'a decorative hero in Markdown': {
    front: FENCES,
    body: ':::hero\n\n## Title\n\n![ ](images/road.jpg)\n\n:::',
    image: NEXT,
  },
  'a decorative lesson step': { front: FENCES, body: lesson('""'), image: NEXT },
  'a decorative question': { front: FENCES, body: question('![ ](images/road.jpg)'), image: NEXT },
  'a decorative picture of the media catalog': { body: '![ ](asset:bound)', image: NEXT },
  'an inline reference': { body: 'See `sign:1` and [the sign](sign:1).', image: NEXT },
  'a draft of the author': { body: '![Road](asset:draft)', image: NEXT },
  'a placeholder for a name nobody could check': { body: '![Road](asset:unchecked)', image: NEXT },
  'a block that the code cannot build': { body: `:::strict\n\n${road}\n\n:::`, image: NEXT },
  'a link to the file': { body: '[Road](images/road.jpg)', image: NEXT },
  'the metadata of a section': {
    body: 'Text.\n\n---\n\n:::section-metadata\n\nbackground: ![Road](images/road.jpg)\n\n:::',
    image: NEXT,
  },
};

for (const [place, { body, front, image }] of Object.entries(PLACES)) {
  test(`${place} is ${image === NEXT ? 'passed over' : 'chosen'}`, async () => {
    const page = await pageOf(`${body}\n\n${next}`, { front });
    assert.deepEqual(errorsOf(page), []);
    assert.match(page.body, /next\.jpg/, 'the picture that follows is on the page');
    assert.equal(page.image?.split('?')[0], image);
  });
}

test('the order is that of the page, whatever is prepared first: a site block before a Markdown picture', async () => {
  const block = `:::photo\n\n${road}\n\n:::`;
  assert.match((await pageOf(`${block}\n\n${next}`)).image, /road/);
  assert.match((await pageOf(`${next}\n\n${block}`)).image, /next/);
});

test('one file: decorative at its first place and content at a later one is chosen for the later one', async () => {
  const twice = await pageOf('![ ](images/road.jpg)\n\nText.\n\n![Road](images/road.jpg)');
  assert.match(twice.image, /road/);
  const never = await pageOf('![ ](images/road.jpg)\n\nText.\n\n![ ](images/road.jpg)');
  assert.equal(never.image, undefined);
});

test('a page without a picture has no image', async () => {
  assert.equal(Object.hasOwn(await pageOf('Text.'), 'image'), false);
});

test('the image that a page names wins, also one from a path mapping rule', async () => {
  const front = 'authoring: blocks-v3\nimage: ./images/next.jpg\n';
  assert.match((await pageOf(road, { front })).image, /next/);
  const rules = [{ match: 'p.md', metadata: { image: './images/next.jpg' } }];
  assert.match((await pageOf(road, { rules })).image, /next/);
});

const WRONG = {
  'a missing file': ['image: ./images/none.jpg', 'CONTENT_IMAGE_NOT_FOUND'],
  'a list': ['image: [./images/road.jpg]', 'CONTENT_IMAGE_PATH'],
  'an empty text': ['image: ""', null],
};
for (const [what, [line, code]] of Object.entries(WRONG)) {
  test(`an image that is ${what} is reported as without the setting, and no other is taken`, async () => {
    const options = { front: `authoring: blocks-v3\n${line}\n` };
    const page = await pageOf(road, options);
    const off = await pageOf(road, { ...options, pageImage: null });
    assert.equal(page.image, undefined);
    assert.equal(page.body, null);
    assert.deepEqual(page.diagnostics, off.diagnostics);
    assert.equal(errorsOf(page).length, 1);
    if (code !== null) assert.deepEqual(errorsOf(page), [code]);
  });
}

test('the setting changes only the image of a page: the body, media, inputs and uses are the same', async () => {
  const body = `:::photo\n\n${road}\n\n:::\n\n![Bound](asset:bound)\n\n${next}`;
  const { image, imageSrcset, ...on } = await pageOf(body);
  const { image: none, imageSrcset: noSizes, ...off } = await pageOf(body, { pageImage: null });
  assert.match(image, /road/);
  assert.deepEqual(imageSrcset, [{ width: 24, url: image }]);
  assert.deepEqual([none, noSizes], [undefined, undefined]);
  assert.equal(on.assets.uses.length, 1);
  assert.deepEqual(on, off);
});
