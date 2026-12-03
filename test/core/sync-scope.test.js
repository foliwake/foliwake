// `sources.sync` with a scope (fast preview, E1), through core on the local store: pages are found in
// the selected snapshots and their items requested; a wrong scope is refused before anything runs.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { SKIP_STORE } from '../acceptance/helpers.js';
import { coreErrorOf } from './helpers.js';
import { pagesSite } from './pages-site.js';

describe('core sources.sync with a scope', { timeout: 180_000, skip: SKIP_STORE }, () => {
  let s;
  before(async () => {
    s = await pagesSite({ count: 5 });
  });
  after(async () => {
    await s?.close();
  });

  test('a page scope requests that page\'s item of its source; the result reports the scope', async () => {
    const op = s.ok(await s.wait(await s.core.sources.sync({ site: s.site, target: { all: true }, scope: { pages: ['p002'] } })), 'scoped sync');
    const [result] = op.result.results;
    assert.equal(result.source, 'content');
    assert.ok(result.accepted, result.message);
    assert.equal(result.scope.requested.length, 1);
    const native = result.items.find((item) => item.page_id === 'p002').native_id;
    assert.deepEqual(result.scope.requested, [native]);
    // cli-push records no content fingerprints: the scope reads every item, and says why.
    assert.equal(result.scope.fallback.code, 'SCOPED_UNSUPPORTED');
  });

  test('items of one source; a refused scope runs nothing', async () => {
    const op = s.ok(await s.wait(await s.core.sources.sync({ site: s.site, target: { source: 'content' }, scope: { items: ['lessons/p001.md'] } })), 'items sync');
    assert.deepEqual(op.result.results[0].scope.requested, ['lessons/p001.md']);
    const refused = async (input) => (await coreErrorOf(s.core.sources.sync({ site: s.site, ...input }))).coreError.code;
    assert.equal(await refused({ target: { source: 'content' }, scope: { pages: ['nope'] } }), 'SYNC_SCOPE_UNKNOWN_PAGE');
    assert.equal(await refused({ target: { all: true }, scope: { items: ['lessons/p001.md'] } }), 'SYNC_SCOPE_INVALID');
    assert.equal(await refused({ target: { source: 'content' }, scope: { pages: ['p001'] }, full: true }), 'SYNC_SCOPE_INVALID');
    assert.equal(await refused({ target: { source: 'content' }, scope: {} }), 'SYNC_SCOPE_INVALID');
  });
});
