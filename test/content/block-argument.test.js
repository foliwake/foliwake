// The argument of a block, `:::name <word>`: the block's own pattern says what it may be, and it reaches the page as it
// was written, whatever signs it has.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { fromHtml } from 'hast-util-from-html';

import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';

const fields = [{ name: 'text', type: 'text', min: 1, max: null }];
const title = { name: 'title', type: 'heading', level: 3, min: 1, max: 1 };
const anyWord = { name: 'word', pattern: '^.{1,300}$' };
const BLOCKS = {
  scene: { argument: anyWord, fields: [{ ...title, min: 0 }, ...fields] },
  part: { argument: anyWord, fields: [title, ...fields], details: 'title' },
  place: { argument: { name: 'place', pattern: '^[a-z]+$' }, fields },
};
const { pack } = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: BLOCKS }));

/** The pages of `bodies` (id → Markdown), built together. */
async function built(bodies) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'fw-argument-'));
  try {
    await mkdir(path.join(cwd, 'content'));
    for (const [id, body] of Object.entries(bodies)) {
      const front = `id: ${id}\npath: /${id}\ntitle: ${id}\nauthoring: blocks-v3`;
      await writeFile(path.join(cwd, 'content', `${id}.md`), `---\n${front}\n---\n# T\n\n${body}\n`);
    }
    const { pages } = await buildSite({ cwd, siteBlocks: { pack, soft: false } });
    return Object.fromEntries(pages.map((page) => [page.id, page]));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const blockWith = (name, word, text = 'Text.') => `:::${name} ${word}\n\n${text}\n\n:::`;
const elementsIn = ({ children }) => children.filter(({ type }) => type === 'element');
/** The block of a page that holds nothing else, in the page's one section. */
function blockIn({ body }) {
  const [section] = elementsIn(fromHtml(body, { fragment: true }));
  return elementsIn(section).find(({ properties }) => properties.dataComponent !== undefined);
}

const WORDS = {
  'a quotation mark': '"scene',
  'a closed quotation': '"scene"',
  'an apostrophe': "scene's",
  'a backtick': '`scene',
  'two backticks': '`scene`',
  'angle brackets': '<b>',
  'the end of an attribute and a tag': '"><script>alert(1)</script>',
  'another attribute': '"onclick="alert(1)',
  'a character reference': '&quot;scene&#34;',
  'a backslash': '\\"scene',
  'another alphabet': 'სცენა',
  'many letters': 'a'.repeat(300),
};

/** The tag of each block, and of what it holds. */
const TAGS = { scene: ['div', 'h3', 'div'], part: ['details', 'summary', 'div'] };

test('an argument with any sign is carried to the page as it was written', async () => {
  for (const [name, word] of Object.entries(WORDS)) {
    for (const [block, tags] of Object.entries(TAGS)) {
      const { p } = await built({ p: blockWith(block, word, '### Title\n\nText.') });
      assert.notEqual(p.body, null, `${name}\n${JSON.stringify(p.diagnostics)}`);
      const { tagName, properties, children } = blockIn(p);
      assert.deepEqual(properties, { dataComponent: block, className: [block], dataArgument: word }, name);
      const inside = elementsIn({ children }).map((child) => child.tagName);
      assert.deepEqual([tagName, ...inside], tags, name);
    }
  }
});

test('an argument the pattern does not take is an error on its page, and the other pages are built', async () => {
  const { bad, good } = await built({ bad: blockWith('place', '"scene'), good: blockWith('scene', '"scene') });
  assert.equal(bad.body, null);
  const [{ code, line }] = bad.diagnostics;
  assert.deepEqual([code, line], ['BLOCKS_ARGUMENT_INVALID', 9]);
  assert.match(good.body, /data-argument="&#x22;scene"/);
});
