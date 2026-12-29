// Running and awaiting cache refreshes (contract §8.4), moved from index.ts: runInvalidations runs the
// due refresh rows (each pass under the state lease, never while sleeping), settleInvalidation waits for
// one operation's own rows after its commit. Rows held for an unconfigured cache are reported, not run.
import type { InvalidationRow, OperationState } from './db.js';
import { toldError } from '../observability/hidden-errors.js';
import { messageOf } from './facts.js';
import type { PublisherCore } from './publisher-core.js';
import type { InvalidationRun, InvalidationSettlement } from './publisher-types.js';
import type { Purger } from './purge-types.js';
import type { OperationId } from './records.js';
import type { createRowRunner } from './refresh-rows.js';
import { type StateLock, StateLockedError } from '../shared/state-lock.js';
import { sleep } from '../shared/sleep.js';

// Why pending rows are kept although nothing failed: no cache is configured.
const heldReason = (count: number): string =>
  `${count} cache refresh(es) were recorded for a cache, and no cache is configured now; they are kept and run once the cache is configured again`;

/** The publisher's purger and row runner, and the leases a refresh pass is held under. */
export type InvalidationSteps = Pick<ReturnType<typeof createRowRunner>, 'processRows' | 'recordedWithoutCache'> & {
  activePurger: Purger | null;
  settleDelayMs: number;
  /** Gives the refreshes that name no cache their caches (refresh-queue.ts); every pass does it first. */
  nameWaiting: () => void;
  /** The state lease of the operations (an unbounded run waits for it as they do). */
  lock: StateLock;
  /** The same lease, waited for at most a few seconds per pass. */
  refreshLock: StateLock;
};

/** One pass over the due rows. */
export function passSteps(
  { db, nowMs }: PublisherCore,
  { recordedWithoutCache, processRows, nameWaiting }: InvalidationSteps,
) {
  // Due rows, plus rows recorded while no cache was configured (resolved at
  // once: they never wait for a settle delay).
  function runnableRows(filter: (row: InvalidationRow) => boolean = () => true): InvalidationRow[] {
    const at = nowMs();
    return db.pendingInvalidations().filter((row) => filter(row) && (row.due_at <= at || recordedWithoutCache(row)));
  }

  /** Call it under the state lease. */
  function runDue(filter?: (row: InvalidationRow) => boolean) {
    nameWaiting();
    return processRows(runnableRows(filter));
  }

  return { runDue };
}

type RunSteps = InvalidationSteps & ReturnType<typeof passSteps>;

/** runInvalidations: every due refresh row, once or until nothing is pending. */
export function invalidationRun({ db, nowMs }: PublisherCore, steps: RunSteps) {
  const { runDue, activePurger, lock, refreshLock } = steps;

  // `wait` without `timeoutMs`: until nothing is pending (lease errors throw).
  // With `timeoutMs` (review 2, `operation recover --wait`): bounded; each pass waits at
  // most a few seconds for the lease, a busy lease or database becomes
  // `reason`, and rows still pending at the deadline stay recorded for the
  // next attempt (`timedOut`).
  async function runInvalidations({
    wait = false,
    timeoutMs,
  }: { wait?: boolean; timeoutMs?: number } = {}): Promise<InvalidationRun> {
    let processed = 0;
    let notRequired = 0;
    const bounded = wait && timeoutMs !== undefined;
    const deadline = bounded ? Date.now() + Math.max(0, timeoutMs) : Infinity;
    let reason: string | null = null;
    for (;;) {
      let pending: InvalidationRow[] | null = null;
      let held = 0;
      try {
        // The lease is held per pass, never while sleeping until the next one.
        const pass = await (bounded ? refreshLock : lock).run('cache refresh', () => runDue());
        processed += pass.processed;
        notRequired += pass.notRequired;
        pending = db.pendingInvalidations();
        held = activePurger === null ? pending.length : 0;
        const failed = pending.find((row) => row.last_error);
        reason = held
          ? heldReason(held)
          : failed
            ? `the cache purge failed (${failed.attempts} attempt(s)): ${failed.last_error}`
            : null;
      } catch (error) {
        if (!bounded) throw error;
        reason =
          error instanceof StateLockedError
            ? `the state database is in use by another operation (${messageOf(error) ?? 'state locked'})`
            : `the cache refresh could not run: ${toldError(error)}`;
      }
      // Rows held for an unconfigured cache cannot finish by waiting: report them at once.
      if (pending !== null && (!wait || pending.length === 0 || held === pending.length)) {
        const run: InvalidationRun = { processed, notRequired, held, pending: pending.length };
        if (bounded) {
          run.timedOut = false;
          run.reason = held ? reason : null;
        } else if (held) run.reason = reason;
        return run;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        let count = pending?.length ?? 0;
        if (pending === null) {
          try {
            count = db.pendingInvalidations().length;
          } catch {
            count = -1;
          }
        }
        return {
          processed,
          notRequired,
          held,
          pending: count,
          timedOut: true,
          reason: reason ?? `not finished within ${Math.round((timeoutMs ?? 0) / 1000)} s`,
        };
      }
      const nextDue = pending?.length ? pending[0].due_at - nowMs() : 1000;
      await sleep(Math.max(5, Math.min(1000, nextDue, left)));
    }
  }

  return { runInvalidations };
}

