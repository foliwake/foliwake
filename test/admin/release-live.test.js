// What the release view tells of live (src/admin/release-live.ts): how many pages of their own it has, and whether the
// last publication can be undone. Counted with the header and footer of the version's own code; what cannot be read is
// «not known», never «none».
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { livePageFacts, publishedOver } from '../../dist/admin/release-live.js';
import { contentReleaseKey, siteReleaseKey } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/index.js';

const id = (prefix, digit, length = 32) => `${prefix}_${digit.repeat(length)}`;
const WITH_NAV = id('cd', 'a', 64);
const PLAIN = id('cd', 'b', 64);
const DAMAGED = id('cd', 'c', 64);
const [BEFORE, LIVE] = [id('sr', '1'), id('sr', '2')];

let places = 0;
/** The facts of a store where live has these pages, and the version before it has those. Each is another storage. */
async function facts({ live = ['home'], before = ['home'], code = WITH_NAV, over = BEFORE }) {
  const store = createMemoryStore();
  const put = (key, value) => store.putCreateOnly(key, Buffer.from(JSON.stringify(value)));
  for (const [release, pages, digit] of [
    [BEFORE, before, '1'],
    [LIVE, live, '2'],
  ]) {
    const content = id('cr', digit);
    const entries = pages.map((page) => [`/${page}`, { page_id: page, body: page, metadata: {}, media: [] }]);
    await put(siteReleaseKey(release), { content_release: content, code_release: code });
    await put(contentReleaseKey(content), { html_contract: 1, entries: Object.fromEntries(entries) });
  }
  for (const [known, chrome] of [
    [WITH_NAV, { header: '/nav' }],
    [PLAIN, null],
  ]) {
    await put(`code-releases/${known}.json`, { shell: 'shell.json' });
    await put(`code/${known}/shell.json`, { chrome });
  }
  places += 1;
  return livePageFacts({ storageTarget: `bucket-${places}` }, store, { release: LIVE, publishedOver: over });
}

test('the header that the code of live names is no page of its own', async () => {
  assert.equal((await facts({ live: ['nav'] })).ownPages, 0);
  assert.equal((await facts({ live: ['nav', 'home'] })).ownPages, 1);
  assert.equal((await facts({ live: ['nav'], code: PLAIN })).ownPages, 1, 'an ordinary page for other code');
  assert.deepEqual(await facts({ code: DAMAGED }), { ownPages: null, undoable: false });
});

test('a publication is undoable when the version before it is known to have pages', async () => {
  assert.equal((await facts({})).undoable, true);
  assert.equal((await facts({ before: [] })).undoable, false, 'the first publication');
  assert.equal((await facts({ before: ['nav'] })).undoable, false, 'a header alone');
  assert.equal((await facts({ over: null })).undoable, false, 'something else made live');
});

test('only a publication of pages is one', () => {
  const made = (kind) => publishedOver({ parent: BEFORE, operation: { kind } });
  assert.equal(made('content_publish'), BEFORE);
  for (const kind of ['rollback_full', 'site_migration', 'unpublish', 'init']) assert.equal(made(kind), null, kind);
  assert.equal(publishedOver(null), null);
});
