// Measurements of cold reads (docs/contracts/media-catalog.md §5), run with FOLIWAKE_CATALOG_SCALE=1 and skipped
// otherwise. Each cold read runs in a fresh process of its own (journal-measure-child.mjs), the fixture written and
// closed first, and reports the kernel's high-water mark of resident memory before and after the read: a fixed volume
// of large entries; many short epochs, with the gets the walk made beyond the chain (its speculative overshoot), for
// each batch and in-flight setting; 100,000 entries for each in-flight setting; and, in this process, the replay of
// 10,000 versions, moves and reuses of one request id on one item. Only the budgets of the contract are asserted.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { EPOCH_KEY, GENESIS_KEY, entryKey } from '../../dist/catalog/index.js';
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

/** A journal written straight into a filesystem store, then closed: its folder. */
async function storeOf(scope, entries) {
  const folder = path.join(base, `r${++roots}`);
  const store = createFilesystemStore({ root: folder });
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
  store.close();
  return folder;
}

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'journal-measure-child.mjs');

/**
 * A cold read of `root` in a fresh process (journal-measure-child.mjs): its time, its gets, and the kernel's
 * high-water mark of resident memory before and after the read, the fixture kept out of the measured process. The
 * folder was just written, so the OS file cache is warm.
 */
function coldRead(root, scope, walk = {}) {
  const args = [CHILD, root, JSON.stringify(scope), String(walk.batch ?? '-'), String(walk.inFlight ?? '-')];
  const run = spawnSync(process.execPath, ['--no-warnings', ...args], { encoding: 'utf8', timeout: 600_000 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split('\n').at(-1));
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
  const root = await storeOf(scope, entries);
  const measured = coldRead(root, scope);
  assert.equal(measured.seq, entries.length);
  shown('large entries, 64 MiB', measured);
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
  const root = await storeOf(scope, entries);
  for (const [batch, inFlight] of [
    [16, 8],
    [32, 16],
    [64, 16],
    [64, 32],
  ]) {
    const measured = coldRead(root, scope, { batch, inFlight });
    assert.equal(measured.seq, entries.length);
    const overshoot = measured.gets - entries.length - 2;
    shown(`2,000 epochs of 5, batch ${batch}, in flight ${inFlight}`, { ...measured, overshoot });
  }
});

test('100,000 single-change entries in one epoch, for each in-flight setting, with peak memory', T, async () => {
  const scope = freshScope();
  const entries = [firstOpening(scope, 'ep_0v3k8m2q7x1c5b9n4d6f', AT, BY)];
  for (let n = 0; n < 100_000; n += 1) entries.push(entryAfter(entries.at(-1), [createPicture(scope, `s/p${n}`, n)]));
  const root = await storeOf(scope, entries);
  entries.length = 0;
  for (const inFlight of [8, 16, 32]) {
    const measured = coldRead(root, scope, { inFlight });
    assert.equal(measured.seq, 100_001);
    assert.ok(measured.ms < 60_000, `${measured.ms} ms`);
    shown(`100,000 entries, in flight ${inFlight}`, measured);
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
