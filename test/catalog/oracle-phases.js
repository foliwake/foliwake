// The work a commit says it begins, held to the contract (docs/contracts/media-catalog.md §3.4) by what the log and the
// clock show: the history oracle judges each read by the deadline of its work, so an engine that names a wrong
// deadline, or leaves out a work it began, must not go unseen.
//
// Complete: every call belongs to a reported work, and to the one the log says it was part of. A process without a
// state replays the journal first (readiness: one read of the root, no write); a call sent after the end of a work, or
// after the last round it may lose, is not part of it.
// Right: readiness has a budget of its own; ordinary work ends a commit's budget less its reserve after the call began,
// later by the time readiness took, no less and no more; the reconciliation begins when ordinary work ran out of time
// or lost as many rounds as it may, never without one of the two, and has the reserve, within the absolute deadline.
import assert from 'node:assert/strict';

import { DEFAULT_BUDGETS } from '../../dist/catalog/journal/clock.js';
import { bytesSeen, keyOf, parse, phaseOf, seenOutcome } from './oracle-history.js';
import { EPOCH_KEY } from './reference-store.js';

/**
 * How the times are taken. The machine may stand still between any two statements, so no time of the engine is compared
 * with a stamp taken "right after" it. What the engine does in one step with a look at its clock (sending a call,
 * beginning readiness or the reconciliation) has the time of that look (fault-store.js, `clock`). A commit was queued
 * when its call first looked at the clock, and in any case before the call gave its promise back.
 */

/**
 * A wait ends by a timer, which may fire this much before the time it was set for: the one tolerance, for ordinary
 * work that waited until its deadline and went on to the reconciliation. No deadline is given it.
 */
const EARLY_TIMER_MS = 5;
/** Sums of the same times in another order differ by less than this. */
const ROUNDING_MS = 0.001;

const same = (value, expected) => Math.abs(value - expected) <= ROUNDING_MS;
const isRootRead = (call) => call.op === 'get' && call.key === EPOCH_KEY;
const isRootWrite = (call) => call.op === 'putIfMatch' && call.key === EPOCH_KEY;

/** One commit as it is checked: its calls and reported works in order, and the budgets its catalog was given. */
function commitOf(oracle, outcome) {
  const { invocation, deliveredAt, startedAtMs, queuedByMs } = outcome;
  const look = oracle.looks.find((one) => one.invocation === invocation)?.ms;
  const reported = oracle.phases.filter((phase) => phase.invocation === invocation);
  const work = (name) => reported.find((phase) => phase.name === name);
  return {
    name: invocation,
    deliveredAt,
    queued: look === undefined ? { least: startedAtMs, most: queuedByMs } : { least: look, most: look },
    budgets: { ...DEFAULT_BUDGETS, ...outcome.budgets },
    calls: oracle.callsOf(invocation, deliveredAt),
    names: reported.map(({ name }) => name),
    readiness: work('readiness'),
    ordinary: work('ordinary'),
    last: work('reconciliation'),
  };
}

/** Whether a root write certainly lost its round: refused, or it committed the candidate of another request. */
const lostRound = (commit, call) =>
  isRootWrite(call) && ['precondition_failed', 'ok'].includes(seenOutcome(call, commit.deliveredAt));

/** Whether a root write may have lost its round: also one without an answer whose root was read back. */
function mayHaveLost(commit, call) {
  if (lostRound(commit, call)) return true;
  const isBack = (read) => bytesSeen(read, commit.deliveredAt)?.equals(call.bytes) === true;
  return isRootWrite(call) && commit.calls.some((next) => next.invokedAt > call.invokedAt && isBack(next));
}

/**
 * Whether the log shows that the commit replayed the journal before its own work: its first read of the root found one
 * and it went on to read the root's opening (a process with a state reads only what follows it), or found none and the
 * root was read again at once (ordinary work reads genesis then).
 */
function replayedFirst({ calls, deliveredAt }) {
  const [first, ...rest] = calls;
  if (first === undefined || !isRootRead(first)) return false;
  if (seenOutcome(first, deliveredAt) === 'missing') return rest.length > 0 && isRootRead(rest[0]);
  const bytes = bytesSeen(first, deliveredAt);
  if (!bytes) return false;
  const { epoch, opening } = parse(bytes);
  const next = rest.findIndex(isRootRead);
  const work = next < 0 ? rest : rest.slice(0, next);
  return work.some((call) => call.key === keyOf(epoch, opening.seq));
}

/** When ordinary work lost the last round it may: the order of that answer; Infinity when it did not. */
function lastRoundLostAt(commit) {
  const { calls, budgets, ordinary } = commit;
  const mine = calls.filter((call) => call.invokedAt > (ordinary?.at ?? Infinity));
  return mine.filter((call) => lostRound(commit, call))[budgets.lostRounds - 1]?.answeredAt ?? Infinity;
}

