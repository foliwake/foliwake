// Links to files of the media catalog while a page is compiled (src/content/catalog-links.ts): in block fields, beside
// reference kinds, in a block that the code cannot build, and with the page cache. What an entry records of them:
// test/catalog/file-links.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, test } from 'node:test';

import { checkedAssets } from '../../dist/catalog/index.js';
import { buildSite } from '../../dist/content/index.js';
import { pageCacheIn } from '../../dist/content/page-cache.js';
import { UNDECLARED_REFERENCES } from '../../dist/content/reference-resolve.js';
import { readReferenceTables } from '../../dist/content/references.js';
import { DATA, PACK, dataLinkTag, pageText, siteWith } from './data-helpers.js';

const ID = (digit) => `as_${digit.repeat(20)}`;
const itemOf = (digit, at, more = {}) => ({
  ...{ id: ID(digit), path: at, kind: 'audio', aliases: [], state: 'active', current: 1, fields: {} },
  versions: [{ n: 1, sha256: digit.repeat(64), ext: 'mp3', bytes: 5, class: 'media' }],
  ...more,
});
const INTRO = itemOf('1', 'voice/intro');
const GONE = itemOf('2', 'voice/gone', { state: 'trashed' });
const LISTEN = dataLinkTag({
  href: `/media/${'1'.repeat(64)}.mp3`,
  type: 'audio/mpeg',
  kind: 'audio',
  name: 'intro.mp3',
});

const dirs = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});
async function folderOf(files) {
  const dir = await siteWith(files);
  dirs.push(dir);
  return dir;
}

const assetsOf = (...items) => {
  const state = { items: Object.fromEntries(items.map((item) => [item.id, item])) };
  return checkedAssets({ catalog: { read: async () => ({ state }) }, maxBytes: 1, suggest: true });
};

async function compiled(body, { authoring = null, ...options } = {}) {
  const cwd = await folderOf({ 'p.md': pageText(body, { authoring }) });
  const built = await buildSite({ cwd, siteBlocks: { pack: PACK }, assets: assetsOf(INTRO, GONE), ...options });
  const [result] = built.pages;
  return { ...result, codes: result.diagnostics.map(({ code }) => code) };
}

const BLOCK =
  ':::story-map\n\n## Map\n\n[Listen](asset:voice/intro) first.\n\n- [Listen][l]\n\n:::\n\n[l]: asset:voice/intro';

for (const authoring of ['blocks-v2', 'blocks-v3']) {
  test(`${authoring}: a link in the text and list fields of a block is one like any other`, async () => {
    const { codes, body, assets, data } = await compiled(BLOCK, { authoring });
    assert.deepEqual(codes, []);
    assert.equal(body.split(LISTEN).length, 3, body);
    assert.deepEqual(
      assets.uses.map(({ occ, use }) => [occ, use]),
      [
        ['body:file:1', 'file'],
        ['body:file:2', 'file'],
      ],
    );
    assert.equal(data, undefined, 'no file of the content folder');
  });
}

test('a video: its type and kind, for a block of the site to play, with or without `files`', async () => {
  const video = { versions: [{ n: 1, sha256: '3'.repeat(64), ext: 'mp4', bytes: 5, class: 'media' }], kind: 'video' };
  const assets = assetsOf(itemOf('3', 'video/turn', video));
  const facts = { href: `/media/${'3'.repeat(64)}.mp4`, type: 'video/mp4', kind: 'video', name: 'turn.mp4' };
  for (const data of [undefined, DATA]) {
    const { codes, body } = await compiled('[Watch](asset:video/turn)', { assets, ...(data ? { data } : {}) });
    assert.deepEqual(codes, []);
    assert.ok(body.includes(`${dataLinkTag(facts)}Watch</a>`), body);
  }
});

test('a heading field takes no link to a file', async () => {
  const wrong = await compiled(':::story-map\n\n## [Map](asset:voice/intro)\n\n:::', { authoring: 'blocks-v2' });
  assert.equal(wrong.body, null);
  assert.match(wrong.diagnostics[0].message, /not allowed in .*text or list field/);
});

test('before the first code release a link is still one to the catalog, not to an unknown kind', async () => {
  const { codes, body } = await compiled('[Listen](asset:voice/intro) `asset:x`', {
    references: UNDECLARED_REFERENCES,
  });
  assert.deepEqual(codes, []);
  assert.ok(body.includes(LISTEN), body);
});

test('a site with `files` takes the link for no data file of its own', async () => {
  const { codes, body, data } = await compiled('[Listen](asset:voice/intro)', { data: DATA });
  assert.deepEqual([codes, data], [[], undefined]);
  assert.ok(body.includes(LISTEN), body);
});

const soft = { siteBlocks: { pack: PACK, soft: true }, authoring: 'blocks-v2' };
const UNKNOWN = ':::player\n\n[Gone](asset:voice/gone) [Listen](asset:voice/intro)\n\n:::';

test('a block that the code does not know: its links are named, and neither recorded nor judged', async () => {
  const { codes, assets, assetNames, body } = await compiled(UNKNOWN, soft);
  assert.deepEqual(codes, ['BLOCKS_UNKNOWN']);
  assert.equal(assets, undefined);
  assert.deepEqual(
    assetNames.map(({ reference }) => reference),
    ['asset:voice/gone', 'asset:voice/intro'],
  );
  assert.match(body, /cannot be shown/);
  const beside = await compiled(`${UNKNOWN}\n\n[Listen](asset:voice/intro)`, soft);
  assert.deepEqual(
    beside.assets.uses.map(({ occ }) => occ),
    ['body:file:3'],
    'numbered from the source alone',
  );
});

test('links inside a link are refused', async () => {
  assert.ok((await compiled('[a <asset:voice/intro>](https://example.com)')).codes.includes('CONTENT_LINK_NESTED'));
});

test('a kept page is made again when a linked item has a new version, or went to the trash', async () => {
  const cwd = await folderOf({ 'p.md': pageText('[Listen](asset:voice/intro)') });
  const stateDir = await folderOf({});
  const build = async (item) => {
    const assets = assetsOf(item);
    const pageCache = pageCacheIn(stateDir, 'test-links', {}, { digestOf: () => undefined, assets });
    return (await buildSite({ cwd, assets, pageCache })).pages[0];
  };
  const first = await build(INTRO);
  assert.deepEqual(await build(INTRO), first);
  const version = { n: 2, sha256: '3'.repeat(64), ext: 'mp3', bytes: 6, class: 'media' };
  const next = await build({ ...INTRO, current: 2, versions: [...INTRO.versions, version] });
  assert.match(next.body, new RegExp(`/media/${'3'.repeat(64)}\\.mp3`));
  assert.equal((await build({ ...INTRO, state: 'trashed' })).diagnostics[0].code, 'CONTENT_ASSET_TRASHED');
});

test('a site cannot declare a reference kind that is named as the catalog is', async () => {
  const source = { referenceFiles: async () => ['references/asset.json'], isFile: async () => true };
  const { tables, issues } = await readReferenceTables({ ...source, readBytes: async () => Buffer.from('{}') });
  assert.equal(tables, null);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /"asset" cannot be a reference kind: `asset:…` names an item of the media catalog/);
});
