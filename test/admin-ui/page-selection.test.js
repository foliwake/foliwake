// Bulk selection rules of the Pages screen (admin-ui/src/screens/pages/selection.ts):
// the header checkbox state and toggling the listed rows («Select changed» is covered in dashboard.test.js),
// and the rules of usePageSelection.ts: filters never hide the selection; a new preview clears it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  hiddenCount,
  keepPublishable,
  previewChanged,
  shownState,
  toggleShown,
  toggled,
} from '../../admin-ui/src/screens/pages/selection.ts';

const page = (pageId, selectable = true) => ({ pageId, selectable });
const shown = [page('a'), page('b'), page('same', false)];

describe('Pages bulk selection', () => {
  test('header state counts only the selectable shown pages', () => {
    assert.equal(shownState(shown, []), 'none');
    assert.equal(shownState(shown, ['a']), 'some');
    assert.equal(shownState(shown, ['a', 'b']), 'all', 'a page that cannot be published does not keep it mixed');
    assert.equal(shownState(shown, ['hidden']), 'none', 'a selection hidden by the filters does not count');
  });

  test('toggling the shown rows adds only selectable pages and keeps hidden selections', () => {
    assert.deepEqual(toggleShown(shown, ['hidden']), ['hidden', 'a', 'b']);
    assert.deepEqual(toggleShown(shown, ['a']), ['a', 'b'], 'mixed → all');
    assert.deepEqual(toggleShown(shown, ['hidden', 'a', 'b']), ['hidden'], 'all → none of the shown');
  });

  test('a filter never drops a selected page: it is counted as hidden', () => {
    const selected = ['a', 'hidden'];
    assert.equal(hiddenCount(selected, new Set(['a', 'b'])), 1);
    assert.equal(hiddenCount(selected, new Set(['a', 'hidden'])), 0);
    assert.deepEqual(selected, ['a', 'hidden']);
  });

  test('a new preview clears the selection and says so only when one was shown', () => {
    assert.equal(previewChanged('p1', 'p2', true), true);
    assert.equal(previewChanged('p1', 'p2', false), false, 'nothing was selected: nothing to say');
    assert.equal(previewChanged('p1', 'p1', true), false, 'the same preview read again');
    assert.equal(previewChanged(null, 'p1', true), false, 'the first read is not a change');
    assert.equal(previewChanged('p1', null, true), false);
  });

  test('pages that are no longer publishable drop out; toggling keeps the order', () => {
    assert.deepEqual(keepPublishable(['a', 'gone', 'b'], new Set(['a', 'b'])), ['a', 'b']);
    const list = ['a'];
    assert.equal(toggled(list, 'a', true), list, 'ticking a ticked page changes nothing');
    assert.deepEqual(toggled(list, 'b', true), ['a', 'b']);
    assert.deepEqual(toggled(['a', 'b'], 'a', false), ['b']);
  });
});
