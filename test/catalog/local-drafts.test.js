// Drafts of pictures in a working folder (src/catalog/local/drafts.ts, docs/contracts/media-catalog.md §6.3): what a
// file is beside the answer of the catalog, what makes it an error, and which files are read at all.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import sharp from 'sharp';

import { LocalAssets, draftsFolderOf, localDrafts } from '../../dist/catalog/index.js';
import { buildSite } from '../../dist/content/index.js';
import { DRAFTS, draft, itemOf, linkTo, png, sha256, write, writePage } from './draft-site.js';

const T = { timeout: 60_000 };

let root;
let folder;
let first;
let second;
let mine;
before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-local-drafts-'));
  [first, second, mine] = [await png(40, 1), await png(40, 2), await png(700, 3)];
});
after(() => rm(root, { recursive: true, force: true }));
let made = 0;
beforeEach(async () => {
  folder = path.join(root, `${(made += 1)}`);
  await mkdir(path.join(folder, 'content'), { recursive: true });
});

/** The address tells which picture a page shows. */
const pictures = {
  describe: async ({ version, draft: name }) => ({
    ...{ ok: true, width: 1, height: 1, src: `/${name ? 'draft' : 'catalog'}/${version.sha256}`, srcset: [] },
  }),
  placeholder: (reference) => ({ ok: true, width: 1, height: 1, src: `/placeholder/${reference}`, srcset: [] }),
};

const draftsHere = () => localDrafts(draftsFolderOf({ codeRoot: folder }));
const assetsOf = (state) => new LocalAssets({ source: linkTo(state), pictures, drafts: draftsHere() });

async function built(state, body = '![](asset:signs/arm)') {
  await writePage(folder, 'a', body);
  const assets = assetsOf(state);
  const site = await buildSite({ cwd: folder, contentRoot: path.join(folder, 'content'), assets });
  const [page] = site.pages;
  const codes = page.diagnostics.map(({ code }) => code);
  return { page, codes, uses: assets.draftsInUse(), shown: assets.shownBy(site.pages) };
}

