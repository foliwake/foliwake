// A publisher operation as the work of a core operation: the publisher opened
// with the operation's link, its result as the outcome (spec, "Результат
// preview и publish"), and its own bounded cache refresh as the delivery.
import { refreshTimeoutMs, settleCommitted } from '../../operations/content-operation.js';
import { committedFact } from '../../operations/delivery.js';
import type { Publisher, PublishResult } from '../../publish/index.js';
import { type OperationResult, operationResult } from '../operation-result.js';
import type { Work, WorkContext } from '../operations/executor.js';
import type { KeptCheckout } from '../runtime.js';
import { engineError } from '../operations/engine-errors.js';
import type { Delivery } from '../operations/schemas.js';
import type { Outcome } from '../operations/table.js';
import { type Scrub, scrubberFor } from '../scrub.js';
import { toldMessage } from '../../observability/hidden-errors.js';
import { messageScrub } from '../message-scrub.js';

const STAGES: ReadonlySet<string> = new Set(['validating', 'preparing-images', 'uploading', 'committing', 'purging']);

const COMMIT_UNKNOWN = { code: 'COMMIT_UNKNOWN', category: 'unavailable', retryable: true, message: 'Whether this operation committed is not known yet; run recovery.' } as const;

/**
 * Engine state to operation state (every PublishResult state maps; see delivery.ts for the facts).
 * The result is the operation result of every long write, also for a refusal (its code and message).
 * `live: false` (a code release prepared, nothing went live): done is success and owes no delivery.
 */
export function outcomeOf(engine: PublishResult, scrub: Scrub, extra: Partial<OperationResult> = {}, live = true): Outcome {
  // Scrubbed by the caller; they are messages, as the engine's own.
  const warnings = extra.warnings ? { warnings: extra.warnings.map((text) => toldMessage(text)) } : {};
  const result = { ...operationResult(engine, { scrub, live }), ...extra, ...warnings };
  if (!live) return engine.state === 'done' || engine.state === 'noop' ? { state: 'succeeded', result } : { state: 'failed', result, error: engineError(engine.code ?? 'PUBLISH_FAILED', result.message ?? 'The publisher did not finish this operation.') };
  switch (committedFact(engine)) {
    case 'commit_unknown':
      return { state: 'unknown', result, error: COMMIT_UNKNOWN };
    case 'not_required':
      return { state: 'succeeded', result, delivery: { state: 'not_required' } };
    case 'refresh_acknowledged':
      return { state: 'succeeded', result, delivery: { state: 'done' } };
    case 'refresh_pending':
      return { state: 'succeeded', result, delivery: { state: 'pending' } };
    case 'not_committed':
      if (engine.state === 'noop') return { state: 'succeeded', result };
      return { state: 'failed', result, error: engineError(engine.code ?? 'PUBLISH_FAILED', result.message ?? 'The publisher did not commit this operation.') };
  }
}

/**
 * This operation's own refresh, bounded. Stopped (the executor closes), it ends between passes: a
 * purge that runs finishes under its lock first, and only then does the publisher close. What is
 * left stays pending, with its reason, for recovery.
 */
async function deliverOf(publisher: Publisher, result: PublishResult, timeoutMs: number, scrub: Scrub, signal: AbortSignal): Promise<Delivery> {
  const { refresh } = await settleCommitted(publisher, result, timeoutMs, signal);
  if (refresh.state === 'done') return { state: 'done' };
  return { state: 'pending', reason: messageScrub(scrub)(refresh.reason ?? 'not finished') };
}

export interface PublisherWorkOptions {
  /** What the caller knows beside the engine's result (a rollback: the live release it replaced). */
  extra?: Partial<OperationResult>;
  /** As in outcomeOf. */
  live?: boolean;
  /** The publisher of a site's first release (its bindings are written, not checked). */
  initialize?: boolean;
  /** The checkout this work has the lock of. */
  checkout?: KeptCheckout;
}

export async function publisherWork(
  work: WorkContext,
  run: (publisher: Publisher) => Promise<PublishResult>,
  options: PublisherWorkOptions = {},
): Promise<Work> {
  const { extra = {}, live = true, initialize = false, checkout } = options;
  const scrub = scrubberFor(work.site.privateValues);
  const publisher = await work.runtime.openPublisher(work.site.id, {
    linkIntent: (db, intent) => work.linkIntent(db, intent.operation_id),
    onProgress: ({ stage }) => STAGES.has(stage) && work.stage(stage),
    ...(initialize ? { initialize } : {}),
    ...(checkout ? { checkout } : {}),
  });
  let kept = false;
  try {
    const result = await run(publisher);
    const outcome = outcomeOf(result, scrub, extra, live);
    if (outcome.delivery?.state !== 'pending') return { outcome };
    kept = true;
    return { outcome, deliver: (signal) => deliverOf(publisher, result, refreshTimeoutMs(work.settings), scrub, signal), close: () => publisher.close() };
  } finally {
    if (!kept) publisher.close();
  }
}
