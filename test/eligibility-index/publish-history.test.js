// The publisher's eligibility step over synthetic histories: the main property, index(head) == walk(head) with
// canonical root bytes, over random sequences of every writer's kind of release; lost attempts leave orphans
// only; the same history gives the same roots on every run.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';

import { seeded } from './helpers.js';
import { history } from './history.js';
import { mediaKey, runHistory } from './random-history.js';
import { assertIndexMatchesWalk, getJson, newCodeId } from './store-helpers.js';

for (const seed of [1, 2, 3, 4, 5, 6]) {
  test(`property, live, seed ${seed}: index(head) == walk(head) and canonical bytes after every release`, async () => {
    await runHistory(seed, 'live', 60);
  });
}

test('property, live, large batches: layouts split (bits > 0) and the property still holds', async () => {
  const { store, chain } = await runHistory(31, 'live', 30, { freshMax: 700 });
  const head = await getJson(store, `site-releases/${chain.head()}.json`);
  const root = await getJson(store, `eligibility/sha256/${head.eligibility.root.slice('sha256:'.length)}`);
  assert.ok(
    root.sets.media.bits >= 2,
    `media set split: ${root.sets.media.bits} bits, ${root.sets.media.count} members`,
  );
});

for (const seed of [11, 12, 13]) {
  test(`property, preview, seed ${seed}: preview sets, legacy keys, migration code only`, async () => {
    await runHistory(seed, 'preview', 50);
  });
}

test('determinism: the same logical history gives the same roots, byte for byte, in another store', async () => {
  // Code and site release ids are random per run, so the history fixes its code id; media come from one seed.
  const fixed = async () => {
    const store = createMemoryStore();
    const chain = history(store, 'live');
    const code = `cd_${'ab'.repeat(32)}`;
    const roots = [];
    const random = seeded(99);
    let media = [];
    for (let step = 0; step < 20; step += 1) {
      media = [...media.filter(() => random() < 0.8), mediaKey(random), mediaKey(random)];
      const written = await chain.commit({ media, code, kind: step === 0 ? 'code_release' : 'content_publish' });
      roots.push(written.record.eligibility.root);
    }
    return roots;
  };
  assert.deepEqual(await fixed(), await fixed());
});

test('a lost attempt leaves orphans only: no committed release names its root', async () => {
  const store = createMemoryStore();
  const chain = history(store, 'live');
  await chain.commit({ code: newCodeId(), kind: 'code_release' });
  const random = seeded(7);
  const lost = await chain.commit({ media: [mediaKey(random)], commit: false });
  const kept = await chain.commit({ media: [mediaKey(random)] });
  const orphanRoot = lost.record.eligibility.root.slice('sha256:'.length);
  assert.ok(store.keys().includes(`eligibility/sha256/${orphanRoot}`), 'the lost attempt uploaded its root');
  const named = new Set();
  for (const { record } of chain.releases) if (record.eligibility?.root) named.add(record.eligibility.root);
  assert.ok(!named.has(lost.record.eligibility.root), 'no committed release names it');
  await assertIndexMatchesWalk(store, 'live', kept.id);
  const head = await getJson(store, `site-releases/${kept.id}.json`);
  assert.notEqual(head.eligibility.root, lost.record.eligibility.root);
});
