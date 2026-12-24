// A cold read of a long journal from a filesystem store (docs/contracts/media-catalog.md §5): the walk with its
// authentication, the application and the materialization are timed apart, with the gets the walk made. The default
// run reads 2,000 and 8,000 entries and checks that four times the entries cost well under sixteen times as much;
// FOLIWAKE_CATALOG_SCALE=1 also reads 100,000 entries within 60 s and prints the times.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { canonicalBytes, digestRecord } from '@foliwake/versioned-repository/canonical';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { EPOCH_KEY, GENESIS_KEY, entryKey } from '../../dist/catalog/index.js';
import { newCatalogProcess, openCatalog } from '../../dist/catalog/journal/catalog.js';
import { firstOpening } from '../../dist/catalog/journal/bootstrap.js';
import { monotonicClock } from '../../dist/catalog/journal/clock.js';
import { newRequestId } from '../../dist/catalog/journal/ids.js';
import { Replay } from '../../dist/catalog/journal/replay.js';
import { Limiter } from '../../dist/catalog/journal/scope.js';
import { walkChain } from '../../dist/catalog/journal/walk.js';
import { BY, createPicture, freshScope } from './journal-helpers.js';

const SCALE = process.env.FOLIWAKE_CATALOG_SCALE === '1';
const T = { timeout: SCALE ? 900_000 : 120_000 };
const EPOCH = 'ep_0v3k8m2q7x1c5b9n4d6f';
const AT = '2026-01-05T09:00:00Z';
const base = mkdtempSync(path.join(os.tmpdir(), 'foliwake-catalog-cold-'));
after(() => rmSync(base, { recursive: true, force: true }));
let roots = 0;

/** A filesystem store holding a journal of `count` pictures after the opening, its root and genesis. */
async function journalOf(count) {
  const scope = freshScope();
  const store = createFilesystemStore({ root: path.join(base, `r${++roots}`) });
  const opening = firstOpening(scope, EPOCH, AT, BY);
  let last = opening;
  await store.putCreateOnly(entryKey(EPOCH, 1), canonicalBytes(opening));
  for (let n = 0; n < count; n += 1) {
    const changes = [createPicture(scope, `scale/p${n}`, n)];
    const request = { id: newRequestId(AT), at: AT, by: BY, payload: digestRecord(changes) };
    const entry = { ...last, seq: last.seq + 1, prev: digestRecord(last), request, changes };
    await store.putCreateOnly(entryKey(EPOCH, entry.seq), canonicalBytes(entry));
    last = entry;
  }
  const ref = { seq: 1, entry: digestRecord(opening) };
  const tip = { seq: last.seq, entry: digestRecord(last) };
  const root = { schema: 'catalog-epoch/2', scope, epoch: EPOCH, previous: null, opening: ref, generation: last.seq };
  await store.putCreateOnly(EPOCH_KEY, canonicalBytes({ ...root, state: 'active', tip, admin: null }));
  const genesis = { schema: 'catalog-genesis/1', scope, epoch: EPOCH, opening: ref.entry };
  await store.putCreateOnly(GENESIS_KEY, canonicalBytes(genesis));
  return { scope, store, root: { ...root, state: 'active', tip, admin: null } };
}

const msSince = (start) => Number(process.hrtime.bigint() - start) / 1e6;

/** The phases of one cold read, timed apart, and the gets the walk made; then the whole read through a catalog. */
async function coldRead({ scope, store, root }) {
  let gets = 0;
  const counted = { ...store, get: (key, options) => (gets++, store.get(key, options)) };
  const context = {
    store: counted,
    scope,
    clock: monotonicClock,
    limiter: new Limiter(16),
    deadline: monotonicClock.now() + 600_000,
  };
  let start = process.hrtime.bigint();
  const chain = await walkChain(context, root);
  const walkMs = msSince(start);
  start = process.hrtime.bigint();
  const replay = new Replay(scope);
  for (const { entry, digest } of chain) replay.apply(entry, digest);
  const applyMs = msSince(start);
  start = process.hrtime.bigint();
  const state = replay.toState();
  const materializeMs = msSince(start);
  start = process.hrtime.bigint();
  const read = await openCatalog({ store, scope }, { process: newCatalogProcess() }).read();
  const readMs = msSince(start);
  assert.equal(read.state.seq, root.tip.seq);
  assert.equal(digestRecord(read.state), digestRecord(state));
  return { entries: chain.length, gets, walkMs, applyMs, materializeMs, readMs };
}

function report(label, times) {
  const shown = Object.entries(times).map(([name, value]) => `${name} ${Math.round(value)}`);
  console.log(`cold read, ${label}: ${shown.join(', ')}`);
}

test('a cold read of four times the entries costs well under sixteen times as much', T, async () => {
  const small = await journalOf(2_000);
  const large = await journalOf(8_000);
  try {
    await coldRead(small);
    const smallTimes = await coldRead(small);
    const largeTimes = await coldRead(large);
    report('2,000', smallTimes);
    report('8,000', largeTimes);
    assert.equal(largeTimes.gets, 8_001, 'one get per entry of the current epoch, no overshoot');
    const ratio = largeTimes.readMs / smallTimes.readMs;
    assert.ok(ratio < 8, `${smallTimes.readMs.toFixed(0)} ms, ${largeTimes.readMs.toFixed(0)} ms: ratio ${ratio}`);
  } finally {
    small.store.close();
    large.store.close();
  }
});

test(
  '100,000 single-change entries are read cold from a filesystem store within 60 s',
  { ...T, skip: !SCALE },
  async () => {
    const journal = await journalOf(100_000);
    try {
      const times = await coldRead(journal);
      report('100,000', { ...times, heapMiB: process.memoryUsage().heapUsed / 2 ** 20 });
      assert.ok(times.readMs < 60_000, `${times.readMs} ms`);
    } finally {
      journal.store.close();
    }
  },
);