const LARGE = { maxBytes: 10 };
/** What the server says of the name; the state, what the page shows, its problems, and the alt text it takes. */
const STATES = {
  'no such item': [() => ({}), 'new', 'draft', ['CONTENT_IMAGE_ALT_MISSING'], ''],
  'other bytes in every version': [() => ({ items: item([first, second]) }), 'different', 'draft', [], 'An arm.'],
  'the current version': [() => ({ items: item([first, mine]) }), 'current', 'catalog', [], 'An arm.'],
  'an earlier version': [() => ({ items: item([mine, second]) }), 'earlier', 'catalog', [], 'An arm.'],
  'restored, so the current and an earlier one': [
    () => ({ items: item([mine, second, mine]) }),
    ...['current', 'catalog', [], 'An arm.'],
  ],
  'no versions told': [() => ({ items: item([first], { history: false }) }), ...['unverified', 'draft', [], 'An arm.']],
  'other bytes, and not all versions told': [
    () => ({ items: item([first, second], { complete: false }) }),
    ...['unverified', 'draft', [], 'An arm.'],
  ],
  'an earlier version, and not all told': [
    () => ({ items: item([mine, second], { complete: false }) }),
    ...['earlier', 'catalog', [], 'An arm.'],
  ],
  'no versions told, the current bytes': [
    () => ({ items: item([mine], { history: false }) }),
    ...['current', 'catalog', [], 'An arm.'],
  ],
  'a timeout': [() => ({ refuses: new Error('timed out') }), 'unverified', 'draft', [], ''],
  'access refused': [() => ({ refuses: new Error('ROLE_FORBIDS') }), 'unverified', 'draft', [], ''],
  'no link': [() => ({ unasked: true }), 'unverified', 'draft', [], ''],
  'a former name': [() => ({ items: item([first], { at: 'signs/new' }) }), 'invalid', null, ['CONTENT_ASSET_DRAFT']],
  'a former name, the same bytes': [
    () => ({ items: item([mine], { at: 'signs/new' }) }),
    ...['invalid', null, ['CONTENT_ASSET_DRAFT']],
  ],
  'a picture in the trash': [
    () => ({ items: item([first], { isTrashed: true }) }),
    'invalid',
    null,
    ['CONTENT_ASSET_DRAFT'],
  ],
  'a picture in the trash, the same bytes': [
    () => ({ items: item([mine], { isTrashed: true }) }),
    ...['invalid', null, ['CONTENT_ASSET_DRAFT']],
  ],
  'an item that is no picture': [
    () => ({ items: item([first], { kind: 'file' }) }),
    ...['invalid', null, ['CONTENT_ASSET_DRAFT']],
  ],
  'over the limit of the site': [() => LARGE, 'invalid', null, ['CONTENT_ASSET_DRAFT']],
};
const item = (versions, more) => ({ 'signs/arm': itemOf(versions, more) });
for (const [name, [state, expected, shows, codes, alt]] of Object.entries(STATES)) {
  test(`a draft beside the catalog: ${name} → ${expected}`, T, async () => {
    await draft(folder, 'signs/arm.png', mine);
    const { page, codes: found, uses, shown } = await built(state());
    assert.deepEqual(found, codes);
    assert.deepEqual(
      uses.map(({ name: at, file, state: is }) => [at, file, is]),
      [['signs/arm', `${DRAFTS}/signs/arm.png`, expected]],
    );
    if (shows === null) return assert.equal(page.body, null);
    assert.match(page.body, new RegExp(`src="/${shows}/`));
    assert.ok(page.body.includes(`alt="${alt}"`), page.body);
    assert.deepEqual(
      shown.map(({ draft: name }) => name),
      [shows === 'draft' ? 'signs/arm' : null],
    );
    if (shows === 'draft') assert.equal(page.assets, undefined, 'a draft is no use of an item');
  });
}

test('the versions are asked for only where a draft is compared, and in the one question', T, async () => {
  const state = { items: item([first]) };
  await built(state);
  await draft(folder, 'signs/arm.png', mine);
  await built(state, '![x](asset:signs/arm) ![y](asset:signs/leg)');
  assert.deepEqual(state.asked, [
    { names: ['signs/arm'], versions: false },
    { names: ['signs/arm', 'signs/leg'], versions: true },
  ]);
});

