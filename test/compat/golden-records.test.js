// Golden records
// and request traces, frozen on 15d6abd (post R1/R2), before any storage or record code moves into the
// workspace package. Every later R3 PR must reproduce them byte for byte:
//   records-15d6abd.json         every object of the golden sequence: key, content type, size, SHA-256;
//                                the exact text of every JSON record (refs, releases, provenance);
//   request-traces-15d6abd.json  per step: the result, the multiset of exact (op, key) requests, and
//                                the ordered ref requests.
// Regenerate deliberately (and review the diff) with FOLIWAKE_UPDATE_GOLDENS=1.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { GOLDEN_DIR, installDeterministicRandom, runGoldenSequence } from './golden-sequence.js';

const RECORDS = path.join(GOLDEN_DIR, 'records-15d6abd.json');
const TRACES = path.join(GOLDEN_DIR, 'request-traces-15d6abd.json');
const UPDATE = process.env.FOLIWAKE_UPDATE_GOLDENS === '1';

let restore;
let first;
let second;

before(async () => {
  // Warm-up with the real generator: modules that draw random bytes when they are first loaded
  // (including lazily imported ones) are loaded before the deterministic runs, so both runs start
  // from the same state.
  await (await runGoldenSequence()).cleanup();
  restore = installDeterministicRandom();
  first = await runGoldenSequence();
  restore();
  // A second run in the same process with a fresh generator: the sequence itself must be deterministic.
  restore = installDeterministicRandom();
  second = await runGoldenSequence();
  restore();
  restore = null;
  if (UPDATE) {
    await writeFile(RECORDS, `${JSON.stringify({ objects: first.objects, records: first.records }, null, 1)}\n`);
    await writeFile(TRACES, `${JSON.stringify({ steps: first.steps }, null, 1)}\n`);
  }
});

after(async () => {
  restore?.();
  await first?.cleanup();
  await second?.cleanup();
});

test('the golden sequence is deterministic within the harness (two runs, identical output)', () => {
  assert.deepEqual(second.objects, first.objects);
  assert.deepEqual(second.records, first.records);
  assert.deepEqual(second.steps, first.steps);
});

test('every step of the golden sequence succeeded', () => {
  assert.deepEqual(first.steps.map((s) => [s.name, s.result.state]), [
    ['init', 'committed'],
    ['publish', 'committed'],
    ['preview', 'done'],
    ['selected-preview', 'done'],
    ['second-publish', 'committed'],
    ['rollback', 'committed'],
    ['code-prepare', 'done'],
    ['code-promote', 'committed'],
    ['invalidations', 'done'],
  ]);
});

test('records: every object key, content type, size and digest, and every JSON record byte for byte', async () => {
  const golden = JSON.parse(await readFile(RECORDS, 'utf8'));
  assert.deepEqual(Object.keys(first.objects), Object.keys(golden.objects), 'the same object keys');
  assert.deepEqual(first.objects, golden.objects);
  assert.deepEqual(first.records, golden.records);
});

test('request traces: per step, the same exact requests and the same ordered ref requests', async () => {
  const golden = JSON.parse(await readFile(TRACES, 'utf8'));
  assert.deepEqual(first.steps.map((s) => s.name), golden.steps.map((s) => s.name));
  for (const [i, step] of first.steps.entries()) {
    assert.deepEqual(step.result, golden.steps[i].result, `${step.name}: result`);
    assert.deepEqual(step.refSequence, golden.steps[i].refSequence, `${step.name}: ordered ref requests`);
    assert.deepEqual(step.requests, golden.steps[i].requests, `${step.name}: requests`);
  }
});
