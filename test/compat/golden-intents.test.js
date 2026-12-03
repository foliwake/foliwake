// Safety test: before publish/index.ts was cut into modules, the
// publisher's own side of the golden sequence is frozen too, next to the store side
// (golden-records.test.js):
//   intents-5d0c6cc.json  per step: the hooks and progress events in emitted order (hook name, intent kind
//                         and state; progress kind, stage, pages and the names of its extra fields), the
//                         intent history (state transitions with notes) and the refresh rows (phase,
//                         target, state, due time); then the purge log. Plus a whole-site migration.
// The clock and random bytes are fixed as in golden-sequence.js, so values are compared as they are.
// Regenerate deliberately (and review the diff) with FOLIWAKE_UPDATE_GOLDENS=1.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { GOLDEN_DIR, installDeterministicRandom, runGoldenSequence } from './golden-sequence.js';

const INTENTS = path.join(GOLDEN_DIR, 'intents-5d0c6cc.json');
const UPDATE = process.env.FOLIWAKE_UPDATE_GOLDENS === '1';

let restore;
let first;
let second;

async function deterministicRun() {
  restore = installDeterministicRandom();
  try {
    return await runGoldenSequence({ observe: true });
  } finally {
    restore();
    restore = null;
  }
}

before(async () => {
  // Warm-up with the real generator (see golden-records.test.js), then two deterministic runs.
  await (await runGoldenSequence({ observe: true })).cleanup();
  first = await deterministicRun();
  second = await deterministicRun();
  if (UPDATE) await writeFile(INTENTS, `${JSON.stringify(first.observed, null, 1)}\n`);
});

after(async () => {
  restore?.();
  await first?.cleanup();
  await second?.cleanup();
});

test('the observed sequence is deterministic within the harness (two runs, identical output)', () => {
  assert.deepEqual(second.observed, first.observed);
});

test('every observed step succeeded, the migration included', () => {
  const states = first.observed.steps.map((step) => [step.name, step.state]);
  assert.deepEqual(states.slice(-3), [
    ['migration-code', 'done'],
    ['migration-prepare', 'done'],
    ['migration-commit', 'committed'],
  ]);
});

test('hooks and progress events: the same, in the same order, per step', async () => {
  const golden = JSON.parse(await readFile(INTENTS, 'utf8'));
  const events = (observed) => observed.steps.map((step) => ({ name: step.name, events: step.events }));
  assert.deepEqual(events(first.observed), events(golden));
});

test('intent history, refresh rows and the purge log: the same rows', async () => {
  const golden = JSON.parse(await readFile(INTENTS, 'utf8'));
  for (const [i, step] of first.observed.steps.entries()) {
    assert.deepEqual(step.history, golden.steps[i].history, `${step.name}: history`);
    assert.deepEqual(step.invalidations, golden.steps[i].invalidations, `${step.name}: refresh rows`);
  }
  assert.deepEqual(first.observed.purgeLog, golden.purgeLog);
});
