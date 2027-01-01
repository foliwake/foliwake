// `GET /api/sites/:id/refs` (src/admin/site-refs.ts): what an open dashboard asks every few seconds. Many tabs cost
// what one does, and a storage that does not answer is «not known», never «nothing is there».
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { KEPT_MS, SiteRefs } from '../../dist/admin/site-refs.js';

const site = (over = {}) => ({ id: 's', storageTarget: 'bucket-a', sources: [{ id: 'content' }], ...over });
const at = (preview) => ({ preview, live: 'sr_live', selected: {} });

/** A reader that counts, and a clock that stands still until it is moved. */
function counted(answer = async () => at('sr_1')) {
  const state = { now: 1_000, reads: 0 };
  const read = async (...args) => {
    state.reads += 1;
    return answer(...args);
  };
  return { state, refs: new SiteRefs({ read, now: () => state.now }) };
}

test('tabs that ask together, or within the time an answer is kept, cost one read', async () => {
  const { state, refs } = counted();
  await Promise.all([refs.run(site(), 1_000), refs.run(site(), 1_000), refs.run(site(), 1_000)]);
  state.now += KEPT_MS - 1;
  assert.deepEqual(await refs.run(site(), 1_000), { refs: at('sr_1') });
  assert.equal(state.reads, 1);
  state.now += 1;
  await refs.run(site(), 1_000);
  assert.equal(state.reads, 2);
});

test('a site whose storage is another now is read there', async () => {
  const { state, refs } = counted();
  await refs.run(site(), 1_000);
  await refs.run(site({ storageTarget: 'bucket-b' }), 1_000);
  assert.equal(state.reads, 2);
});

test('a storage that does not answer: nothing is known, and the next one is asked again', async () => {
  let isDown = true;
  const { state, refs } = counted(async () => {
    if (isDown) throw new Error('down');
    return at('sr_2');
  });
  assert.deepEqual(await refs.run(site(), 1_000), { refs: null });
  isDown = false;
  state.now += KEPT_MS;
  assert.deepEqual(await refs.run(site(), 1_000), { refs: at('sr_2') });
});
