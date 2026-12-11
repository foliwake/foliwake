// Sidekick's edit link in a block's caption (edit-link.js): the Sidekick extension links the whole caption and ends
// it with «✎» (before 27 November 2026: the «✎» alone); the caption is read as its text, the link ignored, without
// the trailing «✎». Any other link in a caption is read as before.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parsePack } from '../../../dist/content/pack.js';
import { sourceBlocksOf } from '../../../dist/sources/source-blocks.js';
import { convertDocument } from '../../../plugins/google-docs/dist/blocks/convert-document.js';
import { captionText, isEditLink } from '../../../plugins/google-docs/dist/blocks/edit-link.js';
import { DocBuilder, paragraph, run } from '../google-drive-markdown/docs-helpers.js';
import { fixtureText } from './helpers.js';

const { pack } = parsePack(fixtureText('lesson-blocks.json'));
const BLOCKS = sourceBlocksOf(pack);
const EDIT_URL = 'https://sidekick.foliwake.org/edit?doc=doc1&block=0a1b2c3d';

const convert = (doc) =>
  convertDocument({
    documentId: 'doc1',
    tabId: 't.0',
    tab: doc.tabs[0].documentTab,
    images: new Map(),
    blocks: BLOCKS,
    fallbackTitle: 'ru',
    authoringDefault: 'blocks-v3',
  });

/** A run linked to `url`. */
const linked = (text, url) => run(text, { link: url });

/** A slide with one block form whose caption paragraph is made of `captionRuns`: a takeaway with one text. */
function formDoc(captionRuns) {
  const doc = new DocBuilder().title('Урок');
  doc.heading(2, 'Слайд {#s1}');
  const caption = [[paragraph(captionRuns)], []];
  const text = [[paragraph(['Текст']), paragraph(['Смотрите на руки.'])], []];
  doc.table([caption, text]);
  const table = doc.content[doc.content.length - 1].table;
  for (const row of table.tableRows) row.tableCells[0].tableCellStyle = { columnSpan: 2 };
  return doc.json();
}

/** A slide with one older two-column block table whose name cell is made of `openerRuns`. */
function blockTableDoc(openerRuns) {
  const doc = new DocBuilder().title('Урок');
  doc.heading(2, 'Слайд {#s1}');
  doc.table([
    ['block', [paragraph(openerRuns)]],
    ['Текст', 'Смотрите на руки.'],
  ]);
  return doc.json();
}

const TAKEAWAY = ':::takeaway\n\nСмотрите на руки\\.\n\n:::';

