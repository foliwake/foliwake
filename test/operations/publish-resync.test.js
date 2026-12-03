// A live publication syncs, by ID, the pages its latest sync kept unread (publish-resync.ts): only the
// pages being published, only sources whose plugin lists items by ID (a Drupal scoped update keeps its own
// refusal), only enabled sources.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { resyncGroups } from '../../dist/operations/publish-resync.js';

const kept = (source, page, nativeId) => ({ source, page_id: page, native_id: nativeId, path: `/${page}` });
const sources = [
  { id: 'lessons', plugin: 'google-drive-markdown', enabled: true },
  { id: 'cms', plugin: 'drupal', enabled: true },
  { id: 'old', plugin: 'google-drive-markdown', enabled: false },
];

test('only the published pages of enabled fingerprint sources are synced, grouped by source', () => {
  const notReread = [kept('lessons', 'p1', 'n1'), kept('lessons', 'p2', 'n2'), kept('lessons', 'p3', 'n3'), kept('cms', 'p4', 'n4'), kept('old', 'p5', 'n5')];
  const groups = resyncGroups(notReread, ['p1', 'p3', 'p4', 'p5'], sources, (plugin) => plugin === 'google-drive-markdown');
  assert.deepEqual([...groups], [['lessons', ['n1', 'n3']]]);
});

test('nothing kept unread among the published pages: nothing is synced', () => {
  assert.equal(resyncGroups([kept('lessons', 'p2', 'n2')], ['p1'], sources, () => true).size, 0);
});
