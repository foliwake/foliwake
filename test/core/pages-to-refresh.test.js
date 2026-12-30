// Which pages marked "data updated" a new preview of every page would bring up to date: only those are offered.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pagesToRefresh } from '../../dist/core/pages/pages-to-refresh.js';

/** A channel with one page `p` that shows collections in these versions. */
const side = (versions, more = {}) => ({
  release: 'sr',
  code: 'live-code',
  update: null,
  entries: new Map([['p', { bound: { entities: { versions, uses: 'u' } } }]]),
  ...more,
});
const waits = { code: 'new-code', update: 'migration' };

/** The page is marked by its collection `parts`, which is at v2 now, and shown from v1. */
const marked = (more = {}) => ({
  preview: side({ parts: 'v1' }),
  live: side({ parts: 'v1' }),
  recorded: { fromSources: ['p'] },
  edited: new Set(),
  collections: { pages: new Set(['p']), now: new Map([['parts', 'v2']]), unread: new Set() },
  media: new Set(),
  ...more,
});
const now = (versions) => ({ ...marked().collections, now: new Map(Object.entries(versions)) });
const byMedia = { media: new Set(['p']), collections: { ...marked().collections, pages: new Set() } };

const REFRESHED = {
  'an ordinary preview': {},
  'a page that is in the sources and shows an older file of Media': byMedia,
  'new code, without a record of what the sources had': { recorded: { fromSources: null } },
  'waiting code: a page that is not live': {
    preview: side({ parts: 'v1' }, waits),
    live: side({}, { entries: new Map() }),
  },
  'waiting code: live shows another version': { preview: side({ parts: 'v1' }, waits), live: side({ parts: 'v0' }) },
  'waiting code: an older file of Media': { ...byMedia, preview: side({ parts: 'v1' }, waits) },
  'waiting code: one of two collections is not held by live': {
    preview: side({ parts: 'v1', places: 'v5' }, waits),
    live: side({ parts: 'v1', places: 'v4' }),
    collections: now({ parts: 'v2', places: 'v6' }),
  },
  'waiting code: the record of what the page shows is gone': {
    preview: side({ parts: 'v1' }, waits),
    collections: { ...marked().collections, unread: new Set(['p']) },
  },
  'the preview of a migration whose code is live by now': { preview: side({ parts: 'v1' }, { update: 'migration' }) },
};
const NOT_REFRESHED = {
  'a page that is in no source any more: the preview has it from live': { recorded: { fromSources: ['other'] } },
  'the same with an older file of Media': { ...byMedia, recorded: { fromSources: [] } },
  'a page that waits for an edit is counted there': { edited: new Set(['p']) },
  'waiting code: such a preview keeps the versions of live': { preview: side({ parts: 'v1' }, waits) },
  'waiting code: a collection that is current does not matter': {
    preview: side({ parts: 'v1', places: 'v6' }, waits),
    live: side({ parts: 'v1', places: 'v4' }),
    collections: now({ parts: 'v2', places: 'v6' }),
  },
};

for (const [cases, expected] of [
  [REFRESHED, ['p']],
  [NOT_REFRESHED, []],
]) {
  for (const [name, more] of Object.entries(cases)) {
    test(`${expected.length > 0 ? 'offered' : 'not offered'}: ${name}`, () => {
      assert.deepEqual(pagesToRefresh(marked(more)), expected);
    });
  }
}