describe('google-docs blocks: Sidekick edit link in the caption', () => {
  test('the edit address: https, the Sidekick host and /edit only', () => {
    assert.equal(isEditLink(EDIT_URL), true);
    assert.equal(isEditLink('https://SIDEKICK.foliwake.org/edit'), true);
    assert.equal(isEditLink('https://sidekick.foliwake.org:443/edit?doc=d'), true);
    assert.equal(isEditLink('https://sidekick.foliwake.org:8443/edit?doc=d'), false);
    assert.equal(isEditLink('http://sidekick.foliwake.org/edit?doc=d&block=b'), false);
    assert.equal(isEditLink('https://sidekick.foliwake.org/other?doc=d'), false);
    assert.equal(isEditLink('https://sidekick.foliwake.org/edit/x'), false);
    assert.equal(isEditLink('https://foliwake.org/edit?doc=d'), false);
    assert.equal(isEditLink('https://sidekick.foliwake.org.example.com/edit'), false);
    assert.equal(isEditLink('not a url'), false);
    assert.equal(isEditLink(undefined), false);
  });

  test('captionText ignores the link and drops a trailing ✎ with the whitespace before it', () => {
    const whole = paragraph([linked('Вопрос (directions) ✎', EDIT_URL), ' ']);
    assert.equal(captionText(whole.paragraph), 'Вопрос (directions)');
    const older = paragraph(['Вопрос (directions) ', linked('✎', EDIT_URL), ' ']);
    assert.equal(captionText(older.paragraph), 'Вопрос (directions)');
    const unlinked = paragraph(['Вопрос ✎']);
    assert.equal(captionText(unlinked.paragraph), 'Вопрос ✎');
  });

  const forms = [
    ['over the whole caption and its ✎', [linked('Главное ✎', EDIT_URL)]],
    ['over the caption in pieces', [linked('Главное', EDIT_URL), ' ', linked('✎', EDIT_URL)]],
    ['on the ✎ alone (documents linked before)', ['Главное ', linked('✎', EDIT_URL)]],
    ['with no space before the ✎', ['Главное', linked('✎', EDIT_URL)]],
  ];
  for (const [name, runs] of forms) {
    test(`a block form reads the same with the edit link ${name}`, () => {
      const { markdown, errors } = convert(formDoc(runs));
      assert.deepEqual(
        errors.map((e) => e.message),
        [],
      );
      assert.ok(markdown.includes(`\n${TAKEAWAY}\n`), markdown);
    });
  }

  test('a variant after the name stays read with the link after it', () => {
    const doc = formDoc([linked('Вопрос (directions) ✎', EDIT_URL)]);
    const { errors } = convert(doc);
    assert.ok(!errors.some((e) => /names no block|not a variant/.test(e.message)), JSON.stringify(errors));
  });

  test('the older block table reads the same with the edit link next to the name', () => {
    const { markdown, errors } = convert(blockTableDoc([linked('takeaway ✎', EDIT_URL)]));
    assert.deepEqual(
      errors.map((e) => e.message),
      [],
    );
    assert.ok(markdown.includes(`\n${TAKEAWAY}\n`), markdown);
  });

  test('a caption cell whose first line is the link alone is read from its next line', () => {
    const doc = formDoc([linked('✎', EDIT_URL)]);
    const caption = doc.tabs[0].documentTab.body.content.at(-1).table.tableRows[0].tableCells[0];
    caption.content.push(paragraph(['Главное']));
    const { markdown, errors } = convert(doc);
    assert.deepEqual(
      errors.map((e) => e.message),
      [],
    );
    assert.ok(markdown.includes(`\n${TAKEAWAY}\n`), markdown);
  });

  for (const head of ['page', 'section', 'block']) {
    test(`an ordinary table headed "${head} ✎" (the link in the first cell) stays an ordinary table`, () => {
      const doc = new DocBuilder().title('Урок');
      doc.table([
        [[paragraph([`${head} `, linked('✎', EDIT_URL)])], 'B'],
        ['1', '2'],
      ]);
      const { markdown, errors } = convert(doc.json());
      assert.deepEqual(
        errors.map((e) => e.message),
        [],
      );
      assert.match(markdown, new RegExp(`\\n\\| ${head} \\[✎\\]`));
    });
  }

  test('a trailing ✎ that is another link stays caption text, beside an edit link', () => {
    const runs = [linked('Главное ', EDIT_URL), linked('✎', 'https://example.com/edit')];
    const { errors } = convert(formDoc(runs));
    assert.ok(
      errors.some((e) => /"Главное ✎" names no block/.test(e.message)),
      JSON.stringify(errors),
    );
    const table = convert(blockTableDoc(runs)).errors.map((e) => e.message);
    assert.ok(
      table.some((message) => /"Главное ✎"/.test(message)),
      JSON.stringify(table),
    );
  });

  test('link text of the edit link is caption text: only a trailing ✎ goes', () => {
    const { errors } = convert(formDoc(['Главное ', linked('изменить', EDIT_URL)]));
    assert.ok(
      errors.some((e) => /"Главное изменить" names no block/.test(e.message)),
      JSON.stringify(errors),
    );
  });

  const others = [
    ['another host', 'https://example.com/edit?doc=doc1'],
    ['another path of the Sidekick host', 'https://sidekick.foliwake.org/view?doc=doc1'],
    ['http instead of https', 'http://sidekick.foliwake.org/edit?doc=doc1'],
    ['another port of the Sidekick host', 'https://sidekick.foliwake.org:8443/edit?doc=doc1'],
  ];
  for (const [name, url] of others) {
    test(`any other link stays in the caption, an error as before: ${name}`, () => {
      const { errors } = convert(formDoc(['Главное ', linked('✎', url)]));
      assert.ok(
        errors.some((e) => /"Главное ✎" names no block/.test(e.message)),
        JSON.stringify(errors),
      );
    });
  }
});
