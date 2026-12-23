// Time budgets of the catalog journal (docs/contracts/media-catalog.md §3.4): a monotonic clock that bounds work and
// never decides what is committed, the deadlines of one commit, and the backoff between its retries.
import { performance } from 'node:perf_hooks';

/** A monotonic clock in milliseconds. */
export interface Clock {
  now(): number;
}

export const monotonicClock: Clock = { now: () => performance.now() };

/** The budgets of the journal, in milliseconds and counts; each has the default of the contract. */
export interface Budgets {
  /** From the moment a commit is queued to its absolute deadline. */
  commitMs: number;
  /** The end of the budget kept for the final reconciliation. */
  reserveMs: number;
  /** A cold replay before a commit, a read or a status can start; outside the commit's own budget. */
  readinessMs: number;
  /** How many rounds a commit may lose to other writers before it reconciles. */
  lostRounds: number;
  /** How often one operation is sent again beyond the store adapter's own attempts. */
  retries: number;
  /** The first and the largest backoff between retries (full jitter, doubling). */
  backoffMs: number;
  backoffMaxMs: number;
}

export const DEFAULT_BUDGETS: Readonly<Budgets> = Object.freeze({
  commitMs: 30_000,
  reserveMs: 3_000,
  readinessMs: 120_000,
  lostRounds: 100,
  retries: 3,
  backoffMs: 50,
  backoffMaxMs: 2_000,
});

/** The deadlines of one commit: `ordinary` work stops at it, and the reserve after it is for reconciliation. */
export interface CommitDeadlines {
  absolute: number;
  ordinary: number;
}

export function commitDeadlines(queuedAt: number, budgets: Budgets): CommitDeadlines {
  const absolute = queuedAt + budgets.commitMs;
  return { absolute, ordinary: absolute - budgets.reserveMs };
}

/** The wait before retry number `attempt` (0 first): full jitter over a doubling ceiling. */
export function backoffDelay(attempt: number, budgets: Budgets, random: () => number = Math.random): number {
  const ceiling = Math.min(budgets.backoffMaxMs, budgets.backoffMs * 2 ** Math.min(attempt, 30));
  return Math.floor(random() * ceiling);
}

/** Waits `ms`, but never past `deadline`: false when the deadline came first. */
export async function sleepWithin(clock: Clock, deadline: number, ms: number): Promise<boolean> {
  const remaining = deadline - clock.now();
  const wait = Math.min(ms, Math.max(0, remaining));
  await new Promise((resolve) => setTimeout(resolve, wait));
  return ms < remaining;
}
