// Invisible IDs in `drive to-docs` documents (authors never see or type {#…}): the index
// arithmetic the local check stamps by, and the refusal to stamp when the document's slide headings and answers
// do not match the lesson's. The upload path (stamped on the real document, a stale revision refused) is in
// docs-to-docs.test.js.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { documentOf, indexed, paragraph, table, textRun } from '../../dist/sources/docs-migration/docs-json.js';
import { stampRequests } from '../../dist/sources/docs-migration/stamp.js';

describe('drive to-docs: where IDs are stamped', () => {
  test('indexes as Docs counts them: the body from 1, a paragraph its UTF-16 length, a table, row and cell one each', () => {
    const doc = indexed(
      documentOf(
        't',
        [
          paragraph([textRun('Заголовок 🚦')], 'TITLE'),
          table([[{ content: [paragraph([textRun('a')])] }, { content: [paragraph([])] }]], [10, 10]),
          paragraph([]),
        ],
        {},
      ),
    );
    const [title, grid, last] = doc.tabs[0].documentTab.body.content;
    assert.deepEqual([title.startIndex, title.endIndex], [1, 14], '12 UTF-16 units and the line end');
    const [a, b] = grid.table.tableRows[0].tableCells;
    assert.deepEqual(
      [
        grid.startIndex,
        grid.table.tableRows[0].startIndex,
        a.startIndex,
        a.content[0].startIndex,
        a.content[0].endIndex,
      ],
      [14, 15, 16, 17, 19],
    );
    assert.deepEqual(
      [b.startIndex, b.content[0].startIndex, b.endIndex, grid.endIndex, last.startIndex],
      [19, 20, 21, 22, 22],
    );
  });

  test('a document whose slide headings and answers do not match the lesson is not stamped', () => {
    const slots = [{ kind: 'slide', id: 'h-x', from: 'heading', end: 10 }];
    const { requests, problem } = stampRequests(
      slots,
      [
        { kind: 'slide', id: 'intro' },
        { kind: 'opt', id: 'a1' },
      ],
      't.0',
    );
    assert.deepEqual(requests, []);
    assert.match(problem, /the document has 1 slide headings and 0 answers, the lesson 1 slide headings and 1 answers/);
    const stamped = stampRequests(slots, [{ kind: 'slide', id: 'intro' }], 't.0');
    assert.deepEqual(stamped.requests, [
      { createNamedRange: { name: 'fw1:slide:intro', range: { startIndex: 9, endIndex: 10, tabId: 't.0' } } },
    ]);
  });
});
