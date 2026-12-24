// The request budget and its limits (src/inspect/budget.ts, limits.ts): one object holds every limit; each counted
// limit refuses exactly at its value; raised limits need the local operator and stay under their ceilings.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RequestBudget } from '../../dist/inspect/budget.js';
import {
  DEFAULT_LIMITS,
  LOCAL_OPERATOR_CEILINGS,
  RECORD_MAX_CEILING,
  resolveLimits,
} from '../../dist/inspect/limits.js';
import { createFakeClock } from '../helpers/fake-clock.js';

const COUNTERS = {
  records: 'records',
  checks: 'checks',
  localReads: 'records',
  historyRecords: 'records',
  nodes: 'graph-size',
  edges: 'graph-size',
};
const AMOUNTS = {
  recordBytes: 'record-bytes',
  intentRows: 'database',
  intentBytes: 'database',
  outputBytes: 'output-size',
};

for (const [counter, stop] of Object.entries(COUNTERS)) {
  test(`budget: ${counter} is refused exactly at its limit (${stop})`, () => {
    const { clock } = createFakeClock();
    const budget = new RequestBudget({ ...DEFAULT_LIMITS, [counter]: 3 }, clock);
    assert.deepEqual(
      [1, 2, 3, 4].map(() => budget.take(counter)),
      [true, true, true, false],
    );
    assert.equal(budget.used(counter), 3);
    assert.equal(budget.stopOf(counter), stop);
  });
}

for (const [amount, stop] of Object.entries(AMOUNTS)) {
  test(`budget: ${amount} is reserved before it is held, never past its limit (${stop})`, () => {
    const { clock } = createFakeClock();
    const budget = new RequestBudget({ ...DEFAULT_LIMITS, [amount]: 100 }, clock);
    assert.equal(budget.admit(amount, 60), true);
    assert.equal(budget.admit(amount, 41), false);
    assert.equal(budget.admit(amount, 40), true);
    assert.equal(budget.admit(amount, -1), false);
    assert.equal(budget.used(amount), 100);
    assert.equal(budget.stopOf(amount), stop);
  });
}

test('budget: time, the phase share and the database busy timeout come from the same clock and limits', async () => {
  const { clock, advance } = createFakeClock();
  const budget = new RequestBudget({ ...DEFAULT_LIMITS, timeMs: 10_000, databaseBusyMs: 1000 }, clock);
  assert.equal(budget.deadline, 10_000);
  assert.equal(budget.phaseDeadline(DEFAULT_LIMITS.presenceShare), 7000);
  assert.equal(budget.databaseBusyMs(), 1000);
  await advance(9600);
  assert.equal(budget.databaseBusyMs(), 400, 'never past the deadline');
  await advance(1000);
  assert.equal(budget.expired(), true);
  assert.equal(budget.use().timeMs, 10_600, 'an overrun is reported as it is');
});

test('limits: every limit has a default and a ceiling at or above it', () => {
  assert.deepEqual(Object.keys(LOCAL_OPERATOR_CEILINGS).sort(), Object.keys(DEFAULT_LIMITS).sort());
  for (const [name, value] of Object.entries(DEFAULT_LIMITS)) assert.ok(LOCAL_OPERATOR_CEILINGS[name] >= value, name);
  assert.equal(LOCAL_OPERATOR_CEILINGS.concurrency, 8, 'concurrency is never raised');
  assert.equal(LOCAL_OPERATOR_CEILINGS.presenceShare, DEFAULT_LIMITS.presenceShare);
});

test('limits: an HTTP caller always gets the defaults; any named limit needs the local operator', () => {
  assert.deepEqual(resolveLimits({}, { localOperator: false }), DEFAULT_LIMITS);
  assert.throws(() => resolveLimits({ checks: 10 }, { localOperator: false }), { code: 'INSPECT_LIMIT' });
});

test('limits: the local operator may raise up to the ceiling, and never the fixed ones', () => {
  const raised = resolveLimits({ checks: 20_000, timeMs: 30_000 }, { localOperator: true });
  assert.equal(raised.checks, 20_000);
  assert.equal(raised.timeMs, 30_000);
  assert.throws(() => resolveLimits({ checks: 20_001 }, { localOperator: true }), { code: 'INSPECT_LIMIT' });
  assert.throws(() => resolveLimits({ concurrency: 9 }, { localOperator: true }), { code: 'INSPECT_LIMIT' });
  assert.throws(() => resolveLimits({ nope: 1 }, { localOperator: true }), { code: 'INSPECT_LIMIT' });
  assert.throws(() => resolveLimits({ checks: 0 }, { localOperator: true }), { code: 'INSPECT_LIMIT' });
  assert.equal(resolveLimits({ concurrency: 4 }, { localOperator: true }).concurrency, 4, 'lowered');
});

test("limits: the record ceiling is the site's own, never above 32 MiB", () => {
  assert.equal(resolveLimits({}, { localOperator: false, siteRecordMax: 1024 }).recordMaxBytes, 1024);
  assert.equal(resolveLimits({}, { localOperator: false, siteRecordMax: 1e12 }).recordMaxBytes, RECORD_MAX_CEILING);
  const local = { localOperator: true, siteRecordMax: 1024 };
  assert.throws(() => resolveLimits({ recordMaxBytes: 2048 }, local), { code: 'INSPECT_LIMIT' });
});

test('limits: counts are whole numbers; only the presence share is a fraction', () => {
  const local = { localOperator: true };
  for (const name of ['records', 'checks', 'intentRows', 'concurrency', 'timeMs']) {
    assert.throws(() => resolveLimits({ [name]: 1.1 }, local), { code: 'INSPECT_LIMIT' }, name);
  }
  assert.equal(resolveLimits({ presenceShare: 0.5 }, local).presenceShare, 0.5);
});

test('limits: an inherited name is no limit', () => {
  for (const name of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
    assert.throws(() => resolveLimits(JSON.parse(`{"${name}": 42}`), { localOperator: true }), {
      code: 'INSPECT_LIMIT',
    });
  }
});
