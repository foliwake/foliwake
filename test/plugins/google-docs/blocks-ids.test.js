// Invisible IDs of Google Docs lessons (authors must not see or type {#…}): named
// ranges `fw1:slide:<id>` / `fw1:opt:<id>` on the line end of a slide heading or an answer, as documents.get
// answers them (DocumentTab.namedRanges, or the legacy Document.namedRanges). Order: a typed {#id} > the named
// range > a slug of the heading text (slides, slug.js) / the block's vocabulary, then `a<n>` (answers of an `ids: required`
// field). Problems with ranges are warnings (the author cannot see them).
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parsePack } from '../../../dist/content/pack.js';
import { sourceBlocksOf } from '../../../dist/sources/source-blocks.js';
import { convertDocument } from '../../../plugins/google-docs/dist/blocks/convert-document.js';
import { SLUG_MAX, slugOf, uniqueSlug } from '../../../plugins/google-docs/dist/blocks/slug.js';
import { DocBuilder, paragraph, run } from '../google-drive-markdown/docs-helpers.js';
import { fixtureText } from './helpers.js';

const BLOCKS = sourceBlocksOf(parsePack(fixtureText('lesson-blocks.json')).pack);

/** The fixture's blocks with answer labels for `question` options (`directions`: left … none). */
function vocabularyBlocks() {
  const raw = JSON.parse(fixtureText('lesson-blocks.json'));
  const options = raw.blocks.question.fields.find((f) => f.name === 'options');
  options.idValues = {
    left: { label: { ru: 'Налево', en: 'Left' } },
    straight: { label: { ru: 'Прямо', en: 'Straight' } },
    none: { label: { ru: 'Движение запрещено' }, exclusive: true, alias: { 'directions-one': 'stop' } },
  };
  const { pack, issues } = parsePack(JSON.stringify(raw));
  assert.deepEqual(issues, []);
  return sourceBlocksOf(pack);
}

/** The fixture's blocks with the lamps of `lamps` as its variant IDs (`variantIds`), so known only there. */
function lampBlocks() {
  const raw = JSON.parse(fixtureText('lesson-blocks.json'));
  const options = raw.blocks.question.fields.find((f) => f.name === 'options');
  options.idValues = {
    left: { label: { ru: 'Левая верхняя' } },
    lower: { label: { ru: 'Нижняя' } },
    straight: { label: { ru: 'Прямо' } },
  };
  options.variantIds = { lamps: ['left', 'lower'] };
  const { pack, issues } = parsePack(JSON.stringify(raw));
  assert.deepEqual(issues, []);
  return sourceBlocksOf(pack);
}

/** Start and end indexes as Docs gives them: a paragraph is its UTF-16 length; a table, row and cell one index each. */
function indexed(content, start = 1) {
  let at = start;
  for (const element of content) {
    element.startIndex = at;
    if (element.paragraph)
      at += element.paragraph.elements.reduce((n, e) => n + (e.textRun ? e.textRun.content.length : 1), 0);
    else if (element.table) {
      at += 1;
      for (const row of element.table.tableRows) {
        row.startIndex = at;
        at += 1;
        for (const cell of row.tableCells) {
          cell.startIndex = at;
          at = indexed(cell.content, at + 1);
          cell.endIndex = at;
        }
        row.endIndex = at;
      }
      at += 1;
    }
    element.endIndex = at;
  }
  return at;
}

/** The tab of a built document, indexed, with named ranges on paragraphs: [name, paragraph][] (or [name, start, end]). */
function tabOf(doc, ranges = []) {
  const json = doc.json();
  const tab = json.tabs[0].documentTab;
  indexed(tab.body.content);
  tab.namedRanges = {};
  for (const [name, target, end] of ranges) {
    const range =
      typeof target === 'number'
        ? { startIndex: target, endIndex: end }
        : { startIndex: target.endIndex - 1, endIndex: target.endIndex };
    tab.namedRanges[name] ??= { name, namedRanges: [] };
    tab.namedRanges[name].namedRanges.push({
      namedRangeId: `kix.${Object.keys(tab.namedRanges).length}`,
      name,
      ranges: [{ ...range, tabId: 't.0' }],
    });
  }
  return tab;
}

const convert = (tab, blocks = BLOCKS, tabId = 't.0') =>
  convertDocument({
    documentId: 'doc1',
    tabId,
    tab,
    images: new Map(),
    blocks,
    fallbackTitle: 'ru',
    authoringDefault: 'blocks-v3',
  });

const last = (doc) => doc.content[doc.content.length - 1];
const messages = (issues) => issues.map((i) => i.message);

