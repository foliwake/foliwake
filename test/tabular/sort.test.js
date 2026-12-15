// The external merge sort of `foliwake index build`: the same order for any memory budget, from all entries in
// memory to hundreds of run files merged in more than one pass.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { compareEntries, ExternalSorter } from '../../dist/tabular/external-sort.js';

const T = { timeout: 60_000 };

function entries(count) {
  let seed = 7;
  const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648);
  return Array.from({ length: count }, (_, i) => ({
    key: Uint8Array.from({ length: 1 + (next() % 12) }, () => next() % 4),
    primaryKey: Uint8Array.of(next() % 256, i % 256, (i >> 8) % 256),
    row: Uint8Array.from({ length: 1 + (next() % 40) }, () => next() % 256),
    ordinal: i + 1,
  }));
}

async function sortedWith(input, memoryBytes) {
  const work = await mkdtemp(path.join(os.tmpdir(), 'foliwake-sort-test-'));
  try {
    const sorter = new ExternalSorter(work, memoryBytes);
    for (const entry of input) await sorter.add(entry);
    const out = [];
    for await (const entry of sorter.sorted()) out.push(entry);
    return { out, stats: sorter.stats, files: (await readdir(work)).length };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function sameOrder(a, b) {
  return a.length === b.length && a.every((entry, i) => entry.ordinal === b[i].ordinal);
}

test('every memory budget gives the order of an in-memory sort', T, async () => {
  const input = entries(6000);
  const expected = [...input].sort(compareEntries);
  const inMemory = await sortedWith(input, 64 << 20);
  assert.equal(inMemory.stats.runs, 0);
  assert.ok(sameOrder(inMemory.out, expected), 'in memory');
  const fewRuns = await sortedWith(input, 64 << 10);
  assert.ok(fewRuns.stats.runs > 1 && fewRuns.stats.mergePasses === 1, 'a few runs, one merge');
  assert.ok(sameOrder(fewRuns.out, expected), 'a few runs');
  const manyRuns = await sortedWith(input, 4 << 10);
  assert.ok(manyRuns.stats.runs > 64 && manyRuns.stats.mergePasses > 1, 'more than 64 runs, more than one pass');
  assert.ok(sameOrder(manyRuns.out, expected), 'many runs');
  const bytes = (entry) => [entry.key, entry.primaryKey, entry.row].map((b) => Buffer.from(b).toString('hex')).join();
  assert.ok(
    manyRuns.out.every((entry, i) => bytes(entry) === bytes(expected[i])),
    'entries come back whole',
  );
});
