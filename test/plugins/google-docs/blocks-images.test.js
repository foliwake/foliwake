// Google Docs lessons, pictures inside the text of block fields (fields.js): a picture inserted in the text of a
// text, quote or list field, of an answer or of an answer's explanation is written as body text writes it,
// `![alt](media)`, and its media is acquired like a body image. What stays an error: a picture in a heading
// field (the block's title), in a `format: code` field (code holds text only), a text-field paragraph that is
// only a picture (it would read as an image field's picture), and the image field's own shape.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parsePack } from '../../../dist/content/pack.js';
import { sourceBlocksOf } from '../../../dist/sources/source-blocks.js';
import { convertDocument } from '../../../plugins/google-docs/dist/blocks/convert-document.js';
import { DocBuilder, bulletParagraph, paragraph } from '../google-drive-markdown/docs-helpers.js';
import { fixtureText } from './helpers.js';

const { pack } = parsePack(fixtureText('lesson-blocks.json'));
const BLOCKS = sourceBlocksOf(pack);
const SIGN = 'https://lh7-rt.googleusercontent.com/docsz/tag-2-1?key=fixture';
const MEDIA = './ru-media/tag.png';
const PICTURE = `![tag\\:2\\.1](${MEDIA})`;

/** A slide whose body `fill` writes; `sign()` is an inline picture with the alt text `tag:2.1`. */
function slideDoc(fill) {
  const doc = new DocBuilder().title('Урок');
  doc.heading(2, 'Слайд {#s1}');
  fill(doc, () => doc.image(SIGN, 'tag:2.1'));
  return doc.json();
}

/** Converts with every inline object acquired under one media name (as session.js names them). */
function convert(json, blocks = BLOCKS) {
  const tab = json.tabs[0].documentTab;
  const images = new Map(Object.keys(tab.inlineObjects).map((id) => [id, { name: MEDIA }]));
  return convertDocument({
    documentId: 'doc1',
    tabId: 't.0',
    tab,
    images,
    blocks,
    fallbackTitle: 'ru',
    authoringDefault: 'blocks-v3',
  });
}

/** A block form: merged(...) rows (one cell spanning two: the caption, a field) and answer rows of two cells. */
function form(doc, rows) {
  doc.table(rows.map((row) => ('merged' in row ? [row.merged, []] : row)));
  const table = doc.content[doc.content.length - 1].table;
  table.columns = 2;
  rows.forEach((row, r) => {
    if ('merged' in row) table.tableRows[r].tableCells[0].tableCellStyle = { columnSpan: 2 };
  });
}

/** A merged row of paragraphs (strings are plain paragraphs). */
const merged = (...paragraphs) => ({ merged: paragraphs.map((p) => (typeof p === 'string' ? paragraph([p]) : p)) });

describe('google-docs blocks: a picture inside the text of a field', () => {
  test('text, quote and list fields: the picture is written as in body text, its media acquired', () => {
    const json = slideDoc((doc, sign) => {
      doc.table([
        ['block', 'note'],
        ['Текст', [paragraph(['Ярлык ', sign(), ' — главная.'])]],
      ]);
      doc.table([
        ['block', 'goals'],
        ['Цели', [bulletParagraph(['Найти ', sign()]), bulletParagraph(['Подвязать'])]],
      ]);
      doc.table([
        ['block', 'question'],
        ['Варианты ответа', [bulletParagraph(['[x] Да {#a1}'])]],
        ['Почему так', [paragraph([sign(), ' главная.'])]],
      ]);
    });
    const { markdown, errors, imageOrigins } = convert(json);
    assert.deepEqual(errors, []);
    assert.match(markdown, new RegExp(`\n:::note\n\nЯрлык ${esc(PICTURE)} — главная\\\\\\.\n\n:::\n`));
    assert.match(markdown, new RegExp(`\n:::goals\n\n- Найти ${esc(PICTURE)}\n- Подвязать\n\n:::\n`));
    assert.match(markdown, new RegExp(`\n> ${esc(PICTURE)} главная\\\\\\.\n\n:::\n`));
    assert.deepEqual([...imageOrigins.keys()], ['kix.img1', 'kix.img2', 'kix.img3'], 'each picture is acquired');
    assert.match(imageOrigins.get('kix.img1').element, /table/, 'located in its table');
  });

  test('an answer and its explanation (block form and the older table)', () => {
    const json = slideDoc((doc, sign) => {
      form(doc, [
        merged('Вопрос'),
        merged('Варианты ответа'),
        [[paragraph(['Да ', sign()]), paragraph(['Ярлык ', sign(), ' даёт право.'])], '☑'],
        [[paragraph([sign()])], '☐'],
      ]);
      doc.table([
        ['block', 'question'],
        [
          'Варианты ответа',
          [
            bulletParagraph(['[x] Да ', sign(), ' {#a1}']),
            bulletParagraph(['Так ', sign()], 1),
            bulletParagraph(['[ ] Нет {#a2}']),
          ],
        ],
      ]);
    });
    const { markdown, errors } = convert(json);
    assert.deepEqual(errors, []);
    const formAnswers = [
      `- \\[x\\] Да ${esc(PICTURE)} \\{#a1\\}`,
      `  > Ярлык ${esc(PICTURE)} даёт право\\\\\\.`,
      `- \\[ \\] ${esc(PICTURE)} \\{#a2\\}`,
    ];
    assert.match(markdown, new RegExp(`\n${formAnswers.join('\n')}\n`));
    assert.match(
      markdown,
      new RegExp(`\n- \\[x\\] Да ${esc(PICTURE)} \\{#a1\\}\n  > Так ${esc(PICTURE)}\n- \\[ \\] Нет \\{#a2\\}\n`),
    );
  });
});

