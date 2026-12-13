// The publisher's eligibility step over synthetic histories: the main property, index(head) == walk(head) with
// canonical root bytes, over random sequences of every writer's kind of release; lost attempts leave orphans
// only; the same history gives the same roots on every run.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMemoryStore } from '../../dist/store/memory.js';

import { seeded, randomHex } from './helpers.js';
import { history } from './history.js';
import { assertIndexMatchesWalk, getJson, newCodeId } from './store-helpers.js';

const EXTENSIONS = ['png', 'jpg', 'webp', 'mp4'];
const pick = (random, list) => list[Math.floor(random() * list.length)];
const mediaKey = (random, prefix = 'media/') => `${prefix}${randomHex(random, 64)}.${pick(random, EXTENSIONS)}`;

/** One random step of a live history: what each live writer does to content and code (design §8). */
function liveStep(random, state) {
  const roll = random();
  const current = state.current;
  if (roll < 0.3) {
    const kept = current.filter(() => random() < 0.8);
    const fresh = Array.from({ length: Math.floor(random() * state.freshMax) }, () => mediaKey(random));
    const old = state.everSeen.length && random() < 0.3 ? [pick(random, state.everSeen)] : [];
    return { kind: 'content_publish', media: [...kept, ...fresh, ...old] };
  }
  if (roll < 0.4) return { kind: 'unpublish', media: current.filter(() => random() < 0.6) };
  if (roll < 0.5 && state.past.length) {
    const target = pick(random, state.past);
    return { kind: 'rollback_full', media: target.media, code: target.code };
  }
  if (roll < 0.6) return { kind: 'code_release', media: current, code: newCodeId() };
  if (roll < 0.67 && state.past.length)
    return { kind: 'rollback_code', media: current, code: pick(random, state.past).code };
  if (roll < 0.75) {
    const fresh = Array.from({ length: 1 + Math.floor(random() * 4) }, () => mediaKey(random));
    return { kind: 'site_migration', media: [...current.filter(() => random() < 0.5), ...fresh], code: newCodeId() };
  }
  if (roll < 0.83) return { kind: 'lost_cas', media: [mediaKey(random)], code: newCodeId() };
  if (roll < 0.9) return { kind: 'content_publish', media: [...current, mediaKey(random)], legacy: true };
  return { kind: 'content_publish', media: current };
}

/** One random step of a preview history: ordinary, selected and migration previews, legacy media keys. */
function previewStep(random, state) {
  const roll = random();
  const fresh = Array.from({ length: Math.floor(random() * 4) }, () =>
    mediaKey(random, random() < 0.25 ? 'preview/media/' : 'media/'),
  );
  const media = [...state.current.filter(() => random() < 0.7), ...fresh];
  if (roll < 0.5) return { kind: 'preview', media };
  if (roll < 0.65) return { kind: 'preview', media, extra: { preview_update: 'selected' } };
  if (roll < 0.8) return { kind: 'preview', media, code: newCodeId(), extra: { preview_update: 'migration' } };
  if (roll < 0.9) return { kind: 'preview', media, code: newCodeId(), extra: { prepared_for_code: newCodeId() } };
  return { kind: 'lost_cas', media, code: newCodeId(), extra: { preview_update: 'migration' } };
}

async function runHistory(seed, channel, steps, freshMax = 6) {
  const random = seeded(seed);
  const store = createMemoryStore();
  const chain = history(store, channel);
  const first = await chain.commit({ code: newCodeId(), kind: channel === 'live' ? 'code_release' : 'preview' });
  await assertIndexMatchesWalk(store, channel, first.id, undefined, `seed ${seed} first`);
  const past = [{ media: [], code: first.record.code_release }];
  const state = { current: [], everSeen: [], past, freshMax };
  const roots = [];
  for (let step = 0; step < steps; step += 1) {
    const next = (channel === 'live' ? liveStep : previewStep)(random, state);
    const lost = next.kind === 'lost_cas';
    const kind = lost ? 'content_publish' : next.kind;
    const written = await chain.commit({ ...next, kind, commit: !lost });
    if (lost) continue; // its pieces are orphans; the head did not move
    state.current = next.media;
    state.everSeen.push(...next.media);
    state.past.push({ media: next.media, code: written.record.code_release });
    if (next.legacy) {
      assert.equal(written.record.eligibility, undefined, 'an older publisher writes no field');
      continue;
    }
    const label = `seed ${seed} step ${step} (${kind})`;
    await assertIndexMatchesWalk(store, channel, written.id, undefined, label);
    roots.push(written.record.eligibility.root);
  }
  return { store, chain, roots };
}

for (const seed of [1, 2, 3, 4, 5, 6]) {
  test(`property, live, seed ${seed}: index(head) == walk(head) and canonical bytes after every release`, async () => {
    await runHistory(seed, 'live', 60);
  });
}

test('property, live, large batches: layouts split (bits > 0) and the property still holds', async () => {
  const { store, chain } = await runHistory(31, 'live', 30, 700);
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
