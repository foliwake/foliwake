// Every network request of the plugin goes through `op.fetch` (the engine's approved fetch); approvedFetch adds
// cancellation and deadline checks before, during and after each request and the operation's request budget
// (`op.limits.maxRequests`). Messages never contain URLs, query strings, headers, bodies or tokens.
import type { FetchInit, OperationContext } from 'foliwake/plugin-api';

import { isRecord } from './json.js';
import { SourceFailure } from './source-failure.js';

const budgets = new WeakMap<OperationContext, { used: number }>();

const DEADLINE_FIX = 'Sync fewer documents at once or raise the time limit.';
const BUDGET_FIX = 'Sync fewer documents or images at once, or raise the request limit.';
const RATE_LIMIT_FIX = 'Wait and sync again; sync fewer documents at once.';

/** Requests this plugin already made under `op`. */
export function requestsUsed(op: OperationContext): number {
  return budgets.get(op)?.used ?? 0;
}

const cancelled = () => new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });

/** Throws SOURCE_CANCELLED / SOURCE_LIMIT_EXCEEDED when the operation must stop. */
export function checkOperation(op: OperationContext): void {
  if (op.signal.aborted) throw cancelled();
  if (Date.now() >= op.deadline) {
    const message = 'the operation ran out of time (deadline reached)';
    throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', message, { retryable: true, fix: DEADLINE_FIX });
  }
}

/** Counts one request against the operation's budget; throws when the budget is exhausted. */
function spendRequest(op: OperationContext): void {
  let budget = budgets.get(op);
  if (!budget) {
    budget = { used: 0 };
    budgets.set(op, budget);
  }
  if (budget.used >= op.limits.maxRequests) {
    const message = `the request budget of this operation (${op.limits.maxRequests}) is exhausted`;
    throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', message, { retryable: false, fix: BUDGET_FIX });
  }
  budget.used += 1;
}

/** A promise that rejects on cancellation or at the deadline, and the cleanup that disarms it. */
function stopSignal(op: OperationContext, what: string): { stop: Promise<never>; cleanup: () => void } {
  let cleanup: () => void = () => {};
  const stop = new Promise<never>((_, reject) => {
    const onAbort = () => reject(cancelled());
    const timer = setTimeout(
      () =>
        reject(
          new SourceFailure('SOURCE_LIMIT_EXCEEDED', `${what}: no answer before the operation deadline`, {
            retryable: true,
          }),
        ),
      Math.max(0, op.deadline - Date.now()),
    );
    op.signal.addEventListener('abort', onAbort, { once: true });
    cleanup = () => {
      clearTimeout(timer);
      op.signal.removeEventListener('abort', onAbort);
    };
  });
  return { stop, cleanup };
}

/** The SourceFailure for an exception of the approved fetch itself. */
function fetchFailure(op: OperationContext, error: unknown, what: string): SourceFailure {
  if (error instanceof SourceFailure) return error;
  if (op.signal.aborted) return cancelled();
  // A block of the engine's shared host rate ledger (GAQ-14): code and retryAfterMs pass through unchanged.
  if (isRecord(error) && error.code === 'SOURCE_RATE_LIMITED') {
    const ms = error.retryAfterMs;
    const message = `${what}: a Google rate limit is in force (recorded by this or another Foliwake job); retry later`;
    return new SourceFailure('SOURCE_RATE_LIMITED', message, {
      retryable: true,
      retryAfterMs: typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : null,
      fix: RATE_LIMIT_FIX,
    });
  }
  // The approved fetch's own message is safe by contract, but it is not ours to forward.
  return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the request failed before Google answered`, {
    retryable: true,
  });
}

/**
 * `op.fetch(url, init)` within the operation's budget, deadline and
 * cancellation. `what` names the request for messages ("Drive file metadata").
 */
export async function approvedFetch(
  op: OperationContext,
  url: string,
  init: FetchInit,
  what: string,
): Promise<Response> {
  checkOperation(op);
  spendRequest(op);
  const { stop, cleanup } = stopSignal(op, what);
  try {
    return await Promise.race([op.fetch(url, init), stop]);
  } catch (error) {
    throw fetchFailure(op, error, what);
  } finally {
    cleanup();
  }
}
