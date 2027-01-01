// Whether live has anything to show (admin-ui/src/screens/path/live-pages.ts): an empty version is not live to anybody.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const { liveAddress, livePagesOf, nothingLiveText } = await importSource('screens/path/live-pages.ts');
const { factsOf } = await importSource('screens/installation/site-facts.ts');

const view = (pages, base = 'https://example.com') => ({
  available: true,
  live: pages === null ? null : { generation: 1, at: '2026-12-01T10:00:00Z', pages },
  links: { live: { base } },
  pages: [],
});

test('no link to an address that answers «not found»', () => {
  assert.equal(liveAddress(view(2)), 'https://example.com/');
  for (const nothing of [view(0), view(null), view(2, null), null]) assert.equal(liveAddress(nothing), null);
  assert.deepEqual([livePagesOf(view(3)), livePagesOf(view(null)), livePagesOf(null)], [3, 0, 0]);
});

test('«yet» only before anything was live', () => {
  assert.equal(nothingLiveText(null), 'Nothing is live yet');
  assert.equal(nothingLiveText(1), 'Nothing is live yet');
  assert.equal(nothingLiveText(5), 'Nothing is live now');
});

test('the list of sites says the same', () => {
  assert.equal(factsOf(view(0)).live, null);
  assert.equal(factsOf(view(1)).live.pages, 1);
});
