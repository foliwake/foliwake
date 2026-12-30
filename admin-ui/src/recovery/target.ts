// What a person asks to finish, and the engine's record of it. Recovery itself is one call for the whole site
// (core `operations.recover`); the target decides which answer a place on the screen shows. Everything is found by
// its ID, never by when it ran. Pure (no React): test/admin-ui/recovery-model.test.js runs it in node.
import type { EngineOperation, EngineStatus } from '../api/recovery-types';
import type { Job } from '../api/types';

/**
 * - `operation`: a recorded operation that seems to have stopped;
 * - `cache`: the cache update of one live release;
 * - `commit`: a commit started by this server whose answer never came. `operation` is the engine's own operation
 *   (null: this server does not know it), `id` the job or run that started it.
 */
export type RecoveryTarget =
  | { kind: 'operation'; id: string }
  | { kind: 'cache'; release: string; generation: number }
  | { kind: 'commit'; id: string; operation: string | null; of: 'live' | 'preview' };

export type CommitTarget = Extract<RecoveryTarget, { kind: 'commit' }>;
export type CacheTarget = Extract<RecoveryTarget, { kind: 'cache' }>;

export const cacheOf = (live: { release: string; generation: number }): CacheTarget => ({
  kind: 'cache',
  release: live.release,
  generation: live.generation,
});

export const keyOf = (target: RecoveryTarget): string =>
  target.kind === 'cache' ? `cache:${target.release}` : `${target.kind}:${target.id}`;

/** The commit of a preview or publication job that ended without an answer. */
export const commitOfJob = (job: Pick<Job, 'id' | 'kind' | 'result'>): CommitTarget => ({
  kind: 'commit',
  id: job.id,
  operation: job.result?.operationId ?? null,
  of: job.kind === 'publish' ? 'live' : 'preview',
});

/** States of a commit that was sent, or was about to be, and has no answer: recovery may still bring it in. */
const OPEN = new Set(['commit_pending', 'commit_unknown']);
const WENT_THROUGH = new Set(['committed', 'invalidation_pending', 'done', 'noop']);
const REFUSED = new Set(['failed', 'conflict', 'superseded']);

export const isOpen = (operation: EngineOperation): boolean => OPEN.has(operation.state);
export const wentThrough = (operation: EngineOperation): boolean => WENT_THROUGH.has(operation.state);
export const wasRefused = (operation: EngineOperation): boolean => REFUSED.has(operation.state);

/** Kinds that never move live: a preview, and the refresh recovery itself queues. */
const NOT_LIVE = new Set(['preview', 'recovery_purge']);

/** The commits recovery may bring live now. */
export const mayGoLive = (status: EngineStatus): EngineOperation[] =>
  status.operations.filter((operation) => isOpen(operation) && !NOT_LIVE.has(operation.kind));

/** The engine's record of a commit; null: it has none, or this server does not know which it is. */
export const commitOf = (status: EngineStatus, target: CommitTarget): EngineOperation | null =>
  status.operations.find((operation) => operation.operation_id === target.operation) ?? null;
