// The unified diff of `foliwake drive check --diff-against` (check-diff.ts): ranges as diff writes them (an empty
// side starts at the line before it), a final line end is not a line, near changes share one hunk, far ones not.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { contextAt, unifiedDiff } from '../../dist/sources/docs-migration/check-diff.js';

const shown = (hunks) =>
  hunks.flatMap((h) => [`@@ -${h.before.start},${h.before.count} +${h.now.start},${h.now.count} @@`, ...h.lines]);

test('one changed line, ended texts: no phantom line', () => {
  assert.deepEqual(shown(unifiedDiff('a\n', 'b\n')), ['@@ -1,1 +1,1 @@', '-a', '+b']);
});

test('from nothing and to nothing: the empty side starts at 0', () => {
  assert.deepEqual(shown(unifiedDiff('', 'x\n')), ['@@ -0,0 +1,1 @@', '+x']);
  assert.deepEqual(shown(unifiedDiff('x\n', '')), ['@@ -1,1 +0,0 @@', '-x']);
});

test('an insertion in the middle: three lines of context, the empty side before it', () => {
  const before = '1\n2\n3\n4\n5\n6\n';
  const now = '1\n2\n3\nnew\n4\n5\n6\n';
  assert.deepEqual(shown(unifiedDiff(before, now)), ['@@ -1,6 +1,7 @@', ' 1', ' 2', ' 3', '+new', ' 4', ' 5', ' 6']);
  const inserted = unifiedDiff('1\n2\n3\n4\n5\n6\n7\n8\n', '1\n2\n3\n4\n5\n6\n7\nnew\n8\n');
  assert.deepEqual(shown(inserted), ['@@ -5,4 +5,5 @@', ' 5', ' 6', ' 7', '+new', ' 8']);
});

test('near changes share a hunk, far ones do not', () => {
  const lines = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
  const text = (list) => `${list.join('\n')}\n`;
  const near = lines.map((l) => (l === 'l5' || l === 'l10' ? `${l}!` : l));
  assert.equal(unifiedDiff(text(lines), text(near)).length, 1);
  const far = lines.map((l) => (l === 'l2' || l === 'l19' ? `${l}!` : l));
  assert.deepEqual(shown(unifiedDiff(text(lines), text(far))), [
    '@@ -1,5 +1,5 @@',
    ' l1',
    '-l2',
    '+l2!',
    ' l3',
    ' l4',
    ' l5',
    '@@ -16,5 +16,5 @@',
    ' l16',
    ' l17',
    ' l18',
    '-l19',
    '+l19!',
    ' l20',
  ]);
});

test('a last line without a line end is marked', () => {
  const mark = '\\ No newline at end of file';
  assert.deepEqual(shown(unifiedDiff('a', 'b')), ['@@ -1,1 +1,1 @@', '-a', mark, '+b', mark]);
});

test('a change of the final line end alone, both ways, and beside another edit', () => {
  const mark = '\\ No newline at end of file';
  assert.deepEqual(shown(unifiedDiff('a', 'a\n')), ['@@ -1,1 +1,1 @@', '-a', mark, '+a']);
  assert.deepEqual(shown(unifiedDiff('a\n', 'a')), ['@@ -1,1 +1,1 @@', '-a', '+a', mark]);
  assert.deepEqual(shown(unifiedDiff('x\na', 'y\na')), ['@@ -1,2 +1,2 @@', '-x', '+y', ' a', mark]);
  assert.deepEqual(shown(unifiedDiff('x\na\n', 'y\na')), ['@@ -1,2 +1,2 @@', '-x', '-a', '+y', '+a', mark]);
});

test('the context names the slide and the open block', () => {
  const lines = ['## Slide one {#one}', '', ':::question', '', '## Prompt?', '', ':::', '## Two'];
  assert.equal(contextAt(lines, 4), 'slide «Slide one {#one}» › block question');
  assert.equal(contextAt(lines, 7), 'slide «Two»');
});
