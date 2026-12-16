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

async function pageOf(body, authoring = 'blocks-v2', { files = {}, options = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-decorative-'));
  try {
    await mkdir(path.join(dir, 'content', 'images'), { recursive: true });
    await copyFile(ROAD, path.join(dir, 'content', 'images', 'road.jpg'));
    const front = `---\nid: p\npath: /p\ntitle: P\nauthoring: ${authoring}\n---\n`;
    await writeFile(path.join(dir, 'content', 'p.md'), `${front}# P\n\n${body}\n`);
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, 'content', file)), { recursive: true });
      await writeFile(path.join(dir, 'content', file), text);
    }
    const built = await buildSite({ cwd: dir, siteBlocks: { pack: parsePack(PACK).pack }, ...options });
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

test('a data link needs a name too, in the body and in the text of a block', async () => {
  const troops = JSON.stringify({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [1, 2] } });
  const data = { allow: [], maxReleaseBytes: 1024 * 1024 };
  const site = { files: { 'data/troops.geojson': troops }, options: { data } };
  for (const place of [(link) => `See ${link} here.`, (link) => `:::card\n\nSee ${link} here.\n\n:::`]) {
    const named = await pageOf(place('[![ ](images/road.jpg) Troops](./data/troops.geojson)'), 'blocks-v2', site);
    assert.deepEqual(codes(named), []);
    const unnamed = await pageOf(place('[![ ](images/road.jpg)](./data/troops.geojson)'), 'blocks-v2', site);
    assert.deepEqual(codes(unnamed), ['CONTENT_LINK_UNNAMED'], 'said once');
    assert.equal(unnamed.diagnostics[0].severity, 'warning');
    assert.match(
      unnamed.body,
      /<a href="[^"]*troops\.geojson"[^>]*><img [^>]*alt=""[^>]*><\/a>/,
      'rendered all the same',
    );
  }
});

test('a link in the Markdown of a lesson step needs a name: a warning, and the lesson renders', async () => {
  const question = [
    '    question:',
    '      id: q-one',
    '      prompt: Which one?',
    '      options:',
    '        - id: a',
    '          text: This',
    '        - id: b',
    '          text: That',
    '      correct: a',
    '      feedback: This one.',
  ];
  const lesson = (link) => {
    const step = ['  - id: s-one', '    title: One', '    body: |', `      See ${link} now.`, ...question];
    return ['```component', 'name: lesson', 'lessonId: l-one', 'steps:', ...step, '```'].join('\n');
  };
  const named = await pageOf(lesson('[the page](/p)'), 'blocks-v1');
  assert.deepEqual(codes(named), []);
  const unnamed = await pageOf(lesson('[](/p)'), 'blocks-v1');
  assert.deepEqual(
    unnamed.diagnostics.map((d) => [d.code, d.severity, d.component, d.field, d.line, d.column]),
    [['CONTENT_LINK_UNNAMED', 'warning', 'lesson', 'steps[0].body', 16, 11]],
  );
  assert.match(unnamed.body, /data-component="lesson"[\s\S]*See <a href="\/p"><\/a> now\./);
  const { fix } = unnamed.diagnostics[0];
  assert.match(fix, /text/);
  assert.doesNotMatch(fix, /!\[|picture|image/, 'a picture is refused in the text of a lesson');
});

test('a description keeps its spaces as written', async () => {
  const page = await pageOf('![ A road ](images/road.jpg)');
  assert.deepEqual(codes(page), []);
  assert.match(page.body, /alt=" A road "/);
});