/** A question form (caption, heading line, label, answer rows `text | mark`); returns the answer paragraphs. */
function question(doc, word, answers) {
  const merged = (...paragraphs) => [paragraphs, [paragraph([''])]];
  const rows = [
    merged(paragraph([`Вопрос${word ? ` (${word})` : ''}`])),
    merged(paragraph(['Куда?'], 'HEADING_3')),
    merged(paragraph(['Варианты ответа'])),
  ];
  rows.push(...answers.map(([text, mark]) => [[paragraph([text])], [paragraph([mark])]]));
  doc.table(rows);
  const table = last(doc).table;
  for (const row of table.tableRows.slice(0, 3)) row.tableCells[0].tableCellStyle = { columnSpan: 2 };
  return table.tableRows.slice(3).map((row) => row.tableCells[0].content[0]);
}

describe('google-docs: invisible slide IDs', () => {
  test('a named range gives the slide its ID; without one, the slug of its text; the slots say where each came from', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Как выбрать инструмент', 'h.aaa');
    const first = last(doc);
    doc.heading(2, 'Лопата воткнута', 'h.bbb');
    const { markdown, errors, warnings, ids } = convert(tabOf(doc, [['fw1:slide:intro', first]]));
    assert.deepEqual(messages(errors), []);
    assert.deepEqual(messages(warnings), []);
    assert.match(
      markdown,
      /\n## Как выбрать инструмент \{#intro\}\n\n---\n\n## Лопата воткнута \{#lopata-votknuta\}\n/,
    );
    assert.deepEqual(
      ids.map(({ kind, id, from }) => [kind, id, from]),
      [
        ['slide', 'intro', 'range'],
        ['slide', 'lopata-votknuta', 'slug'],
      ],
    );
    assert.equal(ids[0].end, first.endIndex);
  });

  test('a typed {#id} wins over the named range, with a warning', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Как выбрать инструмент {#start}', 'h.aaa');
    const { markdown, warnings } = convert(tabOf(doc, [['fw1:slide:intro', last(doc)]]));
    assert.match(markdown, /\n## Как выбрать инструмент \{#start\}\n/);
    assert.match(messages(warnings).join('\n'), /shows the ID \{#start\}, but its stored ID is "intro"/);
  });

  test('a range split in two by edits still names its paragraph by the piece on the line end', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Как выбрать инструмент', 'h.aaa');
    const heading = last(doc);
    const tab = tabOf(doc);
    const ranges = [
      { startIndex: heading.startIndex, endIndex: heading.startIndex + 2 },
      { startIndex: heading.endIndex - 1, endIndex: heading.endIndex },
    ];
    tab.namedRanges['fw1:slide:intro'] = {
      name: 'fw1:slide:intro',
      namedRanges: [{ name: 'fw1:slide:intro', ranges }],
    };
    const { markdown, warnings } = convert(tab);
    assert.match(markdown, /\n## Как выбрать инструмент \{#intro\}\n/);
    assert.deepEqual(messages(warnings), []);
  });

  test('a range that points at no heading or answer is a warning; ranges of other tabs and footers are not read', () => {
    const doc = new DocBuilder().title('Урок');
    doc.text('Просто текст.');
    const text = last(doc);
    doc.heading(2, 'Слайд', 'h.aaa');
    const tab = tabOf(doc, [
      ['fw1:slide:gone', text],
      ['other:slide:x', last(doc)],
    ]);
    tab.namedRanges.footer = {
      name: 'fw1:slide:footer',
      namedRanges: [{ name: 'fw1:slide:footer', ranges: [{ segmentId: 'kix.f', startIndex: 0, endIndex: 1 }] }],
    };
    tab.namedRanges.tab1 = {
      name: 'fw1:slide:t1',
      namedRanges: [
        {
          name: 'fw1:slide:t1',
          ranges: [{ tabId: 't.1', startIndex: last(doc).endIndex - 1, endIndex: last(doc).endIndex }],
        },
      ],
    };
    const { markdown, errors, warnings } = convert(tab);
    assert.deepEqual(messages(errors), []);
    assert.match(markdown, /\n## Слайд \{#slayd\}\n/);
    assert.deepEqual(messages(warnings), [
      'Stored IDs that point at no slide heading or answer (deleted with their text?): fw1:slide:gone.',
    ]);
  });

  test('the same stored ID on two slides: the second gets its slug, with a warning; two IDs on one heading: the first', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Первый', 'h.aaa');
    const first = last(doc);
    doc.heading(2, 'Второй', 'h.bbb');
    const { markdown, warnings } = convert(
      tabOf(doc, [
        ['fw1:slide:intro', first],
        ['fw1:slide:intro', last(doc)],
        ['fw1:slide:zzz', first],
      ]),
    );
    assert.match(markdown, /\n## Первый \{#intro\}\n\n---\n\n## Второй \{#vtoroy\}\n/);
    const text = messages(warnings).join('\n');
    assert.match(text, /has 2 stored IDs \(intro, zzz\); "intro" is used/);
    assert.match(text, /Another slide already has the stored ID "intro"/);
  });

  test('a document read without tabs: the legacy Document.namedRanges', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Слайд', 'h.aaa');
    const tab = tabOf(doc, [['fw1:slide:intro', last(doc)]]);
    for (const named of Object.values(tab.namedRanges)) for (const r of named.namedRanges) delete r.ranges[0].tabId;
    assert.match(convert(tab, BLOCKS, null).markdown, /\n## Слайд \{#intro\}\n/);
  });
});

describe('google-docs: invisible answer IDs', () => {
  test('answer rows `text | mark` with named ranges', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Слайд {#s1}');
    const [yes, no] = question(doc, '', [
      ['Да', '☐'],
      ['Нет', '☑'],
    ]);
    const { markdown, errors, warnings, ids } = convert(
      tabOf(doc, [
        ['fw1:opt:yes', yes],
        ['fw1:opt:no', no],
      ]),
    );
    assert.deepEqual(messages(errors), []);
    assert.deepEqual(messages(warnings), []);
    assert.match(markdown, /\n- \[ \] Да \{#yes\}\n- \[x\] Нет \{#no\}\n/);
    assert.deepEqual(
      ids.map(({ kind, id, from, end }) => [kind, id, from, end]),
      [
        ['slide', 's1', 'text', ids[0].end],
        ['opt', 'yes', 'range', yes.endIndex],
        ['opt', 'no', 'range', no.endIndex],
      ],
    );
  });

  test('without ranges an answer of an `ids: required` field gets its place, a<n>, skipping IDs other answers have', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Слайд {#s1}');
    question(doc, '', [
      ['Да', '☐'],
      ['Нет {#a1}', '☑'],
      ['Может быть', '☐'],
    ]);
    const { markdown, errors, ids } = convert(tabOf(doc));
    assert.deepEqual(messages(errors), []);
    assert.match(markdown, /\n- \[ \] Да \{#a2\}\n- \[x\] Нет \{#a1\}\n- \[ \] Может быть \{#a3\}\n/);
    assert.deepEqual(
      ids.slice(1).map((s) => s.from),
      ['ordinal', 'text', 'ordinal'],
    );
  });

  test("the block's vocabulary names an answer by its text (any language, case and punctuation ignored; alias by variant)", () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Слайд {#s1}');
    question(doc, 'directions', [
      ['налево', '☐'],
      ['Прямо!', '☑'],
      ['Разворот', '☐'],
      ['Движение запрещено', '☐'],
    ]);
    question(doc, 'directions-one', [
      ['Left', '☐'],
      ['Движение запрещено.', '☑'],
    ]);
    const { markdown, errors, ids } = convert(tabOf(doc), vocabularyBlocks());
    assert.deepEqual(messages(errors), []);
    assert.match(
      markdown,
      /\n- \[ \] налево \{#left\}\n- \[x\] Прямо\\! \{#straight\}\n- \[ \] Разворот \{#a3\}\n- \[ \] Движение запрещено \{#none\}\n/,
    );
    assert.match(markdown, /\n- \[ \] Left \{#left\}\n- \[x\] Движение запрещено\\?\. \{#stop\}\n/);
    assert.deepEqual(
      ids.slice(1, 5).map((s) => s.from),
      ['vocabulary', 'vocabulary', 'ordinal', 'vocabulary'],
    );
  });

  test('an ID that variantIds lists names answers only in its variants; the other IDs in every variant', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Слайд {#s1}');
    question(doc, 'lamps', [
      ['Левая верхняя', '☑'],
      ['Нижняя', '☐'],
      ['Прямо', '☐'],
    ]);
    question(doc, 'multiple', [
      ['Левая верхняя', '☑'],
      ['Нижняя', '☐'],
      ['Прямо', '☐'],
    ]);
    const { markdown, errors } = convert(tabOf(doc), lampBlocks());
    assert.deepEqual(messages(errors), []);
    assert.match(
      markdown,
      /lamps\n\n## Куда\\\?\n\n- \[x\] Левая верхняя \{#left\}\n- \[ \] Нижняя \{#lower\}\n- \[ \] Прямо \{#straight/,
    );
    assert.match(
      markdown,
      /multiple\n\n## Куда\\\?\n\n- \[x\] Левая верхняя \{#a1\}\n- \[ \] Нижняя \{#a2\}\n- \[ \] Прямо \{#straight\}\n/,
    );
  });

  test('blocks from an engine without ID scopes (no `variants`): every ID in every variant, as before', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Слайд {#s1}');
    question(doc, 'multiple', [
      ['Нижняя', '☑'],
      ['Задняя', '☐'],
    ]);
    const older = lampBlocks();
    const options = older.find((b) => b.name === 'question').fields.find((f) => f.name === 'options');
    for (const value of Object.values(options.idValues)) delete value.variants;
    const { markdown } = convert(tabOf(doc), older);
    assert.match(markdown, /- \[x\] Нижняя \{#lower\}\n- \[ \] Задняя \{#a2\}\n/);
  });

  test('a stored ID another answer of the question already has: a warning, the answer gets its own ID', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Слайд {#s1}');
    const [yes, no] = question(doc, '', [
      ['Да', '☐'],
      ['Нет', '☑'],
    ]);
    const { markdown, warnings } = convert(
      tabOf(doc, [
        ['fw1:opt:yes', yes],
        ['fw1:opt:yes', no],
      ]),
    );
    assert.match(markdown, /\n- \[ \] Да \{#yes\}\n- \[x\] Нет \{#a2\}\n/);
    assert.match(
      messages(warnings).join('\n'),
      /Answer 2: another answer of this question already has the stored ID "yes"/,
    );
  });

  test('an answer of a field with optional IDs gets no ID from its place; a range still gives it one', () => {
    const blocks = structuredClone(BLOCKS);
    blocks.find((b) => b.name === 'question').fields.find((f) => f.name === 'options').ids = 'optional';
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Слайд {#s1}');
    const [yes] = question(doc, '', [
      ['Да', '☐'],
      ['Нет', '☑'],
    ]);
    const { markdown } = convert(tabOf(doc, [['fw1:opt:yes', yes]]), blocks);
    assert.match(markdown, /\n- \[ \] Да \{#yes\}\n- \[x\] Нет\n/);
  });
});

describe('google-docs: slide IDs from the heading text (slug.js, like EDS)', () => {
  test('slug rules: transliterated, lower case, punctuation gone, one hyphen, a letter first, at most 56', () => {
    assert.equal(slugOf('Лопата воткнута — отдыхаем'), 'lopata-votknuta-otdykhaem');
    assert.equal(slugOf('Щука, ёж и Юля: съезд!'), 'shchuka-ezh-i-yulya-sezd');
    assert.equal(slugOf('Хорошая цепь чаш'), 'khoroshaya-tsep-chash');
    assert.equal(slugOf('2.1 Сорта томатов'), 'sorta-tomatov');
    assert.equal(slugOf('Café déjà vu'), 'cafe-deja-vu');
    assert.equal(slugOf("Don't stop_here"), 'dont-stop_here');
    assert.equal(slugOf('100 км/ч'), 'kmch');
    assert.equal(slugOf('2024 🌱'), 'slide');
    assert.equal(slugOf('花園 signs'), 'signs');
    assert.equal(slugOf('ბაღის ხელსაწყოები'), 'baghis-khelsatsqoebi');
    const long = slugOf('Главная ошибка: сухая почва постоянно ≠ сухая почва иногда');
    assert.equal(long, 'glavnaya-oshibka-sukhaya-pochva-postoyanno-sukhaya');
    assert.ok(long.length <= SLUG_MAX);
    assert.equal(slugOf('x'.repeat(80)), 'x'.repeat(SLUG_MAX));
    assert.equal(uniqueSlug('a', new Set()), 'a');
    assert.equal(uniqueSlug('a', new Set(['a', 'a-2'])), 'a-3');
  });

  test('the same heading text twice: -2, -3 in document order; a slug takes no {#id} typed anywhere on the page', () => {
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, 'Пример');
    doc.heading(2, 'Пример');
    doc.heading(2, 'Другой');
    doc.heading(2, 'Пример');
    doc.heading(2, 'Свой {#drugoy}');
    doc.heading(3, 'Подзаголовок {#primer-3}');
    const { markdown, errors, warnings, ids } = convert(tabOf(doc));
    assert.deepEqual(messages(errors), []);
    assert.deepEqual(messages(warnings), []);
    assert.deepEqual(
      ids.map(({ id, from }) => [id, from]),
      [
        ['primer', 'slug'],
        ['primer-2', 'slug'],
        ['drugoy-2', 'slug'],
        ['primer-4', 'slug'],
        ['drugoy', 'text'],
      ],
    );
    assert.match(markdown, /\n## Свой \{#drugoy\}\n/);
  });

  test('the slug is of the text the reader shows: formatting, links and the {#id} itself do not count', () => {
    const link = { link: 'https://example.com' };
    const doc = new DocBuilder().title('Урок');
    doc.heading(2, [run('Сухой ', { bold: true }), run('лист', link)]);
    doc.heading(2, [run('Сухой ', { bold: true }), run('лист', link), ' {#zh}']);
    const { ids } = convert(tabOf(doc));
    assert.deepEqual(
      ids.map(({ id, from }) => [id, from]),
      [
        ['sukhoy-list', 'slug'],
        ['zh', 'text'],
      ],
    );
  });
});
