// Block fields spec, the two engine changes (vault: "спецификация: поля блоков", 2026-11-07).
// E1: a per-field `label`, kept out of the definition's signature.
// E2: the `choices` key `itemQuote`, a block quote under an answer.
import '../isolate-ledger.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSite } from '../../dist/content/index.js';
import { ambiguityWitness, parsePack } from '../../dist/content/pack.js';
import { renderBody } from '../../dist/content/render.js';
import { buildCodeRelease } from '../../dist/publish/code.js';

const ROAD = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/content/f08/content/images/road.jpg');
const SCHEMA = 'foliwake-blocks/1';

function parseBlocks(blocks) {
  return parsePack(JSON.stringify({ schema: SCHEMA, blocks }));
}

function parseOne(definition) {
  return parseBlocks({ probe: definition });
}

function signatureOf(definition) {
  const { pack, issues } = parseOne(definition);
  assert.deepEqual(issues, []);
  return pack.blocks.get('probe').signature;
}

function withFieldLabels(definition) {
  const labelled = structuredClone(definition);
  for (const field of labelled.fields) field.label = { ru: `Поле ${field.name}`, en: `Field ${field.name}` };
  return labelled;
}

async function renderPage(body, { blocks, authoring = 'blocks-v2', htmlContract } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-block-fields-spec-'));
  try {
    await mkdir(path.join(dir, 'content', 'images'), { recursive: true });
    await copyFile(ROAD, path.join(dir, 'content', 'images', 'road.jpg'));
    const front = `---\nid: p\npath: /p\ntitle: P\nlang: ru\nauthoring: ${authoring}\n---\n`;
    await writeFile(path.join(dir, 'content', 'p.md'), `${front}# P\n\n${body}\n`);
    const { pack, issues } = parseBlocks(blocks);
    assert.deepEqual(issues, []);
    const options = htmlContract === undefined ? {} : { htmlContract };
    const built = await buildSite({ cwd: dir, siteBlocks: { pack }, ...options });
    return built.pages[0];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function errorsOf(page) {
  return page.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
}

function errorCodes(page) {
  return errorsOf(page).map((diagnostic) => diagnostic.code);
}

// ---- the definitions of the site repo (gadget-lessons-site 34de664), as written ----

const SITE_DEFINITIONS = {
  'casualty-fix': {
    label: { ru: 'Задание на рисунке', en: 'Task on a figure' },
    argument: { name: 'figure', pattern: '^[a-z0-9_-]+/[a-z0-9_-]+$' },
    fields: [
      { name: 'prompt', type: 'heading', level: 2 },
      { name: 'setup', type: 'text', min: 0, max: null },
      { name: 'question1', type: 'heading', level: 3 },
      { name: 'answers1', type: 'choices', ids: 'required' },
      { name: 'explanation1', type: 'quote', min: 0 },
      { name: 'question2', type: 'heading', level: 3 },
      { name: 'answers2', type: 'choices', ids: 'required' },
      { name: 'explanation2', type: 'quote', min: 0 },
      { name: 'rule', type: 'text', min: 0 },
    ],
  },
  comparison: {
    label: { ru: 'Сравнение', en: 'Comparison' },
    fields: [{ name: 'title', type: 'heading', level: 3, min: 0 }, { name: 'text', type: 'text', min: 1, max: null }],
  },
  goals: {
    label: { ru: 'Цели урока', en: 'Lesson goals' },
    fields: [{ name: 'items', type: 'list', minItems: 1, maxItems: 8 }],
  },
  note: {
    label: { ru: 'Заметка', en: 'Note' },
    fields: [{ name: 'title', type: 'heading', level: 3, min: 0 }, { name: 'text', type: 'text', min: 1, max: null }],
  },
  question: {
    label: { ru: 'Вопрос', en: 'Question' },
    variants: {
      '': { ru: 'один ответ', en: 'one answer' },
      multiple: { ru: 'несколько ответов', en: 'several answers' },
      directions: { ru: 'о направлениях', en: 'about directions' },
    },
    fields: [
      { name: 'prompt', type: 'heading', level: 2, min: 0 },
      { name: 'setup', type: 'text', min: 0, max: null },
      { name: 'options', type: 'choices', ids: 'required', minItems: 2, correct: { '': 'exactly-one', multiple: 'at-least-one', directions: 'at-least-one' } },
      { name: 'explanation', type: 'quote' },
    ],
  },
  scene: {
    label: { ru: 'Сцена', en: 'Scene' },
    argument: { name: 'preset', pattern: '^[a-z0-9_-]+/[A-Za-z0-9_-]+$' },
    fields: [
      { name: 'title', type: 'heading', level: 3, min: 0 },
      { name: 'captions', type: 'text', min: 0, max: null },
      { name: 'pictures', type: 'image', min: 0, max: null },
    ],
  },
  takeaway: {
    label: { ru: 'Главное', en: 'Takeaway' },
    fields: [{ name: 'text', type: 'text', min: 1, max: null }],
  },
};

// Printed by the engine at 6b871d9, before these changes: pages record these in their entries.
const SITE_SIGNATURES = {
  'casualty-fix': 'c183f0086901884ba1b02bcbc124cea5256fd1e1f9e1aabff61ed4218fdbe316',
  comparison: '7b966f121ca58c16cb8d6ff0c30f970986a45691562fd5adf8ffc7b0b649b4d9',
  goals: '1e8a58166eb3395d071dbf7906973209c90a63308075153fad802f258df11d2d',
  note: '81a3d984cc8f26684a8f9aae768a4c8840a15c95185a9ad90e6fbfa16c590605',
  question: '5fbabdf2c03dfb2a039862221244f07dab341cf1082cded8a981f07a1ab7a1fe',
  scene: 'c9e107f89706aa29d8caedeb93f18331a6bc6dbd69c10f8467063df47bde92a5',
  takeaway: 'a8a5286249e08ba1a9a9edbdb3a637dbaa577b6c2df469647731ea69df21593b',
};

// A page that uses every existing block of the site.
const SITE_PAGE = [
  ':::goals\n\n- Первая\n- Вторая\n\n:::',
  ':::note\n\n### Заголовок\n\nТекст.\n\n:::',
  ':::takeaway\n\nГлавное.\n\n:::',
  ':::comparison\n\nТекст.\n\n:::',
  ':::scene a/b\n\n### Сцена\n\nПодпись.\n\n![Грядка](images/road.jpg)\n\n:::',
  ':::question\n\n## Вопрос?\n\nУсловие.\n\n- [ ] Нет {#a1}\n- [x] Да {#a2}\n\n> Потому что.\n\n:::',
  ':::casualty-fix a/b\n\n## Задание\n\n### Первый\n\n- [ ] Нет {#a1}\n- [x] Да {#a2}\n\n### Второй\n\n- [x] Да {#b1}\n- [ ] Нет {#b2}\n\n:::',
].join('\n\n');

// ---- the proposed definitions of the spec, as written there ----

const SPEC_QUESTION = {
  label: { ru: 'Вопрос', en: 'Question' },
  variants: { '': { ru: 'один ответ' }, multiple: { ru: 'несколько ответов' }, directions: { ru: 'о направлениях' } },
  fields: [
    { name: 'prompt', type: 'heading', level: 2, min: 0, label: { ru: 'Вопрос' } },
    { name: 'setup', type: 'text', min: 0, max: null, label: { ru: 'Условие' } },
    { name: 'pictures', type: 'image', min: 0, max: null, label: { ru: 'Картинки вариантов, по порядку' } },
    {
      name: 'options',
      type: 'choices',
      ids: 'required',
      minItems: 2,
      itemQuote: 'why',
      label: { ru: 'Варианты ответа' },
      correct: { '': 'exactly-one', multiple: 'at-least-one', directions: 'at-least-one' },
    },
    { name: 'explanation', type: 'quote', label: { ru: 'Почему так' } },
    { name: 'after', type: 'image', min: 0, max: null, label: { ru: 'Картинка после ответа' } },
  ],
};

const SPEC_TAP = {
  label: { ru: 'Задание на схеме', en: 'Task on a scene' },
  argument: { name: 'scene', label: { ru: 'Сцена' }, pattern: '^[a-z0-9_-]+/[A-Za-z0-9_-]+$' },
  fields: [
    { name: 'prompt', type: 'heading', level: 2, min: 0, label: { ru: 'Вопрос' } },
    { name: 'setup', type: 'text', min: 0, max: null, label: { ru: 'Условие' } },
    { name: 'picture', type: 'image', min: 1, max: 1, label: { ru: 'Снимок схемы' } },
    { name: 'instruction', type: 'text', min: 0, label: { ru: 'Что сделать' } },
    { name: 'targets', type: 'choices', ids: 'required', minItems: 1, itemQuote: 'why', label: { ru: 'Цели на схеме' } },
    { name: 'explanation', type: 'quote', label: { ru: 'Почему так' } },
    { name: 'waves', type: 'list', min: 0, label: { ru: 'Очерёдность: ID целей' } },
    { name: 'after', type: 'image', min: 0, max: null, label: { ru: 'Картинка после ответа' } },
  ],
};

// The real step of the spec, with the local test image: garden_scenes › gs-bed.
const SPEC_QUESTION_STEP = [
  ':::question',
  'Другая грядка. Обе борозды ведут в одну сторону.',
  '![Одна борозда](images/road.jpg)',
  '![Две борозды](images/road.jpg)',
  '![Ограда](images/road.jpg)',
  '- [ ] Дальше только сухая земля {#a1}\n  > Влага здесь будет.\n- [x] Влага с обеих сторон {#a2}\n- [ ] Грядка полностью засохла {#a3}\n  > Эта метка не сообщает, что грядка засохла.',
  '> Метка предупреждает о начале двустороннего полива.',
  '![Тот же участок полит](images/road.jpg)',
  ':::',
].join('\n\n');

const WITH_QUOTE = {
  fields: [
    { name: 'options', type: 'choices', ids: 'required', itemQuote: 'why', correct: { '': 'exactly-one' } },
    { name: 'explanation', type: 'quote' },
  ],
};
const WITHOUT_QUOTE = {
  fields: [
    { name: 'options', type: 'choices', ids: 'required', correct: { '': 'exactly-one' } },
    { name: 'explanation', type: 'quote' },
  ],
};

function quoteBlock(answers) {
  return `:::q\n\n${answers}\n\n> Общее объяснение.\n\n:::`;
}

const ONE_QUOTE = quoteBlock('- [ ] Нет {#a1}\n  > Потому что **нельзя**.\n- [x] Да {#a2}');
const NO_QUOTES = quoteBlock('- [ ] Нет {#a1}\n- [x] Да {#a2}');

const ONE_QUOTE_HTML = [
  '<ul data-field="options" data-select="single">',
  '<li data-item data-option-id="a1" data-correct="false">Нет<blockquote data-field="why">',
  '<p>Потому что <strong>нельзя</strong>.</p>',
  '</blockquote></li>',
  '<li data-item data-option-id="a2" data-correct="true">Да</li>',
  '</ul>',
  '<blockquote data-field="explanation">',
  '<p>Общее объяснение.</p>',
  '</blockquote>',
].join('\n');

// ---- E1: per-field label ----

const ONE_FIELD_OF_EACH_TYPE = [
  { name: 'f', type: 'text' },
  { name: 'f', type: 'heading', level: 3 },
  { name: 'f', type: 'list' },
  { name: 'f', type: 'choices' },
  { name: 'f', type: 'quote' },
  { name: 'f', type: 'image' },
];

test('E1: a label is allowed on every field type and does not change the signature', () => {
  for (const field of ONE_FIELD_OF_EACH_TYPE) {
    const plain = signatureOf({ fields: [field] });
    const labelled = signatureOf({ fields: [{ ...field, label: { ru: 'Поле', en: 'Field' } }] });
    assert.equal(labelled, plain, field.type);
  }
});

test('E1: a label is allowed on the argument and does not change the signature', () => {
  const plain = { argument: { name: 'scene', pattern: '^[a-z]+$' }, fields: [{ name: 'f', type: 'text' }] };
  const labelled = { argument: { name: 'scene', label: { ru: 'Сцена' }, pattern: '^[a-z]+$' }, fields: [{ name: 'f', type: 'text' }] };
  assert.equal(signatureOf(labelled), signatureOf(plain));
});

test('E1: the signatures of the existing site definitions stay as printed before the change, with and without labels', () => {
  const plain = parseBlocks(SITE_DEFINITIONS);
  assert.deepEqual(plain.issues, []);
  const labelledDefinitions = Object.fromEntries(Object.entries(SITE_DEFINITIONS).map(([name, definition]) => [name, withFieldLabels(definition)]));
  const labelled = parseBlocks(labelledDefinitions);
  assert.deepEqual(labelled.issues, []);
  for (const [name, signature] of Object.entries(SITE_SIGNATURES)) {
    assert.equal(plain.pack.blocks.get(name).signature, signature, `${name}, without labels`);
    assert.equal(labelled.pack.blocks.get(name).signature, signature, `${name}, with labels`);
  }
});

test('E1: existing pages render the same bytes and record the same signatures with labelled definitions', async () => {
  const labelledDefinitions = Object.fromEntries(Object.entries(SITE_DEFINITIONS).map(([name, definition]) => [name, withFieldLabels(definition)]));
  for (const authoring of ['blocks-v2', 'blocks-v3']) {
    const plain = await renderPage(SITE_PAGE, { blocks: SITE_DEFINITIONS, authoring });
    const labelled = await renderPage(SITE_PAGE, { blocks: labelledDefinitions, authoring });
    assert.deepEqual(errorCodes(plain), [], authoring);
    assert.equal(labelled.body, plain.body, authoring);
    assert.deepEqual(labelled.siteBlocks, plain.siteBlocks, authoring);
    for (const [name, signature] of Object.entries(plain.siteBlocks)) assert.equal(signature, SITE_SIGNATURES[name], `${authoring} ${name}`);
  }
});

test('E1: a label stays in the definitions an editor reads, and does not enter the parsed field', async () => {
  const definition = { label: { ru: 'Заметка' }, fields: [{ name: 'text', type: 'text', max: null, label: { ru: 'Текст', en: 'Text' } }] };
  const inputs = new Map([
    ['scripts/components.js', Buffer.from('')],
    ['styles/styles.css', Buffer.from('')],
    ['components/note/note.json', Buffer.from(JSON.stringify(definition))],
  ]);
  const build = await buildCodeRelease({ inputs, htmlContract: 2 });
  assert.equal(build.problems, undefined, JSON.stringify(build.problems));
  const output = JSON.parse(build.files.get('blocks.json').toString('utf8'));
  assert.deepEqual(output.blocks.note.fields[0].label, { ru: 'Текст', en: 'Text' });
  const reread = parsePack(build.files.get('blocks.json').toString('utf8'));
  assert.deepEqual(reread.issues, [], 'a stored release reads back');
  assert.equal(Object.hasOwn(reread.pack.blocks.get('note').fields[0], 'label'), false);
});

test('E1: a bad label is refused, on a field and on the argument, naming where', () => {
  const badLabels = ['Вопрос', 7, null, ['ru'], { ru: '' }, { ru: 7 }];
  for (const label of badLabels) {
    for (const field of ONE_FIELD_OF_EACH_TYPE) {
      const { pack, issues } = parseOne({ fields: [{ ...field, label }] });
      assert.equal(pack, null, `${field.type} ${JSON.stringify(label)}`);
      assert.deepEqual(issues.map((issue) => [issue.code, issue.pointer]), [['BLOCKS_PACK_INVALID', '/blocks/probe/fields/0/label']]);
    }
    const argument = { name: 'scene', pattern: '^[a-z]+$', label };
    const { pack, issues } = parseOne({ argument, fields: [{ name: 'f', type: 'text' }] });
    assert.equal(pack, null, `argument ${JSON.stringify(label)}`);
    assert.deepEqual(issues.map((issue) => issue.pointer), ['/blocks/probe/argument/label']);
  }
});

// ---- E2: itemQuote, the definition ----

test('E2: the key is read on choices and enters the signature only when set', () => {
  const { pack } = parseOne(WITH_QUOTE);
  assert.equal(pack.blocks.get('probe').fields[0].itemQuote, 'why');
  const without = parseOne(WITHOUT_QUOTE).pack.blocks.get('probe');
  assert.equal(Object.hasOwn(without.fields[0], 'itemQuote'), false);
  assert.notEqual(signatureOf(WITH_QUOTE), signatureOf(WITHOUT_QUOTE));
});

test('E2: a bad itemQuote is refused: grammar, other field types, a name another field has', () => {
  for (const itemQuote of ['Why', '1why', '', 'w_y', 7, null, 'a'.repeat(33)]) {
    const { pack, issues } = parseOne({ fields: [{ name: 'options', type: 'choices', itemQuote }] });
    assert.equal(pack, null, JSON.stringify(itemQuote));
    assert.deepEqual(issues.map((issue) => issue.pointer), ['/blocks/probe/fields/0/itemQuote']);
  }
  for (const field of ONE_FIELD_OF_EACH_TYPE.filter((candidate) => candidate.type !== 'choices')) {
    const { pack, issues } = parseOne({ fields: [{ ...field, itemQuote: 'why' }] });
    assert.equal(pack, null, field.type);
    assert.match(issues[0].message, /Unknown key "itemQuote"/);
  }
  for (const name of ['options', 'explanation']) {
    const { pack, issues } = parseOne({ fields: [{ name: 'options', type: 'choices', itemQuote: name }, { name: 'explanation', type: 'quote' }] });
    assert.equal(pack, null, name);
    assert.deepEqual(issues.map((issue) => issue.pointer), ['/blocks/probe/fields/0/itemQuote']);
  }
});

test('E2: the proposed definitions of the spec pass parsePack with both keys, and bind in one way', () => {
  const { pack, issues } = parseBlocks({ question: SPEC_QUESTION, tap: SPEC_TAP });
  assert.deepEqual(issues, []);
  assert.equal(ambiguityWitness(pack.blocks.get('question').fields), null);
  assert.equal(ambiguityWitness(pack.blocks.get('tap').fields), null);
});

test('E2: the spec\'s real step binds each picture, quote and answer to its own field', async () => {
  const page = await renderPage(SPEC_QUESTION_STEP, { blocks: { question: SPEC_QUESTION } });
  assert.deepEqual(errorCodes(page), []);
  assert.match(page.body, /<div data-field="setup">\n<p>Другая грядка/);
  assert.match(page.body, /<div data-field="pictures">\n<figure>.*alt="Одна борозда".*<\/figure>\n<figure>.*alt="Две борозды".*<\/figure>\n<figure>.*alt="Ограда".*<\/figure>\n<\/div>/);
  assert.match(page.body, /data-option-id="a1" data-correct="false">Дальше только сухая земля<blockquote data-field="why">\n<p>Влага здесь будет\.<\/p>\n<\/blockquote><\/li>/);
  assert.match(page.body, /data-option-id="a2" data-correct="true">Влага с обеих сторон<\/li>/);
  assert.match(page.body, /<blockquote data-field="explanation">\n<p>Метка предупреждает/);
  assert.match(page.body, /<div data-field="after">\n<figure>.*alt="Тот же участок полит".*<\/figure>\n<\/div>/);
});

// ---- E2: itemQuote, the HTML ----

test('E2: a quote under an answer renders inside its <li>', async () => {
  const page = await renderPage(ONE_QUOTE, { blocks: { q: WITH_QUOTE } });
  assert.deepEqual(errorCodes(page), []);
  assert.equal(page.htmlContract, 2);
  assert.equal(page.body, `<h1>P</h1>\n<div data-component="q" class="q">\n${ONE_QUOTE_HTML}\n</div>`);
});

test('E2: a blocks-v3 page renders the same block inside its section', async () => {
  const page = await renderPage(ONE_QUOTE, { blocks: { q: WITH_QUOTE }, authoring: 'blocks-v3' });
  assert.deepEqual(errorCodes(page), []);
  assert.ok(page.body.includes(ONE_QUOTE_HTML), page.body);
});

test('E2: the key alone changes no HTML: answers without a quote are the same bytes', async () => {
  const withKey = await renderPage(NO_QUOTES, { blocks: { q: WITH_QUOTE } });
  const withoutKey = await renderPage(NO_QUOTES, { blocks: { q: WITHOUT_QUOTE } });
  assert.deepEqual(errorCodes(withKey), []);
  assert.equal(withKey.body, withoutKey.body);
});

test('E2: removing the quote element leaves exactly the HTML of the same answers without quotes', async () => {
  const quoted = await renderPage(ONE_QUOTE, { blocks: { q: WITH_QUOTE } });
  const plain = await renderPage(NO_QUOTES, { blocks: { q: WITH_QUOTE } });
  assert.equal(quoted.body.replace(/<blockquote data-field="why">.*?<\/blockquote>/s, ''), plain.body);
});

test('E2: a quote of several paragraphs, on every answer, with the answer ID before it', async () => {
  const body = quoteBlock('- [ ] Нет {#a1}\n  > Первый абзац.\n  >\n  > Второй абзац.\n- [x] Да {#a2}\n  > Верно.');
  const page = await renderPage(body, { blocks: { q: WITH_QUOTE } });
  assert.deepEqual(errorCodes(page), []);
  assert.ok(page.body.includes('Нет<blockquote data-field="why">\n<p>Первый абзац.</p>\n<p>Второй абзац.</p>\n</blockquote></li>'), page.body);
  assert.ok(page.body.includes('data-correct="true">Да<blockquote data-field="why">\n<p>Верно.</p>\n</blockquote></li>'), page.body);
});

test('E2: the quote field takes the name the definition gives', async () => {
  const definition = { fields: [{ name: 'targets', type: 'choices', itemQuote: 'feedback' }] };
  const page = await renderPage(':::q\n\n- [ ] А\n  > Текст.\n- [x] Б\n\n:::', { blocks: { q: definition } });
  assert.deepEqual(errorCodes(page), []);
  assert.ok(page.body.includes('А<blockquote data-field="feedback">'), page.body);
});

// ---- E2: itemQuote, the refusals ----

test('E2: without the key, a quote under an answer fails as today, with today\'s message', async () => {
  const page = await renderPage(ONE_QUOTE, { blocks: { q: WITHOUT_QUOTE } });
  const [error, ...rest] = errorsOf(page);
  assert.deepEqual(rest, []);
  assert.equal(error.code, 'BLOCKS_CONTENT_UNEXPECTED');
  assert.equal(error.field, 'options[0]');
  assert.equal(error.message, 'Each item must be one line of text (no nested lists or extra paragraphs).');
  assert.equal(page.body, null);
});

test('E2: the same quote stays refused on an ordinary list, whatever the block\'s choices declare', async () => {
  const definition = { fields: [{ name: 'items', type: 'list' }, { name: 'options', type: 'choices', itemQuote: 'why' }] };
  const page = await renderPage(':::q\n\n- Пункт\n  > Цитата.\n\n- [ ] А\n- [x] Б\n\n:::', { blocks: { q: definition } });
  assert.deepEqual(errorCodes(page), ['BLOCKS_CONTENT_UNEXPECTED']);
});

test('E2: with the key, anything but one paragraph and one quote of paragraphs is refused', async () => {
  const cases = [
    ['a list inside the quote', '- [ ] А {#a1}\n  > Раз.\n  >\n  > - пункт\n- [x] Б {#a2}'],
    ['two quotes', '- [ ] А {#a1}\n  > Раз.\n\n  > Два.\n- [x] Б {#a2}'],
    ['a paragraph after the quote', '- [ ] А {#a1}\n  > Раз.\n\n  Ещё.\n- [x] Б {#a2}'],
    ['a blank line before the quote', '- [ ] А {#a1}\n\n  > Раз.\n- [x] Б {#a2}'],
    ['a nested list instead of a quote', '- [ ] А {#a1}\n  - пункт\n- [x] Б {#a2}'],
    ['a quote before any text', '- > Раз.\n- [x] Б {#a2}'],
  ];
  for (const [label, answers] of cases) {
    const page = await renderPage(quoteBlock(answers), { blocks: { q: WITH_QUOTE } });
    assert.deepEqual(errorCodes(page), ['BLOCKS_CONTENT_UNEXPECTED'], label);
    assert.equal(page.body, null, label);
  }
});

test('E2: the quote has the inline rules of a field, attributed to its answer', async () => {
  const link = await renderPage(quoteBlock('- [ ] А {#a1}\n  > [Ссылка](/x).\n- [x] Б {#a2}'), { blocks: { q: WITH_QUOTE } });
  assert.deepEqual(errorsOf(link).map((error) => [error.code, error.field]), [['BLOCKS_INLINE_UNSUPPORTED', 'options[0].why']]);
  // An image inside the quote's text is allowed (site-block-fields.test.js); its checks name the answer's quote.
  const missing = quoteBlock('- [ ] А {#a1}\n- [x] Б {#a2}\n  > Текст ![x](images/none.jpg) текст.');
  const image = await renderPage(missing, { blocks: { q: WITH_QUOTE } });
  const found = errorsOf(image).map((error) => [error.code, error.field]);
  assert.deepEqual(found, [['CONTENT_IMAGE_NOT_FOUND', 'options[1].why']]);
  const empty = await renderPage(quoteBlock('- [ ] А {#a1}\n  >\n- [x] Б {#a2}'), { blocks: { q: WITH_QUOTE } });
  assert.deepEqual(errorsOf(empty).map((error) => [error.code, error.field]), [['BLOCKS_FIELD_EMPTY', 'options[0].why']]);
});

test('E2: the other checks of answers still run on an answer with a quote', async () => {
  const noId = await renderPage(quoteBlock('- [ ] А\n  > Раз.\n- [x] Б {#a2}'), { blocks: { q: WITH_QUOTE } });
  assert.deepEqual(errorCodes(noId), ['BLOCKS_OPTION_ID_MISSING']);
  const noCorrect = await renderPage(quoteBlock('- [ ] А {#a1}\n  > Раз.\n- [ ] Б {#a2}'), { blocks: { q: WITH_QUOTE } });
  assert.deepEqual(errorCodes(noCorrect), ['BLOCKS_CORRECT_COUNT']);
});

test('E2: a quote at the start of a line after the answers is the block\'s own field, not an answer\'s', async () => {
  const page = await renderPage(':::q\n\n- [ ] Нет {#a1}\n- [x] Да {#a2}\n> Общее объяснение.\n\n:::', { blocks: { q: WITH_QUOTE } });
  assert.deepEqual(errorCodes(page), []);
  assert.ok(page.body.includes('Да</li>\n</ul>\n<blockquote data-field="explanation">'), page.body);
});

// ---- E2: the sanitizer, on both paths ----

function fence(hast) {
  return { type: 'root', children: [{ type: 'componentFence', data: { hast } }] };
}

function hastElement(tagName, properties, children) {
  return { type: 'element', tagName, properties, children };
}

function answerWithQuote(answerProperties, quoteProperties) {
  const paragraph = hastElement('p', {}, [{ type: 'text', value: 'Текст' }]);
  const quote = hastElement('blockquote', quoteProperties, [paragraph]);
  const answer = hastElement('li', answerProperties, [{ type: 'text', value: 'Ответ' }, quote]);
  return hastElement('ul', {}, [answer]);
}

const CONTRACTS = [1, 2];

test('E2: the quote passes the site path unchanged, on both contracts', () => {
  const site = { dataItem: true, dataOptionId: 'a1', dataCorrect: 'false' };
  const html = '<ul><li data-item data-option-id="a1" data-correct="false">Ответ<blockquote data-field="why"><p>Текст</p></blockquote></li></ul>';
  for (const htmlContract of CONTRACTS) {
    const tree = fence(answerWithQuote(site, { dataField: 'why' }));
    assert.equal(renderBody(tree, ['q'], true, { htmlContract }), html, `contract ${htmlContract}`);
    assert.equal(renderBody(tree, [], true, { htmlContract, dialect: 'blocks-v3' }), html, `contract ${htmlContract}, no names`);
  }
});

test('E2: the quote passes the project path unchanged, on both contracts', () => {
  const html = '<ul><li data-item>Ответ<blockquote data-field="why"><p>Текст</p></blockquote></li></ul>';
  for (const htmlContract of CONTRACTS) {
    const tree = fence(answerWithQuote({ dataItem: true }, { dataField: 'why' }));
    assert.equal(renderBody(tree, [], false, { htmlContract }), html, `contract ${htmlContract}`);
  }
});

test('E2: the equality check still catches anything else on the quote, on both paths', () => {
  const hostile = [{ dataField: 'why', id: 'x' }, { dataField: 'why', onClick: 'alert(1)' }, { dataField: 'why', dataCorrect: 'true' }];
  for (const htmlContract of CONTRACTS) {
    for (const quoteProperties of hostile) {
      const tree = fence(answerWithQuote({ dataItem: true }, quoteProperties));
      assert.throws(() => renderBody(structuredClone(tree), ['q'], true, { htmlContract }), /sanitizer changed/);
      assert.throws(() => renderBody(structuredClone(tree), [], false, { htmlContract }), /sanitizer changed/);
    }
  }
});

test('E2: the answer attributes stay allowed only on the site path', () => {
  const tree = fence(answerWithQuote({ dataItem: true, dataOptionId: 'a1', dataCorrect: 'false' }, { dataField: 'why' }));
  assert.throws(() => renderBody(structuredClone(tree), [], false, { htmlContract: 2 }), /sanitizer changed/);
});
