// A random history of one channel written through the publisher's eligibility step (history.js), checked after
// every release: index(head) == walk(head) with canonical root bytes. Seeded: a failure names its seed and step.
import assert from 'node:assert/strict';

import { createMemoryStore } from '../../dist/store/memory.js';

import { seeded, randomHex } from './helpers.js';
import { history } from './history.js';
import { assertIndexMatchesWalk, newCodeId } from './store-helpers.js';

const EXTENSIONS = ['png', 'jpg', 'webp', 'mp4'];
const pick = (random, list) => list[Math.floor(random() * list.length)];
export const mediaKey = (random, prefix = 'media/') => `${prefix}${randomHex(random, 64)}.${pick(random, EXTENSIONS)}`;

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

export async function runHistory(seed, channel, steps, { freshMax = 6, store = createMemoryStore() } = {}) {
  const random = seeded(seed);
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
