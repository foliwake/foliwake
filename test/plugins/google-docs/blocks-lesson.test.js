// Google Docs lessons → blocks-v3 Markdown (`@foliwake/google-docs/blocks`): a document written by the
// block-table convention compiles to exactly the HTML of the Markdown lesson it was made from (an invented
// gardening lesson of the structure of two real ones, with the lessons site's block definitions), and every malformed table
// is an error of its row. The three things that pass unescaped are pinned here: `{#id}`, `[x]`/`[ ]`, backticks.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { buildSite } from '../../../dist/content/index.js';
import { parsePack } from '../../../dist/content/pack.js';
import { sourceBlocksOf } from '../../../dist/sources/source-blocks.js';
import { convertDocument } from '../../../plugins/google-docs/dist/blocks/convert-document.js';
import { DocBuilder, bulletParagraph, paragraph, run } from '../google-drive-markdown/docs-helpers.js';
import { fixtureText, here } from './helpers.js';
import { lessonDoc, lessonImages, mediaName } from './lesson-doc.js';

const { pack } = parsePack(fixtureText('lesson-blocks.json'));
const BLOCKS = sourceBlocksOf(pack);
const temp = [];
after(async () => Promise.all(temp.map((dir) => rm(dir, { recursive: true, force: true }))));

/** Converts a built document (no images unless given). */
function convert(doc, { names = new Map(), blocks = BLOCKS, authoringDefault = 'blocks-v3' } = {}) {
  return convertDocument({ documentId: 'doc1', tabId: 't.0', tab: doc.tabs[0].documentTab, images: names, blocks, fallbackTitle: 'ru', authoringDefault });
}

/** The page body the engine compiles from `markdown` at lesson/ru.md, with `files` beside it (relative path → bytes). */
async function compiled(markdown, files) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-docs-lesson-'));
  temp.push(dir);
  for (const [relative, bytes] of files) {
    await mkdir(path.dirname(path.join(dir, relative)), { recursive: true });
    await writeFile(path.join(dir, relative), bytes);
  }
  await mkdir(path.join(dir, 'lesson'), { recursive: true });
  await writeFile(path.join(dir, 'lesson', 'ru.md'), markdown.replace(/^---\n/, '---\nid: lesson-ru\npath: /lessons/tools/ru\n'));
  const built = await buildSite({ cwd: dir, contentRoot: dir, siteBlocks: { pack }, authoringDefault: 'blocks-v3' });
  const errors = built.diagnostics.filter((d) => d.severity === 'error');
  assert.deepEqual(errors.map((d) => `${d.code}: ${d.message}`), []);
  return byContent(built.pages[0].body, files);
}

/**
 * The body with each local image URL named by its bytes: a local build names images by path, a published page by
 * content (`media/<sha-256>`), so equal bytes are an equal page whatever the source folder calls them.
 */
function byContent(body, files) {
  let out = body;
  for (const [relative, bytes] of files) {
    const digest = createHash('sha256').update(bytes).digest('hex');
    out = out.split(`/media/${relative}?`).join(`/media/sha256-${digest}?`);
  }
  return out;
}

/** One block table: the first row and the rows. */
const blockDoc = (opener, rows) => {
  const doc = new DocBuilder().title('Урок');
  doc.heading(2, 'Слайд {#s1}');
  doc.table([['block', opener], ...rows]);
  return doc.json();
};

