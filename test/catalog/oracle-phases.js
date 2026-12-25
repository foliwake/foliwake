// The work a commit says it begins, held to the contract (docs/contracts/media-catalog.md §3.4) by what the log and the
// clock show: the history oracle judges each read by the deadline of its work, so an engine that names a wrong one must
// not go unseen. Readiness has a budget of its own and comes first; ordinary work ends a commit's budget less its reserve
// after the call began, later only by the time readiness took; the reconciliation begins when ordinary work ran out of
// time or lost as many rounds as it may, never without one of the two, and has the reserve, within the absolute deadline.
import assert from 'node:assert/strict';

import { DEFAULT_BUDGETS } from '../../dist/catalog/journal/clock.js';
import { seenOutcome } from './oracle-history.js';
import { EPOCH_KEY } from './reference-store.js';

/** Timers fire up to this much early, and the engine reads its clock a little before it says what it begins. */
const CLOCK_MS = 5;

const near = (value, expected) => Math.abs(value - expected) <= CLOCK_MS;

/** The rounds the invocation lost to other writers before `at`: root writes refused, or that committed another's. */
function lostRounds(oracle, { invocation, deliveredAt }, at) {
  const writes = oracle.callsOf(invocation, at).filter((call) => call.op === 'putIfMatch' && call.key === EPOCH_KEY);
  return writes.filter((call) => ['precondition_failed', 'ok'].includes(seenOutcome(call, deliveredAt))).length;
}

function checkOrdinary({ name, startedAtMs, budgets }, readiness, ordinary) {
  const spent = readiness === undefined ? 0 : ordinary.atMs - readiness.atMs;
  const least = startedAtMs + budgets.commitMs - budgets.reserveMs;
  assert.ok(ordinary.endsAtMs >= least - CLOCK_MS, `${name}: ordinary work ends before its budget`);
  assert.ok(ordinary.endsAtMs <= least + spent + CLOCK_MS, `${name}: ordinary work ends after its budget`);
}

function checkReconciliation(oracle, outcome, { name, budgets }, ordinary, last) {
  const ranOut = last.atMs >= ordinary.endsAtMs - CLOCK_MS;
  const lost = lostRounds(oracle, outcome, last.at);
  assert.ok(ranOut || lost >= budgets.lostRounds, `${name}: reconciled early, after ${lost} lost rounds`);
  const absolute = ordinary.endsAtMs + budgets.reserveMs;
  const expected = Math.min(last.atMs + budgets.reserveMs, absolute);
  assert.ok(near(last.endsAtMs, expected), `${name}: the reconciliation has another deadline than its reserve`);
}

/** Checks the works of one commit; `startedAtMs` is when it was called, `budgets` what its catalog was given. */
export function checkPhases(oracle, outcome) {
  const { invocation, startedAtMs } = outcome;
  if (startedAtMs === undefined) return;
  const of = { name: invocation, startedAtMs, budgets: { ...DEFAULT_BUDGETS, ...outcome.budgets } };
  const phases = oracle.phases.filter((phase) => phase.invocation === invocation);
  const names = phases.map(({ name }) => name);
  const known = /^(readiness)?,?(ordinary)?,?(reconciliation)?$/;
  assert.match(names.join(','), known, `${invocation}: works in another order`);
  const [readiness, ordinary, last] = ['readiness', 'ordinary', 'reconciliation'].map((name) =>
    phases.find((phase) => phase.name === name),
  );
  if (readiness)
    assert.ok(near(readiness.endsAtMs, readiness.atMs + of.budgets.readinessMs), `${invocation}: readiness`);
  if (ordinary) checkOrdinary(of, readiness, ordinary);
  if (last) checkReconciliation(oracle, outcome, of, ordinary, last);
}
