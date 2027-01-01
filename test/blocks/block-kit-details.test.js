// A block with `details` and the block kit, unchanged, in a real browser: the block is a native <details>, and the kit
// reads the same fields from it as from the same block without the key.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { useBrowser } from '../browser/setup.js';

const ctx = useBrowser();
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROAD = path.join(HERE, '../fixtures/content/f08/content/images/road.jpg');
const FIELDS = [
  { name: 'title', type: 'heading', level: 3 },
  { name: 'text', type: 'text', max: null },
  { name: 'steps', type: 'list', min: 0 },
  { name: 'picture', type: 'image', min: 0 },
];
const BLOCKS = { plain: { fields: FIELDS }, disclosed: { details: 'title', fields: FIELDS } };
const CONTENT = [
  '### Show **the**  *answer* `f/8` {#NAME}',
  'More light.',
  'Less depth.',
  '* One\n* Two',
  '![A road](images/road.jpg "The caption")',
].join('\n\n');

let body;
before(async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-kit-details-'));
  try {
    await mkdir(path.join(dir, 'content', 'images'), { recursive: true });
    await copyFile(ROAD, path.join(dir, 'content', 'images', 'road.jpg'));
    const blocks = Object.keys(BLOCKS).map((name) => `:::${name}\n\n${CONTENT.replace('NAME', name)}\n\n:::`);
    const front = '---\nid: p\npath: /p\ntitle: P\nauthoring: blocks-v3\n---\n# P\n\n';
    await writeFile(path.join(dir, 'content', 'p.md'), `${front}${blocks.join('\n\n')}\n`);
    const { pack } = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: BLOCKS }));
    const [page] = (await buildSite({ cwd: dir, siteBlocks: { pack } })).pages;
    assert.deepEqual(page.diagnostics, []);
    ({ body } = page);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function open(options) {
  for (const file of ['block-kit.js', 'lit-html.js']) {
    const source = await readFile(path.join(HERE, '../../site-kit', file), 'utf8');
    ctx.server.override(`/_foliwake/${file}`, { body: source });
  }
  const head = '<meta charset="utf-8"><title>T</title>';
  const html = `<!doctype html><html lang="en"><head>${head}</head><body><main>${body}</main></body></html>`;
  const { page } = await ctx.open(options);
  await page.goto(ctx.server.setPage('/page', html));
  return page;
}

test('readFields and ctx.field give what they give for the same block without `details`', async () => {
  const page = await open();
  const read = await page.evaluate(async () => {
    const { defineBlock, readFields } = await import('/_foliwake/block-kit.js');
    const of = (name) => {
      const root = document.querySelector(`[data-component="${name}"]`);
      let seen;
      defineBlock(name, (fields, c) => {
        const elements = Object.keys(fields).map((field) => c.field(field));
        const items = c.list('steps', () => {});
        seen = {
          fields,
          names: elements.map((element) => element?.getAttribute('data-field')),
          texts: elements.map((element) => element?.textContent.replace(/\s+/g, ' ').trim()),
          tags: elements.map((element) => element?.localName),
          items: items.map((item) => item.textContent),
        };
      })(root);
      return { ...seen, direct: readFields(root), root: root.localName };
    };
    return { plain: of('plain'), disclosed: of('disclosed') };
  });
  const { plain, disclosed } = read;
  assert.equal(plain.fields.title, 'Show the answer f/8');
  assert.deepEqual(Object.keys(plain.fields), ['title', 'text', 'steps', 'picture']);
  for (const key of ['fields', 'direct', 'names', 'texts', 'items']) assert.deepEqual(disclosed[key], plain[key], key);
  assert.deepEqual([plain.root, disclosed.root], ['div', 'details']);
  // The only difference a script can see: the element of the first field is the summary, with the heading inside.
  assert.deepEqual(plain.tags, ['h3', 'div', 'ul', 'figure']);
  assert.deepEqual(disclosed.tags, ['summary', 'div', 'ul', 'figure']);
});

test('the block opens without JavaScript, and its heading keeps its anchor', async () => {
  const page = await open({ javaScriptEnabled: false });
  const text = page.locator('[data-component="disclosed"] [data-field="text"]');
  assert.equal(await text.isVisible(), false);
  await page.locator('[data-component="disclosed"] > summary').click();
  assert.equal(await text.isVisible(), true);
  assert.equal(await page.locator('summary > h3#disclosed').count(), 1);
});