describe('google-docs blocks: a lesson document compiles like its Markdown', () => {
  test('garden_tools + plant_watering: the same HTML (slides, scenes, questions, pairs, notes, images, code)', async () => {
    assert.ok(pack, 'the fixture pack is valid');
    const images = await lessonImages();
    const { doc, names } = lessonDoc(images);
    const converted = convert(doc, { names });
    assert.deepEqual(converted.errors.map((e) => e.message), []);
    const source = await readFile(path.join(here, 'fixtures', 'lesson.source.md'), 'utf8');
    const fromMarkdown = await compiled(source, [...images].map(([name, bytes]) => [`images/${name}`, bytes]));
    const fromDoc = await compiled(converted.markdown, [...images.values()].map((bytes) => [`lesson/${mediaName(bytes)}`, bytes]));
    assert.equal(fromDoc, fromMarkdown);
    assert.match(converted.markdown, /^---\ntitle: "Садовые инструменты"\ndescription: "Как выбрать/);
    assert.match(converted.markdown, /\n:::question directions\n\n## Вы сажаете/, 'rows are written in the order of the definition');
    assert.ok(converted.ranges.length > 10);
  });

  test('a site without blocks-v3 as its default: the page names the dialect', () => {
    const converted = convert(blockDoc('takeaway', [['Текст', 'Вывод.']]), { authoringDefault: null });
    assert.match(converted.markdown, /\nauthoring: blocks-v3\n/);
  });
});

describe('google-docs blocks: what passes unescaped, and nothing else', () => {
  test('{#id}, [x] / [ ] and backticks pass; Markdown, HTML and block markers typed by an author are text', () => {
    const answers = [bulletParagraph(['[x] Да **точно** {#yes}']), bulletParagraph(['[ ] <script>alert(1)</script> {#no}'])];
    const doc = blockDoc('question', [
      ['Вопрос', ':::takeaway'],
      ['Условие', [paragraph(['Код ', run('a*b `c`', { mono: true }), ' и [ссылка](http://x)'])]],
      ['Варианты ответа', answers],
      ['Почему так', '# не заголовок'],
    ]);
    const { markdown, errors } = convert(doc);
    assert.deepEqual(errors, []);
    assert.match(markdown, /\n- \[x\] Да \\\*\\\*точно\\\*\\\* \{#yes\}\n/);
    assert.match(markdown, /\n- \[ \] \\<script\\>alert\\\(1\\\)\\<\\\/script\\> \{#no\}\n/);
    assert.match(markdown, /\n## \\:\\:\\:takeaway\n/);
    assert.match(markdown, /Код `` a\*b `c` `` и \\\[ссылка\\\]\\\(http\\:\\\/\\\/x\\\)/);
    assert.match(markdown, /\n> \\# не заголовок\n/);
  });

  test('a field with format: code is one code span', () => {
    const { markdown, errors } = convert(blockDoc('dsl', [['Строка схемы', 'env=city;me=car:south']]));
    assert.deepEqual(errors, []);
    assert.match(markdown, /\n:::dsl\n\n`env=city;me=car:south`\n\n:::\n/);
  });
});

test('the two-column block table names a variant by its label too; an argument stays one word', () => {
  const answers = [bulletParagraph(['[x] Нижняя {#lower}']), bulletParagraph(['[ ] Левая верхняя {#left}'])];
  const lamps = blockDoc('question лампы теплицы', [['Варианты ответа', answers]]);
  const { markdown, errors } = convert(lamps);
  assert.deepEqual(errors.map((e) => e.message), []);
  assert.match(markdown, /\n:::question lamps\n/);
  const scene = convert(blockDoc('scene garden tools/T1-up', [['Подписи', 'a']]));
  assert.match(scene.errors[0].message, /is not an argument of block "scene": an argument is one word/);
});

describe('google-docs blocks: a malformed table is an error of its row', () => {
  const cases = [
    ['an unknown label', blockDoc('takeaway', [['Цитата', 'x']]), /"Цитата" is not a field of block "takeaway"/],
    ['a field given twice', blockDoc('takeaway', [['Текст', 'a'], ['text', 'b']]), /given twice/],
    ['a value without a label', blockDoc('takeaway', [['', 'a']]), /no field label/],
    ['an answer without a mark', blockDoc('question', [['Варианты ответа', [bulletParagraph(['Да {#a1}']), bulletParagraph(['[x] Нет {#a2}'])]]]), /Answer 1 does not start with \[x\]/],
    ['an unknown block', blockDoc('quiz', [['Текст', 'a']]), /no block "quiz"/],
    ['a wrong variant', blockDoc('question several', [['Варианты ответа', [bulletParagraph(['[x] a'])]]]), /"several" is not a variant/],
    [
      "a word that is no variant's label",
      blockDoc('question лампы', [['Варианты ответа', [bulletParagraph(['[x] a'])]]]),
      /"лампы" is not a variant/,
    ],
    ['a section table with more in its first row', (() => { const d = new DocBuilder().title('Урок'); d.table([['section', 'x'], ['style', 'x']]); return d.json(); })(), /first row of a section table is "section" alone/],
    ['three columns', (() => { const d = new DocBuilder().title('Урок'); d.table([['block', 'takeaway', 'x'], ['Текст', 'a', 'b']]); return d.json(); })(), /exactly two unmerged cells/],
    ['an explanation outside choices', blockDoc('question', [['Варианты ответа', [bulletParagraph(['Почему'], 1), bulletParagraph(['[x] a'])]]]), /no answer explanation is allowed/],
  ];
  for (const [name, doc, message] of cases) {
    test(name, () => {
      const { errors } = convert(doc);
      assert.ok(errors.some((e) => message.test(e.message)), JSON.stringify(errors.map((e) => e.message)));
      const located = errors.find((e) => message.test(e.message));
      assert.equal(located.origin.kind, 'element');
      assert.match(located.origin.element, /table|body/);
    });
  }

  test('a block table on a site that gives no block definitions', () => {
    const { errors } = convert(blockDoc('takeaway', [['Текст', 'a']]), { blocks: null });
    assert.match(errors[0].message, /gives no block definitions/);
  });

  test('a slide heading without an ID gets the slug of its text; two titles are an error', () => {
    const doc = new DocBuilder().title('Урок').title('Ещё');
    doc.heading(2, 'Без ID');
    const { markdown, errors } = convert(doc.json());
    assert.match(markdown, /\n## Без ID \{#bez-id\}\n/);
    assert.ok(!errors.some((e) => /no ID/.test(e.message)));
    assert.ok(errors.some((e) => /needs exactly one/.test(e.message)));
  });

  test('an ordinary table is a GFM table, its cells escaped', () => {
    const doc = new DocBuilder().title('Учебник');
    doc.table([['Приём', 'Суть'], ['Полив', 'лейка | шланг']]);
    const { markdown, errors } = convert(doc.json());
    assert.deepEqual(errors, []);
    assert.match(markdown, /\n\| Приём \| Суть \|\n\| --- \| --- \|\n\| Полив \| лейка \\\| шланг \|\n/);
  });
});
