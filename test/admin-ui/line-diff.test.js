// The diff marks of the page drawer (admin-ui/src/screens/pages/line-diff.ts): the lines the live and the
// prepared version do not share, marked removed and added.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAX_CELLS, changedCount, lineDiff } from '../../admin-ui/src/screens/pages/line-diff.ts';

const marks = (lines) => lines.map((line) => `${line.mark}:${line.text}`);

test('a line added to the navigation is marked added; the others stay unmarked', () => {
  const diff = lineDiff('Home\nBlocks', 'Home\nBlocks\nArticles');
  assert.deepEqual(marks(diff.live), ['same:Home', 'same:Blocks']);
  assert.deepEqual(marks(diff.preview), ['same:Home', 'same:Blocks', 'added:Articles']);
  assert.deepEqual(changedCount(diff), { removed: 0, added: 1 });
  assert.equal(diff.complete, true);
});

test('a changed line is removed on live and added in the preview; shared lines around it are kept', () => {
  const diff = lineDiff(
    'Opening hours\nMonday to Friday, 08:00–17:00.\nClosed on Sunday.',
    'Opening hours\nMonday to Friday, 08:00–18:00.\nSaturday, 09:00–13:00.\nClosed on Sunday.',
  );
  assert.deepEqual(marks(diff.live), [
    'same:Opening hours',
    'removed:Monday to Friday, 08:00–17:00.',
    'same:Closed on Sunday.',
  ]);
  assert.deepEqual(marks(diff.preview), [
    'same:Opening hours',
    'added:Monday to Friday, 08:00–18:00.',
    'added:Saturday, 09:00–13:00.',
    'same:Closed on Sunday.',
  ]);
  assert.deepEqual(changedCount(diff), { removed: 1, added: 2 });
});

test('blank lines between paragraphs are not counted as changes', () => {
  assert.deepEqual(changedCount(lineDiff('Home\n\nBlocks', 'Home\n\nBlocks\n\nArticles')), { removed: 0, added: 1 });
});

test('moved lines: one longest common run stays unmarked', () => {
  const diff = lineDiff('a\nb\nc', 'b\nc\na');
  assert.deepEqual(marks(diff.live), ['removed:a', 'same:b', 'same:c']);
  assert.deepEqual(marks(diff.preview), ['same:b', 'same:c', 'added:a']);
});

test('a missing side: every line of the other is added or removed; identical texts have no marks', () => {
  assert.deepEqual(marks(lineDiff(null, 'x\ny').preview), ['added:x', 'added:y']);
  assert.deepEqual(marks(lineDiff('x', null).live), ['removed:x']);
  assert.deepEqual(changedCount(lineDiff('same\ntext', 'same\ntext')), { removed: 0, added: 0 });
});

test('texts too long to compare line by line: the middle stays unmarked and says so', () => {
  const side = Math.ceil(Math.sqrt(MAX_CELLS)) + 1;
  const live = Array.from({ length: side }, (_, i) => `live ${i}`).join('\n');
  const preview = Array.from({ length: side }, (_, i) => `preview ${i}`).join('\n');
  const diff = lineDiff(`start\n${live}\nend`, `start\n${preview}\nend`);
  assert.equal(diff.complete, false);
  assert.deepEqual(changedCount(diff), { removed: 0, added: 0 });
  assert.equal(diff.live.length, side + 2);
});