/** Every call is part of the work reported last before it, by all the log shows. */
function checkComplete(oracle, commit) {
  const { name, calls, readiness } = commit;
  const lastRound = lastRoundLostAt(commit);
  for (const call of calls) {
    const work = phaseOf(oracle, call);
    const shown = `${name}: ${call.op} ${call.key}`;
    assert.ok(work !== undefined, `${shown} belongs to no reported work`);
    assert.ok(call.hasLook, `${shown} was sent without a look at the clock of its own`);
    const late = call.invokedAtMs - work.endsAtMs;
    assert.ok(late < 0, `${shown} was sent after its reported work, ${work.name}, by ${late.toFixed(3)} ms`);
    const isLate = work.name === 'ordinary' && call.invokedAt > lastRound;
    assert.ok(!isLate, `${shown} follows the last round, but no reconciliation is reported`);
  }
  if (replayedFirst(commit)) assert.ok(readiness, `${name}: replayed the journal first, but reports no readiness`);
}

/** Readiness reads the root once, and writes nothing: more than that is other work. */
function checkReadiness(oracle, { name, calls, budgets, readiness }) {
  assert.ok(same(readiness.endsAtMs, readiness.atMs + budgets.readinessMs), `${name}: readiness has another budget`);
  const mine = calls.filter((call) => phaseOf(oracle, call) === readiness);
  assert.ok(
    mine.every((call) => call.op === 'get'),
    `${name}: a write is reported as readiness`,
  );
  assert.ok(mine.filter(isRootRead).length <= 1, `${name}: a second round is reported as readiness`);
}

/**
 * The time readiness took, as the log shows it: at least from its beginning to the end of its last call; at most to
 * the moment ordinary work was reported (the entries are applied in between).
 */
function readinessSeen(oracle, { calls, readiness, ordinary }) {
  if (readiness === undefined) return { least: 0, most: 0 };
  const mine = calls.filter((call) => phaseOf(oracle, call) === readiness);
  const began = readiness.atMs;
  const done = mine.map((call) => call.doneAtMs).filter((at) => at < ordinary.atMs);
  return { least: Math.max(began, ...done) - began, most: ordinary.atMs - began };
}

function checkOrdinary(oracle, commit) {
  const { name, queued, budgets, ordinary } = commit;
  const { least, most } = readinessSeen(oracle, commit);
  const budget = budgets.commitMs - budgets.reserveMs;
  const earliest = queued.least + budget + least;
  const latest = queued.most + budget + most;
  const shown = `${name}: ordinary work ends`;
  assert.ok(ordinary.endsAtMs >= earliest - ROUNDING_MS, `${shown} before its budget and the time of readiness`);
  assert.ok(ordinary.endsAtMs <= latest + ROUNDING_MS, `${shown} after its budget and the time of readiness`);
}

function checkReconciliation(commit) {
  const { name, calls, budgets, ordinary, last } = commit;
  assert.ok(ordinary, `${name}: a reconciliation is reported without ordinary work`);
  const ranOut = last.atMs >= ordinary.endsAtMs - EARLY_TIMER_MS;
  const lost = calls.filter((call) => call.invokedAt < last.at && mayHaveLost(commit, call)).length;
  assert.ok(ranOut || lost >= budgets.lostRounds, `${name}: reconciled early, after ${lost} lost rounds`);
  const absolute = ordinary.endsAtMs + budgets.reserveMs;
  const expected = Math.min(last.atMs + budgets.reserveMs, absolute);
  assert.ok(same(last.endsAtMs, expected), `${name}: the reconciliation has another deadline than its reserve`);
}

/** Every work begins with a read of the root: whatever it reads or writes, it does over a root it has just read. */
function checkBeginnings(oracle, { name, calls, readiness, ordinary, last }) {
  for (const work of [readiness, ordinary, last]) {
    const first = calls.find((call) => work !== undefined && phaseOf(oracle, call) === work);
    assert.ok(first === undefined || isRootRead(first), `${name}: ${work?.name} did not begin with a read of the root`);
  }
}

/**
 * Checks the works of one commit: it was queued between `startedAtMs`, before the call, and `queuedByMs`, when the call
 * had given its promise back; `budgets` is what its catalog was given.
 */
export function checkPhases(oracle, outcome) {
  if (outcome.startedAtMs === undefined) return;
  const { invocation, startedAtMs, queuedByMs } = outcome;
  assert.ok(queuedByMs >= startedAtMs, `${invocation}: no time it was queued by`);
  const commit = commitOf(oracle, outcome);
  const { least, most } = commit.queued;
  assert.ok(least >= startedAtMs && most <= queuedByMs, `${invocation}: it did not look at its clock as it was queued`);
  const known = /^(readiness)?,?(ordinary)?,?(reconciliation)?$/;
  assert.match(commit.names.join(','), known, `${commit.name}: works in another order`);
  checkComplete(oracle, commit);
  if (commit.readiness) checkReadiness(oracle, commit);
  if (commit.ordinary) checkOrdinary(oracle, commit);
  if (commit.last) checkReconciliation(commit);
  checkBeginnings(oracle, commit);
}