describe('google-docs blocks: where a picture inside text stays an error', () => {
  const cases = [
    [
      'a heading field (the block title)',
      (doc, sign) =>
        doc.table([
          ['block', 'note'],
          ['Заголовок', [paragraph(['Ярлык ', sign()])]],
          ['Текст', 'a'],
        ]),
      /picture stands in a heading field/,
    ],
    [
      'a heading line of a block form',
      (doc, sign) =>
        form(doc, [merged('Заметка'), merged(paragraph(['Ярлык ', sign()], 'HEADING_3')), merged('Текст', 'a')]),
      /picture stands in a heading field/,
    ],
    [
      'a format: code field',
      (doc, sign) =>
        doc.table([
          ['block', 'dsl'],
          ['Строка схемы', [paragraph(['env=city ', sign()])]],
        ]),
      /picture stands in a code field/,
    ],
    [
      'a text-field paragraph that is only a picture',
      (doc, sign) =>
        doc.table([
          ['block', 'note'],
          ['Текст', [paragraph([sign()])]],
        ]),
      /paragraph of a text field is only a picture/,
    ],
    [
      'text and a picture in an image field',
      (doc, sign) =>
        doc.table([
          ['block', 'scene a/b'],
          ['Картинки', [paragraph(['Ярлык ', sign()])]],
        ]),
      /An image field holds images, each in its own paragraph/,
    ],
  ];
  for (const [name, fill, message] of cases) {
    test(name, () => {
      const { errors } = convert(slideDoc(fill));
      assert.ok(
        errors.some((e) => message.test(e.message)),
        JSON.stringify(errors.map((e) => e.message)),
      );
    });
  }

  test('a list field with format: code', () => {
    const packText = JSON.stringify({
      schema: 'foliwake-blocks/1',
      blocks: { rig: { fields: [{ name: 'lines', type: 'list', format: 'code' }] } },
    });
    const blocks = sourceBlocksOf(parsePack(packText).pack);
    const json = slideDoc((doc, sign) =>
      doc.table([
        ['block', 'rig'],
        ['lines', [bulletParagraph(['a=1 ', sign()])]],
      ]),
    );
    const { errors } = convert(json, blocks);
    assert.ok(
      errors.some((e) => /picture stands in a code field/.test(e.message)),
      JSON.stringify(errors),
    );
  });

  // The engine's classify() trims a no-break space away, so ` ![…](…)` is the
  // image token. With an optional text field before an optional image field, the picture silently moved into the
  // image field and the caption vanished. The converter must call such a paragraph a lone picture too.
  test('a picture with only blank text around it (a no-break space, spaces) is still a lone picture', () => {
    const packText = JSON.stringify({
      schema: 'foliwake-blocks/1',
      blocks: {
        fig: {
          fields: [
            { name: 'caption', type: 'text', min: 0 },
            { name: 'picture', type: 'image', min: 0 },
          ],
        },
      },
    });
    const blocks = sourceBlocksOf(parsePack(packText).pack);
    for (const blank of [' ', '  ', '  \t']) {
      const json = slideDoc((doc, sign) =>
        doc.table([
          ['block', 'fig'],
          ['caption', [paragraph([blank, sign(), blank])]],
        ]),
      );
      const { errors } = convert(json, blocks);
      const messages = errors.map((e) => e.message);
      assert.ok(
        messages.some((m) => /paragraph of a text field is only a picture/.test(m)),
        JSON.stringify(messages),
      );
    }
  });
});

/** A string as a literal regular expression. @param {string} text */
function esc(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