const frames = async () => {
  const stacked = await sharp({ create: { width: 4, height: 8, channels: 3, background: '#123' } })
    .png()
    .toBuffer();
  const other = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#fed' } })
    .png()
    .toBuffer();
  const image = await sharp(stacked)
    .composite([{ input: other, top: 0, left: 0 }])
    .raw()
    .toBuffer();
  return sharp(image, { raw: { width: 4, height: 8, channels: 3, pageHeight: 4 } })
    .gif({ delay: [100, 100] })
    .toBuffer();
};
async function sparse(at, size) {
  await write(folder, at, '');
  const handle = await open(path.join(folder, at), 'r+');
  await handle.truncate(size);
  await handle.close();
}
const put = (file, bytes = mine) => draft(folder, file, bytes);
/** What makes a file that claims `signs/arm` an error, and what is said. */
const INVALID = {
  'a broken picture': [() => put('signs/arm.png', mine.subarray(0, mine.length / 2)), /not a PNG image/],
  'a file being written': [() => put('signs/arm.png', Buffer.alloc(0)), /not a PNG image/],
  'another format than its extension': [() => put('signs/arm.jpg'), /not a JPEG image/],
  'an animation': [async () => put('signs/arm.gif', await frames()), /animation/],
  'more bytes than an original may have': [() => sparse(`${DRAFTS}/signs/arm.png`, 65 * 1024 * 1024), /at most 64/],
  'two extensions': [() => Promise.all([put('signs/arm.png'), put('signs/arm.jpeg')]), /2 files are a draft/],
  'another spelling of the file': [() => put('signs/Arm!.png'), /not named/],
  'another spelling of the folder': [() => put('Signs_/arm.png').then(() => put('Sígns/arm.png')), /not named/],
  'a format no page shows': [() => put('signs/arm.svgz', '<svg/>'), /format SVGZ/],
  'an SVG that no browser draws': [() => put('signs/arm.svg', '<svg/>'), /is no SVG.*\(line 1\)/],
  'a link to a picture': [
    async () => {
      await mkdir(path.join(folder, DRAFTS, 'signs'), { recursive: true });
      await symlink(await write(folder, 'mine.png', mine), path.join(folder, DRAFTS, 'signs/arm.png'));
    },
    /is a link/,
  ],
  'a link to a folder': [
    async () => {
      await write(folder, 'elsewhere/arm.png', mine);
      await mkdir(path.join(folder, DRAFTS), { recursive: true });
      await symlink(path.join(folder, 'elsewhere'), path.join(folder, DRAFTS, 'signs'));
    },
    /is a link/,
  ],
  'the drafts folder is a link': [
    async () => {
      await write(folder, 'elsewhere/signs/arm.png', mine);
      await mkdir(path.join(folder, '.foliwake'), { recursive: true });
      await symlink(path.join(folder, 'elsewhere'), path.join(folder, DRAFTS));
    },
    /is a link/,
  ],
};
for (const [name, [make, says]] of Object.entries(INVALID)) {
  test(`${name}: an error with and without an answer, never the picture of the catalog`, T, async () => {
    await make();
    for (const state of [{ items: item([first]) }, { unasked: true }]) {
      const { page, codes, uses } = await built(state);
      assert.deepEqual(codes, ['CONTENT_ASSET_DRAFT']);
      assert.match(page.diagnostics[0].message, says);
      assert.ok(page.diagnostics[0].fix);
      assert.ok(!page.diagnostics[0].message.includes(root), 'no path of this computer');
      assert.equal(page.body, null);
      assert.deepEqual(
        uses.map(({ state: is }) => is),
        ['invalid'],
      );
    }
  });
}

/** The files of the folder, the name a page uses, and the file it shows; `!`: the error it is instead. */
const NAMED = {
  'two dashes': [['a--b.png'], 'a--b', 'a--b.png'],
  'a dash at the end': [['a-.png'], 'a-', 'a-.png'],
  'a name that folds to it is another name': [['a--b.png', 'a-.png'], 'a-b', null],
  'the exact file beside other spellings': [['A!b.png', 'a-b.png', 'a b.svg'], 'a-b', 'a-b.png'],
  'the exact folder beside another spelling': [['Set/p.png', 'set-1/p.png'], 'set-1/p', 'set-1/p.png'],
  'only another spelling': [['A b.png'], 'a-b', '!A b.png'],
  'two exact files beside another spelling': [['a-b.gif', 'a-b.png', 'A b.png'], 'a-b', '!a-b.gif'],
};
for (const [name, [files, asked, shows]] of Object.entries(NAMED)) {
  test(`which file a name means: ${name}`, T, async () => {
    for (const file of files) await put(file);
    const found = (await draftsHere().read([asked])).get(asked) ?? null;
    const shown = found && `${found.kind === 'bad' ? '!' : ''}${found.file.slice(DRAFTS.length + 1)}`;
    assert.equal(shown, shows);
  });
}

test('an id is the item of the catalog, whatever the drafts folder holds', T, async () => {
  await draft(folder, 'signs/arm.png', mine);
  await symlink(folder, path.join(folder, DRAFTS, 'all'));
  const { told } = itemOf([first]);
  const { page, uses } = await built({ items: { [`~${told.id}`]: itemOf([first]) } }, `![](asset:~${told.id})`);
  assert.match(page.body, new RegExp(`src="/catalog/${sha256(first)}`));
  assert.deepEqual(uses, []);
});

