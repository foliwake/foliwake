// The production clock of the catalog journal (src/catalog/journal/clock.ts). The history oracle gives a catalog a clock
// of its own, so what the engine uses in production is held here to another clock of the process: milliseconds, and
// never backwards. Each reading lies between two readings of the other clock, so a slow machine changes nothing.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { monotonicClock } from '../../dist/catalog/journal/clock.js';
import { newCatalogProcess, openCatalog } from '../../dist/catalog/journal/catalog.js';
import { createMemoryStore } from '../../dist/store/index.js';
import { createPicture, freshScope, request } from './journal-helpers.js';

const T = { timeout: 30_000 };
/** How far the readings of the two clocks may lie apart beyond their order: rounding, with much to spare. */
const SPARE_MS = 5;
const WAIT_MS = 100;

const otherClock = () => Number(process.hrtime.bigint()) / 1e6;

/** Reads the clock between two readings of the other one. */
function bracketed(read) {
  const before = otherClock();
  const at = read();
  return { before, at, after: otherClock() };
}

test('the clock of the journal counts milliseconds', T, async () => {
  const first = bracketed(() => monotonicClock.now());
  await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
  const second = bracketed(() => monotonicClock.now());
  const passed = second.at - first.at;
  assert.ok(passed >= second.before - first.after - SPARE_MS, `${passed} ms is less than passed`);
  assert.ok(passed <= second.after - first.before + SPARE_MS, `${passed} ms is more than passed`);
});

test('the clock of the journal never runs back', () => {
  let last = monotonicClock.now();
  for (let n = 0; n < 10_000; n += 1) {
    const now = monotonicClock.now();
    assert.ok(now >= last, `${now} after ${last}`);
    last = now;
  }
});

test('a catalog given no clock keeps its deadlines by that one', T, async () => {
  const ends = [];
  const internals = { process: newCatalogProcess(), onPhase: (name, endsAt) => ends.push({ name, endsAt }) };
  const scope = freshScope();
  const budgets = { readinessMs: 20_000 };
  const catalog = openCatalog({ store: createMemoryStore(), scope, budgets }, internals);
  const before = monotonicClock.now();
  await catalog.commit(request([createPicture(scope, 'clock/a')]));
  const after = monotonicClock.now();
  const readiness = ends.find(({ name }) => name === 'readiness');
  assert.ok(readiness.endsAt >= before + budgets.readinessMs, 'readiness ends before its budget');
  assert.ok(readiness.endsAt <= after + budgets.readinessMs, 'readiness ends after its budget');
});
