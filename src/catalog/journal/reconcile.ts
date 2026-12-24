// The final reconciliation of a commit (docs/contracts/media-catalog.md §3.4): read-only, while the call still holds
// the scope's queue, until its own deadline (the reserve, never past the absolute deadline). It reads the root, brings
// the state to its tip, looks the caller's id up, and reads the keys of the call's unresolved attempts. A record found
// on the way is the answer; otherwise CATALOG_BUSY says whether this call may itself have submitted the request.
import { CatalogError } from '../errors.js';
import { adoptionProblem, carriesRequest } from './candidate.js';
import { type CommitAnswer, answerOf } from './answers.js';
import type { Invocation } from './commit.js';
import { Halt, evidence, storeUnsupported, unknownRead } from './halt.js';
import { getWithin } from './io.js';
import { observeAbsent, observeRoot, syncTo } from './reader.js';
import type { ObservedRoot } from './scope.js';
import type { Replay } from './replay.js';
import { classify, entryCheck } from './stored.js';
import type { RootRecord } from './types.js';

/** The answer of a commit that reached no definite result: what this call may have done, and a pending entry. */
function busy(invocation: Invocation, pending: number | null = null): CatalogError {
  const submitted = invocation.attempts.submitted();
  const details = pending === null ? { submitted } : { submitted, pending };
  const message = 'The catalog gave no definite answer in time. Ask for the status of the request, or send it again.';
  return new CatalogError('CATALOG_BUSY', message, details);
}

/**
 * The keys of the unresolved attempts, read once each: other bytes there resolve an attempt; a candidate of the
 * caller's request at `tip + 1` is pending; a candidate there that cannot be adopted is evidence.
 */
async function pendingOf(invocation: Invocation, replay: Replay, root: RootRecord, until: number) {
  const { store, clock, scope } = invocation.context;
  let pending: number | null = null;
  for (const [key, { epoch, seq, digests }] of invocation.attempts.unresolved()) {
    const found = classify(await getWithin(store, clock, until, key), key, entryCheck(scope, epoch, seq));
    if (found.kind === 'unknown') throw unknownRead(found.reason);
    if (found.kind === 'unsupported') throw storeUnsupported(found.reason);
    if (found.kind === 'missing' || seq !== root.tip.seq + 1 || epoch !== root.epoch) continue;
    if (found.kind === 'damaged') throw evidence(found.reason);
    if (!digests.has(found.digest)) invocation.attempts.otherBytesAt(epoch, seq, found.digest);
    const problem = adoptionProblem(replay, root, found.value);
    if (problem !== null) throw evidence(`${key} holds a candidate that cannot be adopted: ${problem}`);
    if (carriesRequest(found.value, invocation.admitted)) pending = seq;
  }
  return pending;
}

/**
 * The root to reconcile against, read-only: a missing root goes through the table of a store without one (evidence
 * halts; a root confirmed on the second read is followed); null when the store has no journal yet, or a bootstrap
 * that stopped before its founding root.
 */
async function rootToReconcile(invocation: Invocation, until: number): Promise<ObservedRoot | null> {
  const seen = await observeRoot(invocation.context, until);
  if (seen.kind === 'root') return seen.root;
  const absent = await observeAbsent(invocation.context, until);
  return absent.kind === 'present' ? absent.root : null;
}

/** The rows of the reconciliation table in order; an unknown read or the end of the reserve is CATALOG_BUSY. */
async function rows(invocation: Invocation, until: number): Promise<CommitAnswer> {
  const known = invocation.knownAnswer();
  if (known !== null) return known;
  const { context } = invocation;
  const root = await rootToReconcile(invocation, until);
  if (root === null) throw busy(invocation);
  const replay = await syncTo(context, root, until);
  const answer = answerOf(replay, invocation.admitted);
  if (answer !== null) return answer;
  throw busy(invocation, await pendingOf(invocation, replay, root.root, until));
}

export async function reconcile(invocation: Invocation): Promise<CommitAnswer> {
  const { clock, budgets } = invocation.context;
  const until = Math.min(clock.now() + budgets.reserveMs, invocation.deadlines.absolute);
  try {
    return await rows(invocation, until);
  } catch (error) {
    if (error instanceof Halt && error.kind === 'unknown') throw busy(invocation);
    throw error;
  }
}
