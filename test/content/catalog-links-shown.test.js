// A file of the media catalog is a use of a page only when the finished HTML links it (src/content/catalog-links.ts):
// whatever swallows a link on the way is told as an error, and its file is neither recorded nor asked for.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, test } from 'node:test';

import { checkedAssets } from '../../dist/catalog/index.js';
import { buildSite } from '../../dist/content/index.js';
import { localReferences } from '../../dist/content/reference-resolve.js';
import { readReferenceTables } from '../../dist/content/references.js';
import { PACK, pageText, siteWith } from './data-helpers.js';

const ITEM = {
  ...{ id: `as_${'1'.repeat(20)}`, path: 'manuals/engine', kind: 'file', aliases: [], state: 'active', current: 1 },
  fields: {},
  versions: [{ n: 1, sha256: '1'.repeat(64), ext: 'fwdl', original: 'pdf', bytes: 5, class: 'media' }],
};
const state = { items: { [ITEM.id]: ITEM } };

const TABLE = { schema: 'foliwake-references/1', pattern: '^[0-9.]+$' };
const table = (render, entries) => ({ ...TABLE, render, sets: { '*': entries } });
const KINDS = {
  sign: table('image', { 2.3: { image: 'sign/2.3.svg', name: { en: 'A sign' } } }),
  law: table('term', { 1: { label: { en: 'Art. 1' }, href: '/law' }, 2: { label: { en: 'Art. 2' } } }),
};

async function references() {
  const { tables, issues } = await readReferenceTables({
    referenceFiles: async () => Object.keys(KINDS).map((kind) => `references/${kind}.json`),
    isFile: async () => true,
    readBytes: async (file) => Buffer.from(JSON.stringify(KINDS[/(\w+)\.json$/.exec(file)[1]])),
  });
  assert.deepEqual(issues, []);
  return localReferences(tables);
}

const dirs = [];
after(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

/** A page with this body: its diagnostics by code, its assets and body, and the files its build asked for. */
async function compiled(body, { authoring = null, soft = false } = {}) {
  const cwd = await siteWith({ 'p.md': pageText(body, { authoring }) });
  dirs.push(cwd);
  const asked = [];
  const catalog = { read: async () => ({ state }) };
  const assets = {
    ...checkedAssets({ catalog, maxBytes: 1, suggest: true }),
    requireFile: async (_asset, { occ }) => void asked.push(occ),
  };
  const siteBlocks = { pack: PACK, soft };
  const built = await buildSite({ cwd, siteBlocks, assets, references: await references() });
  const [page] = built.pages;
  return { ...page, asked, codes: page.diagnostics.map(({ code }) => code) };
}

const inBlock = (text) => `:::story-map\n\n## Map\n\n${text}\n\n:::`;
const LINK = '<asset:manuals/engine>';
const SWALLOWED = {
  'the text of a reference that is shown as a picture': `[${LINK}](sign:2.3)`,
  'emphasis in the text of such a reference': `[see **${LINK}**](sign:2.3)`,
  'a cell beyond the columns of its table': `| A |\n| --- |\n| one | [m](asset:manuals/engine) |`,
};
for (const [where, text] of Object.entries(SWALLOWED)) {
  test(`a link in ${where} is refused: no use, no file asked for`, async () => {
    const page = await compiled(text);
    assert.ok(page.codes.includes('CONTENT_ASSET_NOT_LINKED'), page.codes.join());
    assert.deepEqual([page.body, page.assets, page.asked], [null, undefined, []]);
    const { message, line } = page.diagnostics.find(({ code }) => code === 'CONTENT_ASSET_NOT_LINKED');
    assert.match(message, /"asset:manuals\/engine" is not on the page/);
    assert.ok(line > 7, 'at the link');
  });
}

test('a link that a block field swallows is refused as well', async () => {
  for (const field of [`[${LINK}](sign:2.3)`, `- [${LINK}](sign:2.3)`]) {
    const page = await compiled(inBlock(field), { authoring: 'blocks-v2' });
    assert.deepEqual([page.codes, page.assets, page.asked], [['CONTENT_ASSET_NOT_LINKED'], undefined, []]);
  }
});

test('one link of two is swallowed: the page has no body, so the other is no use either', async () => {
  const page = await compiled(`[m](asset:manuals/engine)\n\n[${LINK}](sign:2.3)`);
  assert.deepEqual([page.codes, page.assets, page.asked], [['CONTENT_ASSET_NOT_LINKED'], undefined, []]);
});

test('a link in the text of a term that is a link itself is a nested link, in running text and in a block', async () => {
  for (const [text, options] of [[`[${LINK}](law:1)`], [inBlock(`[${LINK}](law:1)`), { authoring: 'blocks-v2' }]]) {
    const page = await compiled(text, options);
    assert.deepEqual([page.codes, page.assets, page.asked], [['CONTENT_LINK_NESTED'], undefined, []]);
  }
});

test('what is no link of the page is no use: alt text, code, a definition nobody uses', async () => {
  const quiet = ['`asset:manuals/engine`', '```\n[m](asset:manuals/engine)\n```', '[r]: asset:manuals/engine'];
  const page = await compiled(quiet.join('\n\n'));
  assert.deepEqual([page.codes, page.assets, page.asked], [[], undefined, []]);
});

test('a link that is really there is a use: also in a term without a link, and in an unknown reference', async () => {
  for (const text of [`[${LINK}](law:2)`, `[${LINK}](sign:9)`, `| A |\n| --- |\n| ${LINK} |`]) {
    const { body, assets, asked } = await compiled(text);
    assert.match(body, /<a href="\/media\/1{64}\.fwdl"[^>]* download="engine\.pdf">/, text);
    assert.doesNotMatch(body, /occurrence/i);
    assert.deepEqual([assets.uses.map(({ occ }) => occ), asked], [['body:file:1'], ['body:file:1']]);
  }
});

test('a file is not asked for when its link stands in a block that the code cannot build', async () => {
  const page = await compiled(':::player\n\n[m](asset:manuals/engine)\n\n:::', { authoring: 'blocks-v2', soft: true });
  assert.deepEqual([page.codes, page.assets, page.asked], [['BLOCKS_UNKNOWN'], undefined, []]);
  assert.deepEqual(
    page.assetNames.map(({ reference }) => reference),
    ['asset:manuals/engine'],
  );
});
