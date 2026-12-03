// The batchUpdate requests `drive strip-ids` sends, applied locally (docs-requests.ts), on a body shaped like a
// real documents.get answer: a leading section break at 0–1 without startIndex, a table, a section break in the
// middle, a table of contents. The check once crashed on the leading section break ("reading
// 'tableRows'") because every element that was not a paragraph was taken for a table.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { applyRequests, bodyStart, reindex } from '../../dist/sources/docs-migration/docs-requests.js';
import '../isolate-ledger.js';

const run = (content, startIndex) => ({
  startIndex,
  endIndex: startIndex + content.length,
  textRun: { content, textStyle: {} },
});
const para = (startIndex, ...texts) => {
  const elements = [];
  let at = startIndex;
  for (const text of texts) {
    elements.push(run(text, at));
    at += text.length;
  }
  return { startIndex, endIndex: at, paragraph: { elements, paragraphStyle: { namedStyleType: 'NORMAL_TEXT' } } };
};
const cell = (startIndex, text) => ({
  startIndex,
  endIndex: startIndex + 1 + text.length,
  content: [para(startIndex + 1, text)],
});

/** A body as documents.get gives it, every index as Google counts. */
function googleBody() {
  return [
    { endIndex: 1, sectionBreak: { sectionStyle: { sectionType: 'CONTINUOUS' } } },
    para(1, 'Урок\n'),
    para(6, 'Слайд ', '{#s1}\n'),
    {
      startIndex: 18,
      endIndex: 27,
      table: {
        rows: 1,
        columns: 2,
        tableRows: [{ startIndex: 19, endIndex: 26, tableCells: [cell(20, 'a\n'), cell(23, 'b\n')] }],
        tableStyle: { tableColumnProperties: [{ widthType: 'EVENLY_DISTRIBUTED' }, { widthType: 'FIXED_WIDTH' }] },
      },
    },
    { startIndex: 27, endIndex: 28, sectionBreak: { sectionStyle: { sectionType: 'NEXT_PAGE' } } },
    { startIndex: 28, endIndex: 36, tableOfContents: { content: [para(29, 'Слайд\n')] } },
    para(36, 'x {#s2}\n'),
  ];
}

const documentOf = (content) => ({
  revisionId: 'r1',
  tabs: [{ tabProperties: { tabId: 't.0' }, documentTab: { body: { content } } }],
});
const bodyOf = (document) => document.tabs[0].documentTab.body.content;

/** Every index outside the table of contents set wrong, so only a recount can bring them back. */
function scrambled(content) {
  const wrong = (node) => {
    if (!node || typeof node !== 'object' || node.tableOfContents) return;
    if ('startIndex' in node) node.startIndex = -7;
    if ('endIndex' in node) node.endIndex = -7;
    for (const value of Object.values(node)) wrong(value);
  };
  content.forEach(wrong);
  return content;
}

describe('drive strip-ids: requests applied locally to a documents.get answer', () => {
  test("reindexing Google's own answer gives Google's own indexes", () => {
    const content = scrambled(googleBody());
    assert.equal(bodyStart(content), 0);
    assert.equal(reindex(content, bodyStart(content)), 44);
    assert.deepEqual(content, googleBody());
  });

  test('deletions and a column deletion around section breaks and a table of contents', () => {
    const requests = [
      { deleteContentRange: { range: { startIndex: 37, endIndex: 43 } } },
      { deleteTableColumn: { tableCellLocation: { tableStartLocation: { index: 18 }, rowIndex: 0, columnIndex: 0 } } },
      { deleteContentRange: { range: { startIndex: 11, endIndex: 17 } } },
    ];
    const after = bodyOf(applyRequests(documentOf(googleBody()), requests));
    const text = (p) => p.paragraph.elements.map((e) => e.textRun.content).join('');
    assert.equal(text(after[2]), 'Слайд\n');
    assert.equal(text(after[6]), 'x\n');
    assert.deepEqual(
      after[3].table.tableRows[0].tableCells.map((c) => text(c.content[0])),
      ['b\n'],
    );
    assert.deepEqual(
      after.map((e) => [e.startIndex, e.endIndex]),
      [
        [undefined, 1],
        [1, 6],
        [6, 12],
        [12, 18],
        [18, 19],
        [19, 27],
        [27, 29],
      ],
    );
    const [toc] = after[5].tableOfContents.content;
    assert.deepEqual([toc.startIndex, toc.endIndex], [20, 26]);
  });

  test('updateTextStyle sets the named fields on its range, splitting the runs it cuts', () => {
    const requests = [
      { updateTextStyle: { range: { startIndex: 37, endIndex: 43 }, textStyle: { bold: true }, fields: 'bold' } },
    ];
    const after = bodyOf(applyRequests(documentOf(googleBody()), requests));
    const runs = after[6].paragraph.elements.map((e) => [e.textRun.content, e.textRun.textStyle.bold === true]);
    assert.deepEqual(runs, [
      ['x', false],
      [' {#s2}', true],
      ['\n', false],
    ]);
  });

  test('an element the check does not know is an error that names it, not a TypeError', () => {
    const content = [...googleBody(), { startIndex: 44, endIndex: 45, somethingNew: {} }];
    assert.throws(
      () => applyRequests(documentOf(content), []),
      /the document has a "somethingNew" element, which this check cannot index/,
    );
  });
});
