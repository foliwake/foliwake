// When an open screen reads the site again, and which preview stays on it (admin-ui/src/screens/path/site-refs.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { hasMoved, isNewer, refsOf, shownAfter } = await importSource('screens/path/site-refs.ts');

const view = (preview, live = 'sr_live') => ({
  available: true,
  preview: preview && { release: preview },
  live: { release: live },
  selections: { docs: { snapshot: 'ss_1' } },
});
const answer = (preview, live = 'sr_live', docs = 'ss_1') => ({ refs: { preview, live }, selected: { docs } });

test('the answer is compared with what the screen was read from, the first one too', () => {
  const shown = refsOf(view('sr_1'));
  assert.equal(hasMoved(shown, answer('sr_1')), false);
  assert.equal(hasMoved(shown, answer('sr_2')), true);
  assert.equal(hasMoved(shown, answer('sr_1', 'sr_other')), true);
  assert.equal(hasMoved(shown, answer('sr_1', 'sr_live', 'ss_2')), true, 'a source was fetched');
  const two = { selected: { a: '1', b: '2' } };
  assert.equal(hasMoved(two, { refs: null, selected: { b: '2', a: '1' } }), false, 'in whatever order');
  assert.equal(hasMoved(refsOf(view(null)), answer('sr_1')), true, 'the first preview');
});

test('a storage that does not answer moves nothing; a fetched source is noticed all the same', () => {
  const shown = refsOf(view('sr_1'));
  assert.equal(hasMoved(shown, { refs: null, selected: { docs: 'ss_1' } }), false);
  assert.equal(hasMoved(shown, { refs: null, selected: { docs: 'ss_2' } }), true);
  assert.equal(refsOf({ available: false }), null, 'nothing was read: it is tried again');
});

test('a screen that shows live only asks for live only', () => {
  assert.equal(hasMoved({ live: 'sr_live' }, answer('sr_9', 'sr_live', 'ss_9')), false);
  assert.equal(hasMoved({ live: 'sr_live' }, answer('sr_9', 'sr_other')), true);
});

test('a later preview takes the screen only while nothing was chosen', () => {
  const [one, two] = [view('sr_1'), view('sr_2')];
  assert.equal(shownAfter(one, two, false), two);
  assert.equal(shownAfter(one, two, true), one);
  assert.equal(isNewer(one, two), true);
  const published = view('sr_1', 'sr_other');
  assert.equal(shownAfter(one, published, true), published, 'another live version of the same preview');
  for (const nothing of [null, view(null), { available: false }]) assert.equal(shownAfter(nothing, two, true), two);
});