test('notes, hidden files and drafts of other names change nothing', T, async () => {
  await put('signs/arm.txt', 'the prompt');
  await put('signs/arm.psd', 'the source');
  await put('signs/.arm.png');
  await put('signs/arm-2.png');
  const { page, uses } = await built({ items: item([first]) });
  assert.match(page.body, /src="\/catalog\//);
  assert.deepEqual(uses, []);
});

const COMPONENT = [
  ...['```component', 'name: hero', 'title: Signs'],
  ...['image:', '  src: "asset:signs/arm"', '  alt: "An arm"', '```'],
].join('\n');
/** Every place an image can stand, with a draft and without any answer. */
const PLACES = {
  'an image in Markdown': ['![x](asset:signs/arm)'],
  'an image by reference': ['![x][arm]\n\n[arm]: asset:signs/arm'],
  'a decorative image': ['![ ](asset:signs/arm)'],
  'the page image': ['Text.', 'image: asset:signs/arm\n'],
  'a component field': [COMPONENT],
};
for (const [name, [body, fields]] of Object.entries(PLACES)) {
  test(`${name} shows the draft`, T, async () => {
    await put('signs/arm.png');
    await writePage(folder, 'a', body, fields);
    const assets = assetsOf({ unasked: true });
    const site = await buildSite({ cwd: folder, contentRoot: path.join(folder, 'content'), assets });
    const [page] = site.pages;
    assert.deepEqual(page.diagnostics, []);
    const src = `/draft/${sha256(mine)}`;
    assert.ok(fields ? page.image === src : page.body.includes(`src="${src}"`), page.body);
    assert.equal(assets.shownBy(site.pages).length, 1);
  });
}

test('without an answer only the picture of the catalog is a placeholder, and only it is warned of', T, async () => {
  await put('signs/arm.png');
  const { page, codes } = await built({ unasked: true }, '![x](asset:signs/arm)\n\n![y](asset:signs/leg)');
  assert.deepEqual(codes, ['CONTENT_ASSET_UNCHECKED']);
  assert.match(page.body, /src="\/draft\/.*src="\/placeholder\//s);
});

test('of 480 drafts only the named ones are read, and again only when they changed', T, async (t) => {
  const names = Array.from({ length: 480 }, (_, n) => `set/p${n}`);
  await Promise.all(names.map((name) => put(`${name}.png`)));
  await new Promise((resolve) => setTimeout(resolve, 80)); // past the time a change needs to settle
  const reads = t.mock.method(fs, 'open'); // the module's own object, which its named import follows
  syncBuiltinESMExports();
  const drafts = draftsHere();
  const readOnce = async (asked) => {
    const before = reads.mock.callCount();
    const found = await drafts.read(asked);
    return [found.size, reads.mock.callCount() - before];
  };
  assert.deepEqual(await readOnce(['set/p1', 'set/p2', 'signs/none']), [2, 2]);
  assert.deepEqual(await readOnce(['set/p1', 'set/p2']), [2, 0]);
  await put('set/p2.png', second);
  await rename(path.join(folder, DRAFTS, 'set/p3.png'), path.join(folder, DRAFTS, 'set/p1.png'));
  assert.deepEqual(await readOnce(['set/p1', 'set/p2', 'set/p3']), [2, 2]);
  assert.equal((await drafts.read(['set/p2'])).get('set/p2').version.sha256, sha256(second));
  t.mock.restoreAll();
  syncBuiltinESMExports();
});

test('the bytes of a draft are those its page was made with, or none', T, async () => {
  const at = await put('signs/arm.png');
  const found = (await draftsHere().read(['signs/arm'])).get('signs/arm');
  assert.deepEqual(await found.read(), await readFile(at));
  await writeFile(at, second);
  await assert.rejects(found.read(), /changed/);
});
