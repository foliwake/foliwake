// Google Docs lessons, the block form (the light form of the first pilot): a caption row
// `<block> (<word>)`, merged field rows (label line, then the value; a heading line is the heading field), answer
// rows `ID | text | ☑ / ☐`. Docs may answer a merged row as one cell or as a spanning cell plus the cells it covers,
// and a borderless table carries no border keys at all; both read the same. The older two-column
// `block | name word` table is still read (blocks-lesson.test.js).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parsePack } from '../../../dist/content/pack.js';
import { sourceBlocksOf } from '../../../dist/sources/source-blocks.js';
import { convertDocument } from '../../../plugins/google-docs/dist/blocks/convert-document.js';
import { DocBuilder, bulletParagraph, paragraph, run } from '../google-drive-markdown/docs-helpers.js';
import { fixtureText } from './helpers.js';

const { pack } = parsePack(fixtureText('lesson-blocks.json'));
const BLOCKS = sourceBlocksOf(pack);

const convert = (doc, blocks = BLOCKS) =>
  convertDocument({ documentId: 'doc1', tabId: 't.0', tab: doc.tabs[0].documentTab, images: new Map(), blocks, fallbackTitle: 'ru', authoringDefault: 'blocks-v3' });

/** A small grey run, as `drive to-docs` writes captions, labels and IDs. */
const quiet = (text) => {
  const element = run(text);
  element.textRun.textStyle.fontSize = { magnitude: 8, unit: 'PT' };
  element.textRun.textStyle.foregroundColor = { color: { rgbColor: { red: 0.46, green: 0.5, blue: 0.56 } } };
  return element;
};

const merged = (...paragraphs) => ({ merged: paragraphs.map((p) => (typeof p === 'string' ? paragraph([p]) : p)) });
const label = (text) => paragraph([quiet(text)]);
const heading = (text) => paragraph([text], 'HEADING_3');
const answer = (id, text, mark) => [[paragraph(id === '' ? [] : [quiet(id)])], text, mark];

/**
 * A slide with one block form. `rows`: merged(...) rows and three-cell answer rows. `shape`: how Docs answers a
 * merged row — `api`: a cell with columnSpan 3, then the two cells it covers; `one`: a single cell.
 */
function formDoc(rows, shape = 'api') {
  const doc = new DocBuilder().title('Урок');
  doc.heading(2, ['Слайд', quiet(' {#s1}')]);
  const cells = rows.map((row) => ('merged' in row ? (shape === 'api' ? [row.merged, [], []] : [row.merged]) : row));
  doc.table(cells);
  const table = doc.content[doc.content.length - 1].table;
  table.columns = 3;
  for (const [r, row] of rows.entries()) if ('merged' in row) table.tableRows[r].tableCells[0].tableCellStyle = { columnSpan: 3 };
  return doc.json();
}

const directions = [
  merged(paragraph([quiet('Вопрос (directions)')])),
  merged(heading('Куда можно?')),
  merged(label('Варианты ответа')),
  answer('left', 'Налево', '☐'),
  answer('straight', [paragraph([run('Прямо', { bold: true })])], '☑'),
  merged(label('Почему так'), 'Можно прямо.'),
];

