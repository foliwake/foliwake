// What a person asks to finish, and what the engine says about it. Recovery itself is one call for the whole
// site (core `operations.recover`); the target only decides which answer a place on the screen shows.
// Pure (no React): test/admin-ui/recovery-model.test.js runs it in node.
import type { EngineOperation, EngineStatus } from '../api/recovery-types';
import type { Job } from '../api/types';

/**
 * - `operation`: a recorded operation whose worker is gone;
 * - `cache`: the cache update live still waits for;
 * - `commit`: a commit started by this server whose answer never came. Only the engine records it, so it is found
 *   by when it ran.
 */
export type RecoveryTarget =
  | { kind: 'operation'; id: string }
  | { kind: 'cache' }
  | { kind: 'commit'; id: string; of: 'live' | 'preview'; from: string; to: string };

export const CACHE: RecoveryTarget = { kind: 'cache' };

export const keyOf = (target: RecoveryTarget): string =>
  target.kind === 'cache' ? 'cache' : `${target.kind}:${target.id}`;

/** The commit of a preview or publication job that ended without an answer. */
export const commitOfJob = (job: Pick<Job, 'id' | 'kind' | 'startedAt' | 'finishedAt'>): RecoveryTarget => ({
  kind: 'commit',
  id: job.id,
  of: job.kind === 'publish' ? 'live' : 'preview',
  from: job.startedAt,
  to: job.finishedAt ?? new Date().toISOString(),
});

/** States of a commit that was sent, or was about to be, and has no answer: recovery may still bring it in. */
const OPEN = new Set(['commit_pending', 'commit_unknown']);
const WENT_THROUGH = new Set(['committed', 'invalidation_pending', 'done', 'noop']);

export const isOpen = (operation: EngineOperation): boolean => OPEN.has(operation.state);
export const wentThrough = (operation: EngineOperation): boolean => WENT_THROUGH.has(operation.state);

/** Kinds that never move live: a preview, and the refresh recovery itself queues. */
const NOT_LIVE = new Set(['preview', 'recovery_purge']);

/** The commits recovery may bring live now. */
export const mayGoLive = (status: EngineStatus): EngineOperation[] =>
  status.operations.filter((operation) => isOpen(operation) && !NOT_LIVE.has(operation.kind));

/** The engine's record of a `commit` target: the newest one of its channel made while it ran; null: none is left. */
export function commitOf(
  status: EngineStatus,
  target: Extract<RecoveryTarget, { kind: 'commit' }>,
): EngineOperation | null {
  const from = Date.parse(target.from);
  const to = Date.parse(target.to);
  const found = status.operations.filter((operation) => {
    const at = Date.parse(operation.created_at);
    const ofPreview = operation.kind === 'preview';
    return at >= from && at <= to && ofPreview === (target.of === 'preview') && operation.kind !== 'recovery_purge';
  });
  return found.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0] ?? null;
}