/** settleInvalidation: one operation's refresh rows after its commit, bounded in time. */
export function invalidationSettle({ db, nowMs }: PublisherCore, steps: RunSteps) {
  const { runDue, activePurger, settleDelayMs, refreshLock } = steps;

  // after a commit, wait for this operation's own
  // refresh rows only (not every pending one), bounded in time. The commit has
  // happened: nothing here may throw, failures become `reason`.
  async function settleInvalidation(
    operationId: OperationId,
    { timeoutMs = settleDelayMs + 30000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<InvalidationSettlement> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let reason: string | null = null;
    for (;;) {
      if (signal?.aborted)
        return {
          state: db.loadIntent(operationId)?.state ?? null,
          pending: db.invalidationsFor(operationId).filter((row) => row.state === 'pending').length,
          reason: reason ?? 'not awaited',
        };
      let pending: InvalidationRow[] | null = null;
      try {
        await refreshLock.run('cache refresh', () => runDue((row) => row.operation_id === operationId));
        pending = db.invalidationsFor(operationId).filter((row) => row.state === 'pending');
        const failed = pending.find((row) => row.last_error);
        reason =
          activePurger === null && pending.length
            ? heldReason(pending.length)
            : failed
              ? `the cache purge failed (${failed.attempts} attempt(s)): ${failed.last_error}`
              : null;
      } catch (error) {
        reason =
          error instanceof StateLockedError
            ? `the state database is in use by another operation (${messageOf(error) ?? 'state locked'})`
            : `the cache refresh could not run: ${toldError(error)}`;
      }
      let state: OperationState | null = null;
      try {
        state = db.loadIntent(operationId)?.state ?? null;
      } catch {
        state = null;
      }
      if (pending !== null && pending.length === 0) return { state, pending: 0, reason: null };
      // Held for an unconfigured cache: waiting cannot finish it.
      if (pending !== null && activePurger === null) return { state, pending: pending.length, reason };
      const left = deadline - Date.now();
      if (left <= 0) {
        return {
          state,
          pending: pending?.length ?? 1,
          reason: reason ?? `the final refresh was not finished within ${Math.round(timeoutMs / 1000)} s`,
        };
      }
      const nextDue = pending?.length ? Math.min(...pending.map((row) => row.due_at)) - nowMs() : 1000;
      await sleep(Math.max(5, Math.min(1000, nextDue, left)), signal);
    }
  }

  return { settleInvalidation };
}

/** The refresh runs of one publisher. */
export function invalidationSteps(core: PublisherCore, steps: InvalidationSteps) {
  const { runDue } = passSteps(core, steps);
  const { runInvalidations } = invalidationRun(core, { ...steps, runDue });
  const { settleInvalidation } = invalidationSettle(core, { ...steps, runDue });
  return { runInvalidations, settleInvalidation };
}
