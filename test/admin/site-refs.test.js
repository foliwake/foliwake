// `GET /api/sites/:id/refs` (src/admin/site-refs.ts): what an open dashboard asks every few seconds. Many tabs cost
// what one does.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { KEPT_MS, SiteRefs } from '../../dist/admin/site-refs.js';

const REFS = { preview: 'sr_1', live: 'sr_live' };

/** A clock that stands still until it is moved, and a counted read. */
function counted() {
  const state = { now: 1_000, reads: 0, answer: REFS };
  const read = async () => {
    state.reads += 1;
    return state.answer;
  };
  const refs = new SiteRefs(() => state.now);
  return { state, ask: (site = 's') => refs.of(site, read) };
}

test('tabs that ask together, or within the time an answer is kept, cost one read of the site', async () => {
  const { state, ask } = counted();
  await Promise.all([ask(), ask(), ask()]);
  state.now += KEPT_MS - 1;
  assert.deepEqual(await ask(), REFS);
  assert.equal(state.reads, 1);
  await ask('another');
  assert.equal(state.reads, 2);
  state.now += 1;
  await ask();
  assert.equal(state.reads, 3);
});

test('a storage that does not answer is asked again', async () => {
  const { state, ask } = counted();
  state.answer = null;
  assert.equal(await ask(), null);
  state.answer = REFS;
  state.now += KEPT_MS;
  assert.deepEqual(await ask(), REFS);
});
