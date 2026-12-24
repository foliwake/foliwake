// Measurements of cold reads (docs/contracts/media-catalog.md §5), run with FOLIWAKE_CATALOG_SCALE=1 and skipped
// otherwise: a fixed volume of large entries with the peak memory of its read; many short epochs, with the gets the
// walk made beyond the chain (its speculative overshoot), for each batch and in-flight setting; and 10,000 versions,
// moves and reuses of one request id on one item. Each prints its numbers; only the budgets of the contract are
// asserted, the rest is published.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { EPOCH_KEY, GENESIS_KEY, entryKey, newCatalogProcess, openCatalog } from '../../dist/catalog/index.js';
import { firstOpening } from '../../dist/catalog/journal/bootstrap.js';
import { newEpochId, newRequestId } from '../../dist/catalog/journal/ids.js';
import { Replay } from '../../dist/catalog/journal/replay.js';
import { BY, createPicture, freshScope } from './journal-helpers.js';

const SCALE = process.env.FOLIWAKE_CATALOG_SCALE === '1';
const T = { timeout: 1_800_000, skip: !SCALE && 'FOLIWAKE_CATALOG_SCALE=1 runs the measurements' };
const AT = '2026-01-05T09:00:00Z';
const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-catalog-measure-'));
after(() => rmSync(base, { recursive: true, force: true }));
let roots = 0;

/** The entry after `last` with `changes`, in `epoch` (an opening when it holds `epoch.open`). */
function entryAfter(last, changes, epoch = last.epoch) {
  const request = { id: newRequestId(AT), at: AT, by: BY, payload: digestRecord(changes) };
  return { ...last, epoch, seq: last.seq + 1, prev: digestRecord(last), request, changes };
}

/** A journal written straight into a filesystem store: its entries, its root and genesis. */
async function storeOf(scope, entries) {
  const store = createFilesystemStore({ root: path.join(base, `r${++roots}`) });
  for (const entry of entries) await store.putCreateOnly(entryKey(entry.epoch, entry.seq), canonicalBytes(entry));
  const [first, last] = [entries[0], entries.at(-1)];
  const opening = entries.findLast((entry) => entry.changes[0].op === 'epoch.open');
  const ref = { seq: opening.seq, entry: digestRecord(opening) };
  const previous = opening.changes[0].previous;
  const generation = last.seq + (previous === null ? 0 : 2);
  const root = { schema: 'catalog-epoch/2', scope, epoch: last.epoch, previous, opening: ref, generation };
  const tip = { seq: last.seq, entry: digestRecord(last) };
  await store.putCreateOnly(EPOCH_KEY, canonicalBytes({ ...root, state: 'active', tip, admin: null }));
  const genesis = { schema: 'catalog-genesis/1', scope, epoch: first.epoch, opening: digestRecord(first) };
  await store.putCreateOnly(GENESIS_KEY, canonicalBytes(genesis));
  return store;
}

/** Peak resident and heap memory, sampled every 5 ms while `work` runs. */
async function peakOf(work) {
  global.gc?.();
  const peak = { rssMiB: 0, heapMiB: 0 };
  const sample = () => {
    const { rss, heapUsed } = process.memoryUsage();
    peak.rssMiB = Math.max(peak.rssMiB, rss / 2 ** 20);
    peak.heapMiB = Math.max(peak.heapMiB, heapUsed / 2 ** 20);
  };
  const timer = setInterval(sample, 5);
  try {
    const started = performance.now();
    const result = await work();
    sample();
    return { ...peak, ms: performance.now() - started, result };
  } finally {
    clearInterval(timer);
  }
}

/** A cold read in a process of its own, with gets counted; `walk` sets the batch and the reads in flight. */
async function coldRead(store, scope, walk = {}) {
  let gets = 0;
  const counted = { ...store, get: (key, options) => (gets++, store.get(key, options)) };
  const process = newCatalogProcess(walk.inFlight);
  const read = () => openCatalog({ store: counted, scope }, { process, olderBatch: walk.batch }).read();
  const measured = await peakOf(read);
  return { ...measured, gets };
}

const shown = (label, values) =>
  console.log(
    `${label}: ${Object.entries(values)
      .map(([name, value]) => `${name} ${Math.round(value)}`)
      .join(', ')}`,
  );

