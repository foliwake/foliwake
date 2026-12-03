// The diagnostic `drive strip-ids --apply` writes when Google changes a check copy otherwise than the local model
// (strip-diagnostics.ts): the first top-level element that differs, where inside it, and the requests near it.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { diagnosticOf } from '../../dist/sources/docs-migration/strip-diagnostics.js';
import '../isolate-ledger.js';

const para = (startIndex, content, textStyle = {}) => ({
  startIndex,
  endIndex: startIndex + content.length,
  paragraph: { elements: [{ startIndex, endIndex: startIndex + content.length, textRun: { content, textStyle } }] },
});
const documentOf = (content) => ({ tabs: [{ documentTab: { body: { content } } }] });

const before = documentOf([
  { endIndex: 1, sectionBreak: {} },
  para(1, 'один {#a}\n'),
  para(11, 'два\n', { bold: true }),
]);
const requests = [
  { insertText: { location: { index: 14 }, text: '!' } },
  { deleteContentRange: { range: { startIndex: 5, endIndex: 10 } } },
];

describe('drive strip-ids: the diagnostic of a check copy', () => {
  test('the first element Google and the model disagree on, the path inside it, the requests near it', () => {
    const local = documentOf([{ endIndex: 1, sectionBreak: {} }, para(1, 'один\n'), para(6, 'два!\n', { bold: true })]);
    const after = structuredClone(local);
    after.tabs[0].documentTab.body.content[2].paragraph.elements[0].textRun.textStyle = {};
    const d = diagnosticOf({
      documentId: 'doc1',
      label: 'x/ru',
      line: 'its body, from line 3',
      requests,
      before,
      after,
      local,
    });
    assert.equal(d.element.position, 2);
    assert.equal(d.element.differsAt, 'paragraph.elements[0].textRun.textStyle.bold');
    assert.equal(d.element.before.paragraph.elements[0].textRun.content, 'два\n');
    assert.deepEqual(
      d.nearby.map((n) => [n.order, n.relation]),
      [
        [2, 'before'],
        [1, 'touches'],
      ],
    );
    assert.deepEqual(
      d.requests.map((r) => r.order),
      [1, 2],
    );
  });

  test("the first tab's named styles go in too (an unset bold comes from them)", () => {
    const styles = { styles: [{ namedStyleType: 'HEADING_3', textStyle: { bold: true } }] };
    const withStyles = structuredClone(before);
    withStyles.tabs[0].documentTab.namedStyles = styles;
    const difference = { documentId: 'd', label: 'x', line: 'l', requests, after: before, local: before };
    assert.deepEqual(diagnosticOf({ ...difference, before: withStyles }).namedStyles, styles);
    assert.equal(diagnosticOf({ ...difference, before }).namedStyles, null);
  });

  test('a dropped false and a joined "\\n" run are no difference (Google normalises them)', () => {
    const local = documentOf([para(1, 'один\n', { bold: false })]);
    const after = documentOf([para(1, 'один\n')]);
    local.tabs[0].documentTab.body.content[0].paragraph.elements = [
      { textRun: { content: 'один', textStyle: { bold: false } } },
      { textRun: { content: '\n', textStyle: {} } },
    ];
    const d = diagnosticOf({ documentId: 'd', label: 'x', line: 'l', requests, before, after, local });
    assert.equal(d.element.position, null);
  });

  test('indexes alone do not count as a difference; no differing element: position null, nothing nearby', () => {
    const local = documentOf([{ endIndex: 1, sectionBreak: {} }, para(1, 'один\n'), para(6, 'два!\n')]);
    const after = documentOf([{ endIndex: 1, sectionBreak: {} }, para(1, 'один\n'), para(99, 'два!\n')]);
    const d = diagnosticOf({
      documentId: 'doc1',
      label: 'x/ru',
      line: 'other slide IDs',
      requests,
      before,
      after,
      local,
    });
    assert.deepEqual([d.element.position, d.element.differsAt, d.nearby], [null, null, []]);
  });
});
