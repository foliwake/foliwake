// One sync of a source at a time (SyncOptions.waitForRunning; the CLI and the admin set it).
//
// Two overlapping syncs of one source are safe for the selection (compare-and-set), but each
// reads the whole upstream, and once a CLI and an admin sync of the same source
// overlapped before an attempt failed with a removed temporary folder. With waitForRunning, the
// acceptance itself checks, under the SAME state lease that reserves the attempt (beginAttempt),
// that no other attempt of the source is running in any live process. If one is, nothing is
// reserved and the sync tries again later; it never proceeds alongside it. A crashed runner's row
// does not count (the accept marks it interrupted). Waiting ends with the job's own time limit
// (`timeout`: the sync did not start) or its cancellation.
import type { DatabaseSync } from 'node:sqlite';

import { runnerGone } from './attempts.js';

const POLL_MS = 250;

/** Returned by an accept step that found the source busy (nothing reserved). */
export const BUSY = Object.freeze({ busy: true as const });

/** Whether another attempt of the source really runs now, in any process (call under the state lease). */
export function sourceBusy(db: DatabaseSync, site: string, source: string): boolean {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'source_attempts'").get()) return false;
  const rows = db.prepare("SELECT sequence, pid, host, proc_start FROM source_attempts WHERE site = ? AND source = ? AND status = 'running'").all(site, source) as Array<Record<string, unknown>>;
  return rows.some((row) => typeof row.sequence === 'number' && !runnerGone(row, site, source, row.sequence));
}

/** Runs `accept` until it does not answer BUSY; `ended` when the wait was cancelled or ran out of time first. */
export async function acceptInTurn<T>(accept: () => Promise<T | typeof BUSY>, { signal, maxMs, pollMs = POLL_MS }: { signal?: AbortSignal; maxMs: number; pollMs?: number }): Promise<{ accepted: T } | { ended: 'cancelled' | 'timeout' }> {
  const until = Date.now() + maxMs;
  for (;;) {
    const answer = await accept();
    if (answer !== BUSY) return { accepted: answer as T };
    // Only a waiting sync ends here; an accepted one handles cancellation and its time limit as before.
    if (signal?.aborted) return { ended: 'cancelled' };
    if (Date.now() >= until) return { ended: 'timeout' };
    await pause(Math.min(pollMs, Math.max(0, until - Date.now())), signal);
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
