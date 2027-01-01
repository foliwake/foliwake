// Pages' one result slot (admin-ui/src/screens/pages/result-slot.ts): the newest result replaces the older
// ones, so a publication's banner and the preview update before it never stack.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { newestResult } from '../../admin-ui/src/screens/pages/result-slot.ts';

const at = (minute) => `2026-12-05T10:${String(minute).padStart(2, '0')}:00.000Z`;

test('the newest result wins: a publication after a preview update replaces its banner', () => {
  assert.equal(newestResult({ take: at(1), publish: at(2) }), 'publish');
  assert.equal(newestResult({ publish: at(2), take: at(3) }), 'take', 'a later update replaces the publication');
});

test('a preview update still running empties the slot (its progress is card 1)', () => {
  assert.equal(newestResult({ publish: at(2), running: at(4) }), 'running');
  assert.equal(
    newestResult({ take: at(5), running: at(4) }),
    'take',
    'an older running job does not hide a newer result',
  );
});

test('a cleared selection is a result too; the update that cleared it holds the note itself', () => {
  assert.equal(newestResult({ publish: at(2), cleared: at(3) }), 'cleared', 'a preview made elsewhere clears it');
  assert.equal(newestResult({ take: at(3), cleared: at(3) }), 'take', 'equal times: the update, which says so');
});

test('nothing to show: null; absent and null times are no candidates', () => {
  assert.equal(newestResult({}), null);
  assert.equal(newestResult({ take: null, publish: null, cleared: null, running: null }), null);
});

test('a change to live made here (Undo, a page taken off live) replaces the publication it follows', () => {
  assert.equal(newestResult({ publish: at(2), change: at(3) }), 'change');
  assert.equal(newestResult({ change: at(3), publish: at(4) }), 'publish', 'a later publication replaces it');
  assert.equal(newestResult({ change: at(3), publish: at(3) }), 'change', 'equal times: the change, which came after');
});
