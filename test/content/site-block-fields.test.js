// Site blocks: the `image` field (a <figure> filled through the body-image path:
// checks, variants, page media), images inside the text of text, list, choices and
// quote fields (an <img> filled the same way; not in heading fields) and heading
// anchors `{#id}` on blocks-v2 pages.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../../dist/content/index.js';
import { parsePack } from '../../dist/content/pack.js';

const ROAD = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/content/f08/content/images/road.jpg');
const SCENE = {
  label: { ru: 'Сцена' },
  argument: { name: 'preset', pattern: '^[a-z0-9_-]+/[A-Za-z0-9_-]+$' },
  fields: [
    { name: 'title', type: 'heading', level: 3, min: 0 },
    { name: 'captions', type: 'text', min: 0, max: null },
    { name: 'pictures', type: 'image', min: 0, max: null },
  ],
};
const PHOTO = { fields: [{ name: 'picture', type: 'image' }, { name: 'text', type: 'text', min: 0 }] };
const NOTE = { fields: [{ name: 'title', type: 'heading', level: 3 }, { name: 'text', type: 'text', max: null }] };
const CARD = {
  fields: [
    { name: 'title', type: 'heading', level: 3, min: 0 },
    { name: 'caption', type: 'text', min: 0 },
    { name: 'items', type: 'list', min: 0 },
    { name: 'options', type: 'choices', min: 0, ids: 'required', itemQuote: 'why', correct: { '': 'exactly-one' } },
    { name: 'explanation', type: 'quote', min: 0 },
  ],
};
const PACK = { schema: 'foliwake-blocks/1', blocks: { scene: SCENE, photo: PHOTO, note: NOTE, card: CARD } };

