// `GET /api/sites/:id/refs` (src/admin/site-refs.ts): what an open dashboard asks every few seconds. Many tabs cost
// what one does, the configuration is not checked for each of them, and a storage that does not answer is «not known»,
// never «nothing is there».
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { KEPT_MS, KeptFor, SETTINGS_MS, SiteRefs } from '../../dist/admin/site-refs.js';

const REFS = { preview: 'sr_1', live: 'sr_live' };

/** The sites `ids`, and a clock that stands still until it is moved; counts what is read. */
function counted(ids = ['s']) {
  const state = { now: 1_000, settings: 0, reads: 0, ids, isDown: false };
  const sites = async () => {
    state.settings += 1;
    return state.ids.map((id) => ({ id, sources: [] }));
  };
  const refs = async () => {
    state.reads += 1;
    if (state.isDown) throw new Error('down');
    return REFS;
  };
  return { state, refs: new SiteRefs({ sites, refs, timeoutMs: 1_000, now: () => state.now }) };
}

test('tabs that ask together, or within the time an answer is kept, cost one read', async () => {
  const { state, refs } = counted();
  await Promise.all([refs.run('s'), refs.run('s'), refs.run('s')]);
  state.now += KEPT_MS - 1;
  assert.deepEqual(await refs.run('s'), { refs: REFS, selected: {} });
  assert.equal(state.reads, 1);
  state.now += 1;
  await refs.run('s');
  assert.equal(state.reads, 2);
});

test('the settings of all sites are read once in a while, not for each question', async () => {
  const ids = Array.from({ length: 20 }, (_, number) => `s${number}`);
  const { state, refs } = counted(ids);
  for (let past = 0; past < SETTINGS_MS; past += KEPT_MS) {
    await Promise.all(ids.map((id) => refs.run(id)));
    state.now += KEPT_MS;
  }
  assert.deepEqual([state.settings, state.reads], [1, (SETTINGS_MS / KEPT_MS) * ids.length]);
});

test('a site made since is found; one that is not there is refused', async () => {
  const { state, refs } = counted(['old']);
  await refs.run('old');
  await assert.rejects(refs.run('new'), { status: 404 });
  state.ids = ['old', 'new'];
  state.now += KEPT_MS;
  assert.deepEqual((await refs.run('new')).refs, REFS);
});

test('a storage that does not answer: nothing is known of it, and the next one is asked again', async () => {
  const { state, refs } = counted();
  state.isDown = true;
  assert.deepEqual(await refs.run('s'), { refs: null, selected: {} });
  state.isDown = false;
  state.now += KEPT_MS;
  assert.deepEqual((await refs.run('s')).refs, REFS);
});

test('what nobody asks for any more is dropped', async () => {
  let now = 0;
  const kept = new KeptFor(KEPT_MS, () => now);
  for (const key of ['a', 'b', 'c']) await kept.get(key, async () => key);
  now += KEPT_MS;
  await kept.get('a', async () => 'again');
  assert.equal(kept.size, 1);
});