test('a fixed volume of large entries: 128 entries of about 512 KiB, 64 MiB in all', T, async () => {
  const scope = freshScope();
  const entries = [firstOpening(scope, 'ep_0v3k8m2q7x1c5b9n4d6f', AT, BY)];
  for (let n = 0; n < 128; n += 1) {
    const create = { ...createPicture(scope, `large/p${n}`, n), title: String(n % 10).repeat(512 * 1024) };
    entries.push(entryAfter(entries.at(-1), [create]));
  }
  const store = await storeOf(scope, entries);
  try {
    const { result, ...measured } = await coldRead(store, scope);
    assert.equal(result.state.seq, entries.length);
    shown('large entries, 64 MiB', measured);
  } finally {
    store.close();
  }
});

/** A journal of `epochs` epochs of `each` entries, every epoch after the first opened in place. */
function shortEpochs(scope, epochs, each) {
  const entries = [firstOpening(scope, newEpochId(), AT, BY)];
  for (let e = 0; e < epochs; e += 1) {
    if (e > 0) {
      const last = entries.at(-1);
      const open = { op: 'epoch.open', previous: last.epoch, last_seq: last.seq, last_entry: digestRecord(last) };
      entries.push(entryAfter(last, [open], newEpochId()));
    }
    for (let n = 1; n < each; n += 1)
      entries.push(entryAfter(entries.at(-1), [createPicture(scope, `e${e}/n${n}`, n)]));
  }
  return entries;
}

test('many short epochs, for each batch and in-flight setting: time and overshoot', T, async () => {
  const scope = freshScope();
  const entries = shortEpochs(scope, 2_000, 5);
  const store = await storeOf(scope, entries);
  try {
    for (const [batch, inFlight] of [
      [16, 8],
      [32, 16],
      [64, 16],
      [64, 32],
    ]) {
      const { result, ...measured } = await coldRead(store, scope, { batch, inFlight });
      assert.equal(result.state.seq, entries.length);
      shown(`2,000 epochs of 5, batch ${batch}, in flight ${inFlight}`, {
        ...measured,
        overshoot: measured.gets - entries.length - 2,
      });
    }
  } finally {
    store.close();
  }
});

test('100,000 single-change entries in one epoch, for each in-flight setting, with peak memory', T, async () => {
  const scope = freshScope();
  const entries = [firstOpening(scope, 'ep_0v3k8m2q7x1c5b9n4d6f', AT, BY)];
  for (let n = 0; n < 100_000; n += 1) entries.push(entryAfter(entries.at(-1), [createPicture(scope, `s/p${n}`, n)]));
  const store = await storeOf(scope, entries);
  try {
    for (const inFlight of [8, 16, 32]) {
      const { result, ...measured } = await coldRead(store, scope, { inFlight });
      assert.equal(result.state.seq, entries.length);
      assert.ok(measured.ms < 60_000, `${measured.ms} ms`);
      shown(`100,000 entries, in flight ${inFlight}`, measured);
    }
  } finally {
    store.close();
  }
});

/** A replay of one picture and `count` entries made by `next`, timed. */
function concentrated(count, next) {
  const scope = freshScope();
  const create = createPicture(scope, 'one/picture', 0);
  const entries = [firstOpening(scope, 'ep_0v3k8m2q7x1c5b9n4d6f', AT, BY)];
  entries.push(entryAfter(entries[0], [create]));
  for (let n = 0; n < count; n += 1) {
    const { changes, id } = next(create.item, n);
    const entry = entryAfter(entries.at(-1), changes);
    if (id) entry.request.id = id;
    entries.push(entry);
  }
  const replay = new Replay(scope);
  const started = performance.now();
  for (const entry of entries) replay.apply(entry);
  const applyMs = performance.now() - started;
  const materialized = performance.now();
  replay.toState();
  return { applyMs, materializeMs: performance.now() - materialized };
}

test('10,000 versions, moves and reuses of one request id on one item', T, () => {
  const version = (n) => ({ sha256: (n % 16).toString(16).repeat(64), ext: 'png', bytes: n + 1, class: 'private' });
  const reused = newRequestId(AT);
  const cases = {
    versions: (item, n) => ({ changes: [{ op: 'version.add', item, expect: { rev: n + 1 }, version: version(n) }] }),
    moves: (item, n) => ({ changes: [{ op: 'item.move', item, expect: { rev: n + 1 }, to: `moves/m${n}` }] }),
    reuses: (item, n) => ({
      id: reused,
      changes: [{ op: 'item.edit', item, expect: { rev: 1 }, set: { title: `${n}` } }],
    }),
  };
  for (const [name, next] of Object.entries(cases)) shown(`10,000 ${name} of one item`, concentrated(10_000, next));
});
