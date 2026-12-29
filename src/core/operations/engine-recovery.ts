// The engine's own recovery, as `recover` ran it before core: the publisher
// settles interrupted intents and runs due cache refreshes, the branch manager
// finishes interrupted selections; with a wait, the refreshes still pending are
// awaited until a deadline and those left stay recorded for the next run.
import { StateLockedError } from '../../shared/state-lock.js';
import { refusal } from '../errors.js';
import type { CoreRuntime } from '../runtime.js';
import type { Scrub } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';

export interface CacheRefresh {
  state: 'done' | 'pending';
  processed: number;
  notRequired: number;
  pending: number;
  held: number;
  reason: string | null;
  timeoutMs: number;
}

export interface EngineRecovery {
  /** Interrupted engine operations the publisher settled. */
  interrupted: number;
  /** Interrupted branch selections the branch manager settled. */
  branches: number;
  blockWarnings: Array<{ code: string; block: string; pages: string[]; message: string }>;
  /** Without a wait: the refreshes run right away. With one: also those that came due by its deadline. */
  cacheRefresh: CacheRefresh;
  live: { generation: number; siteRelease: string } | null;
  pendingInvalidations: number;
}

export interface EngineRecoveryOptions {
  waitMs: number | null;
  scrub: Scrub;
  liveWrites?: readonly string[] | undefined;
  /** Runs under the publisher's lock, once `liveWrites` holds and before anything changes. */
  onConfirmed: () => Promise<void>;
}

/** The publisher is done and the branches could not start: part of the work happened, and the answer says so. */
async function recoverBranches(runtime: CoreRuntime, siteId: string): Promise<number> {
  const branches = await runtime.openBranches(siteId);
  try {
    return (await branches.recover()).length;
  } catch (error) {
    if (!(error instanceof StateLockedError)) throw error;
    const message =
      'Recovery did part of its work, then another operation took the site. Look at its state, then run it again.';
    throw refusal('RECOVERY_INCOMPLETE', 'busy', message);
  } finally {
    branches.close();
  }
}

export async function recoverEngine(
  runtime: CoreRuntime,
  siteId: string,
  { waitMs, scrub, liveWrites, onConfirmed }: EngineRecoveryOptions,
): Promise<EngineRecovery> {
  const scrubMessage = messageScrub(scrub);
  const publisher = await runtime.openPublisher(siteId, {});
  try {
    const recovered = await publisher.recover({ liveWrites, onConfirmed });
    const settledBranches = await recoverBranches(runtime, siteId);
    const refresh = waitMs === null ? null : await publisher.runInvalidations({ wait: true, timeoutMs: waitMs });
    const status = await publisher.status();
    // Counts cover the whole run: recover() already ran every due refresh before the wait.
    const pending = refresh ? refresh.pending : status.pendingInvalidations;
    const unfinished = pending !== 0;
    const reason = refresh?.reason ?? (unfinished && !refresh ? 'not awaited' : null);
    return {
      interrupted: recovered.operations.length,
      branches: settledBranches,
      blockWarnings: recovered.operations
        .flatMap((operation) => operation.blockWarnings ?? [])
        .map((warning) => ({
          code: warning.code,
          block: scrub(warning.block),
          pages: warning.pages,
          message: scrubMessage(warning.message),
        })),
      cacheRefresh: {
        state: unfinished ? 'pending' : 'done',
        processed: recovered.invalidations.processed + (refresh?.processed ?? 0),
        notRequired: (recovered.invalidations.notRequired ?? 0) + (refresh?.notRequired ?? 0),
        pending,
        held: refresh ? (refresh.held ?? 0) : (recovered.invalidations.held ?? 0),
        reason: reason === null ? null : scrubMessage(reason),
        timeoutMs: waitMs ?? 0,
      },
      live: status.live && { generation: status.live.generation, siteRelease: status.live.site_release },
      pendingInvalidations: status.pendingInvalidations,
    };
  } finally {
    publisher.close();
  }
}
