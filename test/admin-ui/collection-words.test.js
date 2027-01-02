// The words of collections in the dashboard: what waits on Pages, what was published or withdrawn in History, and an
// interrupted write of live.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { collectionLine, publishCommand, recordLines } = await importSource('screens/pages/collection-words.ts');
const { versionSubtitle, versionTitle } = await importSource('screens/history/version-text.ts');
const { goesLiveText } = await importSource('recovery/words.ts');

const records = (...keys) => ({ count: keys.length, keys });
const waiting = (more = {}) => ({
  name: 'recipes',
  isPublic: true,
  isWithdrawn: false,
  added: records('home/cake'),
  removed: records(),
  changed: { count: 60, keys: ['home/soup', 'home/bread'] },
  ...more,
});

test('a collection that waits: its counts, its records and the command', () => {
  assert.equal(collectionLine(waiting()), 'Recipes: 60 changed in any field, 1 new');
  assert.deepEqual(recordLines(waiting()), [
    'changed in any field: home/soup, home/bread and 58 more',
    'new: home/cake',
  ]);
  assert.equal(collectionLine(waiting({ isPublic: false })), 'Recipes: nothing public changed');
  assert.match(collectionLine(waiting({ isWithdrawn: true })), /was withdrawn and cannot be published/);
  const unread = waiting({ added: null, removed: null, changed: null });
  assert.deepEqual([collectionLine(unread), recordLines(unread)], ['Recipes: another version', []]);
  const command = 'foliwake publish --site kitchen --collection recipes --expect sr_1';
  assert.equal(publishCommand('kitchen', 'recipes', 'sr_1'), command);
});

test('History names what a version did to collections', () => {
  const entry = (event, more = {}) => ({ event, pages: [], collections: ['recipes'], ...more });
  const title = (...args) => versionTitle(entry(...args), new Map());
  assert.equal(title('content_publish'), 'Recipes published');
  assert.equal(title('content_publish', { pages: ['a', 'b'] }), 'Published 2 pages and recipes');
  assert.equal(title('content_publish', { pages: ['a'], collections: undefined }), 'Published 1 page');
  assert.equal(title('collection_withdraw'), 'Versions withdrawn');
  assert.equal(title('collection_withdraw', { undo: true }), 'Versions answered again');
  assert.equal(versionSubtitle(entry('collection_withdraw'), new Map()), 'recipes');
});

test('an interrupted write of live says which collections it brings', () => {
  const text = (kind, more) =>
    goesLiveText(
      { kind, pages: [], collections: ['recipes'], created_at: '2027-01-01T10:00:00Z', ...more },
      { operations: [] },
    );
  assert.match(text('content_publish'), /^Publication of recipes \(/);
  assert.match(text('content_publish', { collections: undefined }), /^Publication of redirects only/);
  assert.match(text('collection_withdraw'), /^A change of the withdrawn versions of recipes/);
});