describe('google-docs blocks: the block form', () => {
  for (const shape of ['api', 'one']) {
    test(`a question: caption, heading line, answer rows, explanation (${shape === 'api' ? 'spanning cell + covered cells' : 'single merged cells'})`, () => {
      const { markdown, errors } = convert(formDoc(directions, shape));
      assert.deepEqual(errors.map((e) => e.message), []);
      assert.match(markdown, /\n## Слайд \{#s1\}\n/);
      const block = ':::question directions\n\n## Куда можно\\?\n\n- [ ] Налево {#left}\n- [x] **Прямо** {#straight}\n\n> Можно прямо\\.\n\n:::';
      assert.ok(markdown.includes(`\n${block}\n`), markdown);
    });
  }

  test('marks [x] / [ ] and ✓, an ID typed as {#id}, an answer without one gets its place (a2), its explanation under it', () => {
    const rows = [
      merged('question'),
      merged(label('Вопрос:'), 'Можно?'),
      merged(label('options')),
      answer('{#a1}', [paragraph(['Да']), paragraph(['Потому что можно.'])], '[x]'),
      answer('', 'Нет', '[ ]'),
    ];
    const { markdown, errors } = convert(formDoc(rows));
    assert.deepEqual(errors.map((e) => e.message), []);
    assert.match(markdown, /\n## Можно\\\?\n\n- \[x\] Да \{#a1\}\n {2}> Потому что можно\\\.\n- \[ \] Нет \{#a2\}\n/);
  });

  test('the caption: the name or an English label, a word after a middle dot, an argument in parentheses', () => {
    const scene = convert(formDoc([merged('Сцена (garden-tools/P1-flank)'), merged(label('Подписи'), 'Лейка опущена')]));
    assert.deepEqual(scene.errors, []);
    assert.match(scene.markdown, /\n:::scene garden-tools\/P1-flank\n\nЛейка опущена\n\n:::\n/);
    const takeaway = convert(formDoc([merged('TAKEAWAY'), merged(label('Text'), 'Вывод.')]));
    assert.deepEqual(takeaway.errors, []);
    assert.match(takeaway.markdown, /\n:::takeaway\n\nВывод\\\.\n\n:::\n/);
    const dot = convert(formDoc([merged('Заметка · takeaway'), merged(label('Текст'), 'Важно.')]));
    assert.deepEqual(dot.errors, []);
    assert.match(dot.markdown, /\n:::note takeaway\n/);
  });

  test('the caption names a variant by its label in any language, case and spacing ignored', () => {
    const lampRows = (caption) => [merged(caption), merged(heading('Какие лампы?')), merged(label('Варианты ответа'))];
    const captions = [
      'Вопрос (лампы теплицы)',
      'вопрос ·  Greenhouse  Lamps',
      'Вопрос (LAMPS)',
    ];
    for (const caption of captions) {
      const rows = [...lampRows(caption), answer('a1', 'Нижняя', '☑'), answer('', 'Нет', '☐')];
      const { markdown, errors } = convert(formDoc(rows));
      assert.deepEqual(errors.map((e) => e.message), [], caption);
      assert.match(markdown, /\n:::question lamps\n/, caption);
    }
  });

  test('a block label that holds ` · ` or parentheses still splits off its variant, by name or label', () => {
    const twin = structuredClone(BLOCKS);
    const note = twin.find((b) => b.name === 'note');
    note.labels = { en: 'Note (teacher)', ru: 'Учитель · Заметка' };
    note.variantLabels = { takeaway: { en: 'key points' } };
    const captions = [
      'Note (teacher) (takeaway)',
      'Учитель · Заметка · takeaway',
      'Note (teacher) (key points)',
      'Учитель · Заметка · Key  Points',
    ];
    for (const caption of captions) {
      const { markdown, errors } = convert(formDoc([merged(caption), merged(label('Текст'), 'a')]), twin);
      assert.deepEqual(errors, [], caption);
      assert.match(markdown, /\n:::note takeaway\n/, caption);
    }
  });

  test('an argument of several words is an error, not a block the engine cannot read', () => {
    const scene = convert(formDoc([merged('Сцена (garden tools/T1-up)'), merged(label('Подписи'), 'a')]));
    assert.match(scene.errors[0].message, /"garden tools\/T1-up" is not an argument of block "scene"/);
  });

  test('a label two variants share is an error that names them; an unknown variant lists names and labels', () => {
    const twin = structuredClone(BLOCKS);
    const question = twin.find((b) => b.name === 'question');
    question.variantLabels = { ...question.variantLabels, multiple: { ru: 'о направлениях' } };
    const shared = convert(formDoc([merged('Вопрос (О направлениях)'), merged(heading('Куда?'))]), twin);
    const several = '"О направлениях" is the label of several variants of block "question" (multiple, directions)';
    assert.equal(shared.errors[0].message, `${several}.`);
    const unknown = convert(formDoc([merged('Вопрос (лампы)'), merged(heading('Какие?'))]));
    const { message } = unknown.errors[0];
    assert.match(message, /its variants: multiple \(несколько ответов \/ several answers\), directions/);
    assert.match(message, /lamps \(лампы теплицы \/ greenhouse lamps\)/);
  });

  test('blocks from an engine without variant labels: the variant by its name only', () => {
    const older = BLOCKS.map(({ variantLabels, ...block }) => block);
    const caption = (word) => formDoc([merged(`Вопрос (${word})`), merged(heading('Какие?'))]);
    assert.deepEqual(convert(caption('lamps'), older).errors, []);
    const byLabel = convert(caption('лампы теплицы'), older);
    assert.match(byLabel.errors[0].message, /not a variant of block "question" \(its variants: multiple, directions/);
  });

  test('list and image values sit under their label in the same cell', () => {
    const goals = convert(formDoc([merged('Цели урока'), merged(label('Цели'), bulletParagraph(['Посмотреть']), bulletParagraph(['Ответить']))]));
    assert.deepEqual(goals.errors, []);
    assert.match(goals.markdown, /\n:::goals\n\n- Посмотреть\n- Ответить\n\n:::\n/);
  });

  const cases = [
    ['an unknown block', [merged('Викторина (x)'), merged(label('Текст'), 'a')], /names no block of the site/],
    ['a wrong variant', [merged('Вопрос (several)'), merged(heading('Можно?'))], /"several" is not a variant/],
    ['an unknown label', [merged('Главное'), merged(label('Цитата'), 'x')], /"Цитата" is not a field of block "takeaway"/],
    ['a heading line in a block without a heading field', [merged('Главное'), merged(heading('Заголовок'))], /no heading field/],
    ['an answer row without an answers label', [merged('Вопрос'), merged(heading('Можно?')), answer('a1', 'Да', '☑')], /two cells/],
    ['a mark that is not ☑ / ☐', [merged('Вопрос'), merged(heading('Можно?')), merged(label('Варианты ответа')), answer('a1', 'Да', 'да')], /mark of answer 1/],
    ['a bad ID', [merged('Вопрос'), merged(heading('Можно?')), merged(label('Варианты ответа')), answer('1 a', 'Да', '☑')], /is not an ID/],
  ];
  for (const [name, rows, message] of cases) {
    test(`an error of its row: ${name}`, () => {
      const { errors } = convert(formDoc(rows));
      const found = errors.find((e) => message.test(e.message));
      assert.ok(found, JSON.stringify(errors.map((e) => e.message)));
      assert.match(found.origin.element, /table row \d+/);
    });
  }

  test('a label two blocks share: write the name', () => {
    const twin = structuredClone(BLOCKS);
    twin.find((b) => b.name === 'note').labels = { ru: 'Главное' };
    const { errors } = convert(formDoc([merged('Главное'), merged(label('Текст'), 'a')]), twin);
    assert.match(errors[0].message, /names more than one block/);
  });

  test('a one-column table stays an ordinary table', () => {
    const doc = new DocBuilder().title('Урок');
    doc.table([['Важно'], ['Смотрите на руки.']]);
    const { markdown, errors } = convert(doc.json());
    assert.deepEqual(errors, []);
    assert.match(markdown, /\n\| Важно \|\n\| --- \|\n\| Смотрите на руки\\\. \|\n/);
  });
});
