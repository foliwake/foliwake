// The alternative text of images: a description, a decision that the picture is decorative (one space
// between the brackets, `![ ](picture.jpg)`), or nothing, which stays a warning. Everywhere an image can stand.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';
import { FIXTURES } from './helpers.js';

const ROAD = path.join(FIXTURES, 'f08', 'content', 'images', 'road.jpg');
const PHOTO = { fields: [{ name: 'picture', type: 'image' }] };
const CARD = { fields: [{ name: 'caption', type: 'text' }] };
const PACK = JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { photo: PHOTO, card: CARD } });

async function pageOf(body, authoring = 'blocks-v2') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-decorative-'));
  try {
    await mkdir(path.join(dir, 'content', 'images'), { recursive: true });
    await copyFile(ROAD, path.join(dir, 'content', 'images', 'road.jpg'));
    const front = `---\nid: p\npath: /p\ntitle: P\nauthoring: ${authoring}\n---\n`;
    await writeFile(path.join(dir, 'content', 'p.md'), `${front}# P\n\n${body}\n`);
    const built = await buildSite({ cwd: dir, siteBlocks: { pack: parsePack(PACK).pack } });
    return built.pages[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const codes = (page) => page.diagnostics.map(({ code }) => code);

const PLACES = {
  'in the body': (image) => `Text.\n\n${image}`,
  'in a sentence': (image) => `Beside ${image} the words.`,
  'in a link': (image) => `[${image} Home](/p)`,
  'in an image field of a block': (image) => `:::photo\n\n${image}\n\n:::`,
  'in the text of a block': (image) => `:::card\n\nBeside ${image} the words.\n\n:::`,
};

for (const [place, write] of Object.entries(PLACES)) {
  test(`${place}: a space between the brackets says decorative, an empty pair is reported`, async () => {
    const decorative = await pageOf(write('![ ](images/road.jpg)'));
    assert.deepEqual(codes(decorative), []);
    assert.match(decorative.body, /<img [^>]*alt=""/, 'rendered as an empty alt, without the space');

    const forgotten = await pageOf(write('![](images/road.jpg)'));
    assert.deepEqual(codes(forgotten), ['CONTENT_IMAGE_ALT_MISSING']);
    assert.match(forgotten.body, /<img [^>]*alt=""/);
    assert.match(forgotten.diagnostics[0].fix, /`!\[ \]\(…\)`/, 'the advice names the form that ends the warning');
  });
}

test('a hero written in Markdown follows the same rule; its YAML form says it with alt: ""', async () => {
  const hero = (image) => `:::hero\n\n## Title\n\nText.\n\n${image}\n\n:::`;
  const decorative = await pageOf(hero('![ ](images/road.jpg)'), 'blocks-v1');
  assert.deepEqual(codes(decorative), []);
  assert.match(decorative.body, /<img data-field="image" [^>]*alt=""/);
  assert.deepEqual(codes(await pageOf(hero('![](images/road.jpg)'), 'blocks-v1')), ['CONTENT_IMAGE_ALT_MISSING']);

  const yaml = 'name: hero\ntitle: Title\nimage:\n  src: ./images/road.jpg\n  alt: ""\n';
  const fenced = await pageOf(`\`\`\`component\n${yaml}\`\`\``, 'blocks-v1');
  assert.deepEqual(codes(fenced), []);
  assert.match(fenced.body, /<img data-field="image" [^>]*alt=""/);
});

const BLANKS = { 'a tab': '\t', 'a line break': '\n', 'a non-breaking space': '\u00a0', 'its entity': '&nbsp;' };

for (const [name, blank] of Object.entries(BLANKS)) {
  test(`${name} between the brackets says nothing: reported, and rendered as an empty alt`, async () => {
    for (const alt of [blank, ` ${blank} `]) {
      const page = await pageOf(`Text ![${alt}](images/road.jpg) here.`);
      assert.deepEqual(codes(page), ['CONTENT_IMAGE_ALT_MISSING']);
      assert.match(page.body, /<img [^>]*alt=""/);
    }
  });
}

test('several spaces are one word; the YAML of a component keeps a blank alt as written', async () => {
  assert.deepEqual(codes(await pageOf('![   ](images/road.jpg)')), []);
  const yaml = 'name: hero\ntitle: Title\nimage:\n  src: ./images/road.jpg\n  alt: " "\n';
  const page = await pageOf(`\`\`\`component\n${yaml}\`\`\``, 'blocks-v1');
  assert.deepEqual(codes(page), []);
  assert.match(page.body, /alt=" "/);
});

test('a link needs a name: text, or a described picture', async () => {
  const road = 'images/road.jpg';
  for (const named of [`[![ ](${road}) Home](/p)`, `[![Home](${road})](/p)`, '[`code`](/p)', '[**Home**](/p)']) {
    assert.deepEqual(codes(await pageOf(named)), [], named);
  }
  for (const unnamed of [`[![ ](${road})](/p)`, `[![ ](${road}) ![ ](${road})](/p)`, '[](/p)', '[ ][home]']) {
    const page = await pageOf(`${unnamed}\n\n[home]: /p`);
    assert.deepEqual(codes(page), ['CONTENT_LINK_UNNAMED'], unnamed);
    assert.equal(page.diagnostics[0].severity, 'warning');
  }
  const forgotten = await pageOf(`[![](${road})](/p)`);
  assert.deepEqual(codes(forgotten), ['CONTENT_IMAGE_ALT_MISSING'], 'said once: its description names the link');
});

test('a description keeps its spaces as written', async () => {
  const page = await pageOf('![ A road ](images/road.jpg)');
  assert.deepEqual(codes(page), []);
  assert.match(page.body, /alt=" A road "/);
});