async function site(body, { authoring = 'blocks-v2' } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-block-fields-'));
  try {
    await mkdir(path.join(dir, 'content', 'images'), { recursive: true });
    await copyFile(ROAD, path.join(dir, 'content', 'images', 'road.jpg'));
    const front = authoring ? `authoring: ${authoring}\n` : '';
    await writeFile(path.join(dir, 'content', 'p.md'), `---\nid: p\npath: /p\ntitle: P\nlang: ru\n${front}---\n# P\n\n${body}\n`);
    const built = await buildSite({ cwd: dir, siteBlocks: { pack: parsePack(JSON.stringify(PACK)).pack } });
    return built.pages[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const errors = (p) => p.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);
const warnings = (p) => p.diagnostics.filter((d) => d.severity === 'warning').map((d) => d.code);

test('image field, repeated: figures in one data-field wrapper, srcset variants, caption from the title, page media', async () => {
  const p = await site(':::scene plant_watering/intro\n\n### Ситуация в саду\n\nСухая земля.\n\n![Лейка у грядки](images/road.jpg "Земля сухая")\n\n![Та же грядка](images/road.jpg)\n\n:::');
  assert.deepEqual(errors(p), []);
  assert.match(p.body, /<div data-field="pictures">\n<figure><img src="[^"]+" srcset="[^"]+ 480w, [^"]+ 960w" sizes="[^"]+" width="960" height="400" alt="Лейка у грядки" fetchpriority="high"><figcaption>Земля сухая<\/figcaption><\/figure>\n<figure><img [^>]*alt="Та же грядка" loading="lazy" decoding="async"><\/figure>\n<\/div>/);
  assert.deepEqual(p.images, ['images/road.jpg']);
  assert.deepEqual(p.media.map((m) => m.width), [480, 960], 'the block image is in the page media (published variants)');
});

test('image field, single: the figure carries data-field; the caption is text, never markup', async () => {
  const p = await site(':::photo\n\n![Грядка](images/road.jpg "<b>не</b> HTML **и не** Markdown")\n\nПодпись.\n\n:::');
  assert.deepEqual(errors(p), []);
  assert.match(p.body, /<figure data-field="picture"><img [^>]*alt="Грядка" fetchpriority="high"><figcaption>&#x3C;b>не&#x3C;\/b> HTML \*\*и не\*\* Markdown<\/figcaption><\/figure>/);
});

test('image field errors and warnings, positioned and attributed to the block field', async () => {
  const missing = await site(':::photo\n\n![Нет файла](images/missing.png)\n\n:::');
  assert.deepEqual(errors(missing), ['CONTENT_IMAGE_NOT_FOUND']);
  const d = missing.diagnostics.find((x) => x.code === 'CONTENT_IMAGE_NOT_FOUND');
  assert.deepEqual([d.line, d.component, d.field], [12, 'photo', 'picture'], 'the line of the image');
  assert.equal(missing.body, null);
  const noAlt = await site(':::photo\n\n![](images/road.jpg)\n\n:::');
  assert.deepEqual(errors(noAlt), []);
  assert.deepEqual(warnings(noAlt), ['CONTENT_IMAGE_ALT_MISSING']);
  assert.match(noAlt.body, /alt=""/);
  const mixed = await site(':::photo\n\nТекст и ![картинка](images/road.jpg) в одном абзаце.\n\n:::');
  assert.deepEqual(errors(mixed), ['BLOCKS_CONTENT_UNEXPECTED'], 'an image inside text is not an image field');
});

const SIGN = '<img src="[^"]+" srcset="[^"]+" sizes="[^"]+" width="960" height="400"';

test('images inside field text: caption, list item, answer, answer quote and quote render as body images', async () => {
  const p = await site([
    ':::card',
    'Лейка ![sign:2.1](images/road.jpg) — главная в саду.',
    '* Пункт ![sign:2.2](images/road.jpg)',
    [
      '- [x] Да ![sign:2.1](images/road.jpg) {#a1}',
      '  > Лейка ![sign:2.3](images/road.jpg) даёт воду.',
      '- [ ] ![sign:2.4](images/road.jpg) {#a2}',
    ].join('\n'),
    '> Пояснение ![sign:2.5](images/road.jpg).',
    ':::',
  ].join('\n\n'));
  assert.deepEqual(errors(p), []);
  const has = (html) => assert.match(p.body, new RegExp(html));
  has(`<p data-field="caption">Лейка ${SIGN} alt="sign:2.1" fetchpriority="high"> — главная в саду.</p>`);
  has(`<li data-item>Пункт ${SIGN} alt="sign:2.2" loading="lazy" decoding="async"></li>`);
  const why = `<blockquote data-field="why">\n<p>Лейка ${SIGN} alt="sign:2.3"[^>]*> даёт воду.</p>`;
  has(`<li data-item data-option-id="a1" data-correct="true">Да ${SIGN} alt="sign:2.1"[^>]*>${why}`);
  has(`<li data-item data-option-id="a2" data-correct="false">${SIGN} alt="sign:2.4"[^>]*></li>`);
  has(`<blockquote data-field="explanation">\n<p>Пояснение ${SIGN} alt="sign:2.5"[^>]*>.</p>`);
  assert.doesNotMatch(p.body, /slot/, 'the internal marker never reaches the HTML');
  assert.deepEqual(p.images, ['images/road.jpg']);
  assert.deepEqual(p.media.map((m) => m.width), [480, 960], 'the inline images are in the page media');
});

test('images inside field text: checks name the field; a heading field and a lone image stay errors', async () => {
  const missing = await site(':::card\n\nТекст ![нет](images/missing.png).\n\n:::');
  assert.deepEqual(errors(missing), ['CONTENT_IMAGE_NOT_FOUND']);
  const d = missing.diagnostics.find((x) => x.code === 'CONTENT_IMAGE_NOT_FOUND');
  assert.deepEqual([d.line, d.component, d.field], [12, 'card', 'caption']);
  const noAlt = await site(':::card\n\nТекст ![](images/road.jpg).\n\n:::');
  assert.deepEqual([errors(noAlt), warnings(noAlt)], [[], ['CONTENT_IMAGE_ALT_MISSING']]);
  const heading = await site(':::card\n\n### Лейка ![sign:2.1](images/road.jpg)\n\n:::');
  const headingErrors = heading.diagnostics.filter((x) => x.severity === 'error').map((x) => [x.code, x.field]);
  assert.deepEqual(headingErrors, [['BLOCKS_INLINE_UNSUPPORTED', 'title']]);
  // A paragraph that is one image is an image field's token; `card` has none.
  assert.deepEqual(errors(await site(':::card\n\n![sign:2.1](images/road.jpg)\n\n:::')), ['BLOCKS_CONTENT_UNEXPECTED']);
});

test('heading anchors on blocks-v2 pages: id from {#id}, suffix removed, also on heading fields in blocks', async () => {
  const p = await site('## Зелёный и **жёлтый** {#T1-cycle}\n\nТекст.\n\n:::note\n\n### Если лист жёлтый {#note-yellow}\n\nАккуратно.\n\n:::');
  assert.deepEqual(errors(p), []);
  assert.match(p.body, /<h2 id="T1-cycle">Зелёный и <strong>жёлтый<\/strong><\/h2>/);
  assert.match(p.body, /<h3 id="note-yellow" data-field="title">Если лист жёлтый<\/h3>/);
});

test('heading anchors: escaped and code suffixes stay text; invalid, duplicate and empty are errors', async () => {
  const escaped = await site('## Буквально \\{#not-an-id}\n\n## С кодом `{#code}`');
  assert.deepEqual(errors(escaped), []);
  assert.match(escaped.body, /<h2>Буквально {#not-an-id}<\/h2>/);
  assert.match(escaped.body, /<h2>С кодом <code>{#code}<\/code><\/h2>/);
  assert.deepEqual(errors(await site('## Плохой {#1bad}')), ['CONTENT_HEADING_ID_INVALID']);
  assert.deepEqual(errors(await site(`## Длинный {#a${'b'.repeat(64)}}`)), ['CONTENT_HEADING_ID_INVALID']);
  assert.deepEqual(errors(await site('## Один {#same}\n\n## Два {#same}')), ['CONTENT_HEADING_ID_DUPLICATE']);
  assert.deepEqual(errors(await site('## {#only-id}')), ['CONTENT_HEADING_EMPTY']);
});

test('heading anchors are recognised in the source only: decoded, escaped, glued and closed forms stay text', async () => {
  for (const [markdown, html] of [
    ['## Сущность &#123;#id}', '<h2>Сущность {#id}</h2>'],
    ['## Экранированный {\\#id}', '<h2>Экранированный {#id}</h2>'],
    ['## **Склеено**{#id}', '<h2><strong>Склеено</strong>{#id}</h2>'],
    ['## **Внутри {#id}**', '<h2><strong>Внутри {#id}</strong></h2>'],
  ]) {
    const p = await site(markdown);
    assert.deepEqual(errors(p), [], markdown);
    assert.ok(p.body.includes(html), `${markdown}\n${p.body}`);
  }
  const tabbed = await site('## Табуляция\t{#tab-id}  ');
  assert.match(tabbed.body, /<h2 id="tab-id">Табуляция<\/h2>/);
  const closed = await site('## С закрывающими {#closed} ##');
  assert.match(closed.body, /<h2 id="closed">С закрывающими<\/h2>/);
  const setext = await site('Подчёркнутый {#setext}\n---------------------');
  assert.match(setext.body, /<h2 id="setext">Подчёркнутый<\/h2>/);
});

test('an unrendered (unselected) blocks-v2 page still lists the image of its block field', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-block-fields-'));
  try {
    await mkdir(path.join(dir, 'content', 'images'), { recursive: true });
    await copyFile(ROAD, path.join(dir, 'content', 'images', 'road.jpg'));
    await writeFile(path.join(dir, 'content', 'p.md'), '---\nid: p\npath: /p\ntitle: P\nlang: ru\nauthoring: blocks-v2\n---\n# P\n\n:::photo\n\n![Грядка](images/road.jpg)\n\n:::\n');
    const built = await buildSite({ cwd: dir, siteBlocks: { pack: parsePack(JSON.stringify(PACK)).pack }, renderPages: () => false });
    assert.equal(built.pages[0].body, null);
    assert.deepEqual(built.pages[0].images, ['images/road.jpg']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pages that are not blocks-v2 keep {#…} as text (existing pages unchanged)', async () => {
  const plain = await site('## Заголовок {#keep}', { authoring: null });
  assert.deepEqual(errors(plain), []);
  assert.match(plain.body, /<h2>Заголовок {#keep}<\/h2>/);
});

/** One definition parsed alone: its block, or its problems. */
function parsedBlock(definition) {
  const { pack, issues } = parsePack(JSON.stringify({ schema: 'foliwake-blocks/1', blocks: { answer: definition } }));
  return { block: pack?.blocks.get('answer'), issues };
}

const ANSWER = {
  details: 'title',
  fields: [
    { name: 'title', type: 'heading', level: 3 },
    { name: 'text', type: 'text', max: null },
  ],
};

test('`details` makes a block a native <details> whose first field is the summary', async () => {
  const { block } = parsedBlock(ANSWER);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-block-details-'));
  try {
    await mkdir(path.join(dir, 'content'), { recursive: true });
    const text = ':::answer\n\n### Show the *answer* {#answer}\n\nMore light.\n\nLess depth.\n\n:::';
    const front = '---\nid: p\npath: /p\ntitle: P\nauthoring: blocks-v3\n---\n# P\n\n';
    await writeFile(path.join(dir, 'content', 'p.md'), `${front}${text}\n`);
    const pack = { digest: '', blocks: new Map([['answer', block]]) };
    const [page] = (await buildSite({ cwd: dir, siteBlocks: { pack } })).pages;
    assert.deepEqual(errors(page), []);
    const html = [
      '<div data-component="answer" class="answer">',
      '<details>',
      '<summary><h3 id="answer" data-field="title">Show the <em>answer</em></h3></summary>',
      '<div data-field="text">',
      '<p>More light.</p>',
      '<p>Less depth.</p>',
      '</div>',
      '</details>',
      '</div>',
    ].join('\n');
    assert.ok(page.body.includes(html), page.body);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('`details` is in the signature only when it is set', () => {
  const { details, ...without } = ANSWER;
  const signature = '5d7909940acf5961061e4f4facb05542a29b41471cf857c42fe8a558c8d62ffb';
  assert.equal(parsedBlock(without).block.signature, signature, 'as it was before the key existed');
  assert.notEqual(parsedBlock(ANSWER).block.signature, signature);
  assert.equal(Object.hasOwn(parsedBlock(without).block, 'details'), false);
});

test('`details` names the first field, a heading that occurs exactly once; anything else is refused', () => {
  const [title, text] = ANSWER.fields;
  for (const definition of [
    { details: 'text', fields: [title, text] },
    { details: 'missing', fields: [title, text] },
    { details: true, fields: [title, text] },
    { details: '', fields: [title, text] },
    { details: null, fields: [title, text] },
    { details: 'text', fields: [text, title] },
    { details: 'title', fields: [text, title] },
    { details: 'title', fields: [{ ...title, min: 0 }, text] },
    { details: 'title', fields: [{ ...title, max: 2 }, text] },
    { details: 'title', fields: [{ ...title, max: null }, text] },
  ]) {
    const { block, issues } = parsedBlock(definition);
    assert.equal(block, undefined, JSON.stringify(definition));
    assert.deepEqual(
      issues.map(({ code, pointer }) => [code, pointer]),
      [['BLOCKS_PACK_INVALID', '/blocks/answer/details']],
    );
  }
});
