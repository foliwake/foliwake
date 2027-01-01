// When Pages reads the site again, and which preview stays on it (admin-ui/src/screens/path/site-refs.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { UNREAD, isBehind, shownAfter } = await importSource('screens/path/site-refs.ts');

const view = (preview, live = 'sr_live') => ({
  available: true,
  preview: preview && { release: preview },
  live: { release: live },
  pages: [`pages of ${preview}`],
  expect: { preview, live },
  lastAttempt: null,
});
const shown = (release, newer = null) => ({ release, newer });

test('behind: another preview or live version than what was read, or nothing was read', () => {
  const refs = { preview: 'sr_1', live: 'sr_live' };
  assert.equal(isBehind(shown(view('sr_1')), refs), false);
  assert.equal(isBehind(shown(view('sr_0')), refs), true);
  assert.equal(isBehind(shown(view('sr_1', 'sr_old')), refs), true);
  assert.equal(isBehind(shown(view(null)), refs), true, 'the first preview');
  assert.equal(isBehind(shown(view('sr_0'), 'sr_1'), refs), false, 'read already, and it waits');
  for (const nothing of [null, { available: false }]) assert.equal(isBehind(shown(nothing), refs), true);
});

test('a later preview takes the screen while nothing was chosen, and waits once something was', () => {
  const [one, two] = [view('sr_1'), view('sr_2', 'sr_other')];
  assert.deepEqual(shownAfter(shown(one), two, false), shown(two));
  const waits = shownAfter(shown(one), two, true);
  assert.equal(waits.newer, 'sr_2');
  assert.deepEqual([waits.release.preview, waits.release.pages], [one.preview, one.pages]);
  assert.deepEqual(waits.release.expect, one.expect, 'what was seen beside it, not what is live now');
  assert.equal(waits.release.live.release, 'sr_other', 'what is live now');
  assert.deepEqual(shownAfter(waits, two, false), shown(two), 'asked for');
});

test('the same preview with another live version is taken as it is, and so is the first one', () => {
  const published = view('sr_1', 'sr_other');
  assert.deepEqual(shownAfter(shown(view('sr_1')), published, true), shown(published));
  for (const before of [UNREAD, shown(view(null)), shown({ available: false })]) {
    assert.deepEqual(shownAfter(before, published, true), shown(published));
  }
});
