// What recovery finds for an operation whose worker is gone. It never runs the
// operation again: it reads what the engine recorded through the operation's
// links, after the publisher's own recovery settled its intents.
import type { DatabaseSync } from 'node:sqlite';

import { COMMITTED_STATES, acceptance } from '../../publish/intent-lifecycle.js';
import { safeReport } from '../redirect-report.js';
import type { PublishIntent } from '../../publish/db.js';
import type { IntentFacts } from '../../publish/intent-facts.js';
import { attemptSelected } from '../../sources/selection-evidence.js';
import { readSelection } from '../../sources/snapshots.js';
import type { Site } from '../../sites/config.js';
import type { Scrub } from '../scrub.js';
import { messageScrub } from '../message-scrub.js';
import { type ResolveBranch, branchVerdict, isBranchWork } from './branch-verdict.js';
import { engineError } from './engine-errors.js';
import { storageError } from '../sites/storage/errors.js';
import type { OperationResult } from '../operation-result.js';
import { previewOutcome } from './release-one.js';
import type { Delivery, OperationKind, Step } from './schemas.js';
import type { LinkKind, Outcome } from './table.js';

const INCOMPLETE = { code: 'SYNC_INCOMPLETE', category: 'internal', retryable: true, message: 'The sync stopped before some of its sources started; they were not synced, and recovery does not start them.' } as const;

const NOT_STARTED: Outcome = { state: 'failed', error: { code: 'NOT_STARTED', category: 'internal', retryable: true, message: 'The operation stopped before it changed anything.' } };

const DEPLOY_INTERRUPTED = { code: 'DEPLOY_INTERRUPTED', category: 'internal', retryable: true, message: 'The deploy stopped before it answered. Run it again with the same commit and sequence: if it released already it answers ALREADY_LIVE, otherwise it prepares and checks again. `site status` shows what is live and in preview.' } as const;

const RESET_INTERRUPTED = { code: 'RESET_STORAGE_INTERRUPTED', category: 'internal', retryable: true, message: 'The storage reset stopped before it ended (its process is gone). Run `site reset-storage` again: it goes on from the step it reached; nothing done before it is repeated.' } as const;

/**
 * A `site.move-storage` whose process is gone: it is not run again. Its move row says where a resume goes
 * on (recovery marks it failed); the step that was running failed.
 */
export function moveInterrupted(steps: readonly Step[] | undefined): Outcome {
  const after = (steps ?? []).map((step) => (step.state === 'running' ? { ...step, state: 'failed' as const } : step));
  return { state: 'failed', error: storageError('STORAGE_MOVE_INTERRUPTED'), steps: after };
}

/**
 * A storage move's cancel or the removal of its old copy whose process is gone: not run again. The move row
 * still says it is cancelled or removed; asked for again, it goes on where it was.
 */
export function sideInterrupted(
  steps: readonly Step[] | undefined,
  code: 'STORAGE_CANCEL_INTERRUPTED' | 'STORAGE_REMOVE_INTERRUPTED',
): Outcome {
  const after = (steps ?? []).map((step) => (step.state === 'running' ? { ...step, state: 'failed' as const } : step));
  return { state: 'failed', error: storageError(code), steps: after };
}

/** A `site.reset-storage` whose process is gone: it is not run again; its progress record says where the next run goes on. */
export function resetInterrupted(steps: readonly Step[] | undefined): Outcome {
  const after = (steps ?? []).map((step) => (step.state === 'running' ? { ...step, state: 'failed' as const } : step));
  return { state: 'failed', error: RESET_INTERRUPTED, steps: after };
}

/**
 * A `code.deploy` whose process is gone: what its steps did is in the engine's own records (live, preview,
 * the publisher's intents, which recovery settles); the deploy is not run again. The step that was running failed.
 */
export function deployInterrupted(steps: readonly Step[] | undefined): Outcome {
  const after = (steps ?? []).map((step) => (step.state === 'running' ? { ...step, state: 'failed' as const } : step));
  return { state: 'failed', error: DEPLOY_INTERRUPTED, steps: after };
}

/** The cache refresh an intent's durable state proves (never more than it proves). */
export function intentDelivery(intent: IntentFacts): Delivery | undefined {
  if (intent.state === 'committed' || intent.state === 'invalidation_pending') return { state: 'pending', reason: 'the cache refresh is not finished; recovery retries it' };
  if (intent.state !== 'done' || intent.channel !== 'live') return undefined;
  return intent.invalidation?.state === 'not_required' ? { state: 'not_required' } : { state: 'done' };
}

const WARNINGS_NOT_KEPT =
  'Recovery settled this preview. What its pages warned of when they were built was not kept: `page check` tells it.';

/** What the result cannot say any more: the warnings of the pages a preview was built from. */
function lostWarnings({ channel, state, snapshot }: PublishIntent): string[] {
  const landed = state === 'committed' || state === 'invalidation_pending' || state === 'done';
  return landed && channel === 'preview' && snapshot && snapshot.length > 0 ? [WARNINGS_NOT_KEPT] : [];
}

/** The pages an operation that landed leaves out of their languages, as its result has them; nothing without any. */
function leftOutOf({ language_report: report, state }: PublishIntent): Pick<OperationResult, 'leftOutLanguages'> {
  return report && COMMITTED_STATES.has(state) ? { leftOutLanguages: report } : {};
}

/** A publisher intent as an outcome; the result is what the intent proves about the commit. */
export function intentOutcome(intent: PublishIntent, scrub: Scrub): Outcome {
  const delivery = intentDelivery(intent);
  // The operation result as far as the intent proves it (messages and diagnostics of the run are gone).
  const result: OperationResult = {
    ...acceptance(intent),
    ...(intent.redirect_report ? { redirects: safeReport(intent.redirect_report, scrub) } : {}),
    ...(intent.sitemap_report && COMMITTED_STATES.has(intent.state) ? { sitemap: intent.sitemap_report } : {}),
    ...leftOutOf(intent),
    operationId: intent.operation_id,
    state: intent.state,
    code: intent.error_code ?? null,
    message: intent.message == null ? null : messageScrub(scrub)(intent.message),
    siteRelease: intent.target?.site_release ?? null,
    generation: intent.target?.generation ?? null,
    // A preparation has no target: what it prepared is on the intent itself.
    codeRelease: intent.target?.code_release ?? intent.code_release ?? null,
    sourceRevision: intent.source_revision ? scrub(intent.source_revision) : null,
    previousSiteRelease: intent.base?.site_release ?? null,
    diagnostics: [],
    warnings: lostWarnings(intent),
    delivery: delivery && delivery.state !== 'failed' && delivery.state !== 'unknown' ? { state: delivery.state, reason: delivery.reason ?? null } : null,
  };
  switch (intent.state) {
    case 'committed':
    case 'invalidation_pending':
    case 'done':
      return { state: 'succeeded', result, ...(delivery ? { delivery } : {}) };
    case 'noop':
      return { state: 'succeeded', result };
    case 'failed':
    case 'conflict':
    case 'superseded':
      return {
        state: 'failed',
        result,
        error: engineError(intent.error_code ?? 'PUBLISH_FAILED', result.message ?? intent.state),
      };
    default:
      // The publisher's recovery could not decide (its store did not answer): ask again later.
      return { state: 'unknown', result, error: { code: 'COMMIT_UNKNOWN', category: 'unavailable', retryable: true, message: 'Whether this operation committed is not known yet; run recovery again.' } };
  }
}

interface AttemptRow {
  status: string;
  code: string | null;
}

function attemptRow(db: DatabaseSync, site: string, source: string, sequence: number): AttemptRow | null {
  const row = db.prepare('SELECT status, code FROM source_attempts WHERE site = ? AND source = ? AND sequence = ?').get(site, source, sequence);
  return row ? { status: String(row.status), code: typeof row.code === 'string' ? row.code : null } : null;
}

/**
 * One source attempt: selected when its row says so, or when the selection evidence does
 * (selection-evidence.ts), also for a row left `running`, interrupted, or failed by an error after the selection.
 */
async function attemptOutcome(db: DatabaseSync, settings: Site, ref: string): Promise<{ source: string; ok: boolean; code: string | null }> {
  const at = ref.lastIndexOf('#');
  const source = ref.slice(0, at);
  const sequence = Number(ref.slice(at + 1));
  const row = attemptRow(db, settings.id, source, sequence);
  if (row?.status === 'selected' || row?.status === 'unchanged') return { source, ok: true, code: null };
  // The evidence wins over a recorded failure: an error after the selection (the outcome's own write) does not undo it.
  if (await attemptSelected(db, settings, source, sequence)) return { source, ok: true, code: null };
  if (row && row.status !== 'running' && row.code !== 'SOURCE_SYNC_INTERRUPTED') return { source, ok: false, code: row.code };
  const selection = await readSelection(settings, source);
  return { source, ok: false, code: selection && selection.sequence > sequence ? 'SOURCE_SUPERSEDED' : 'SOURCE_SYNC_INTERRUPTED' };
}

export interface VerdictInput {
  /** The kind of the operation. */
  kind: OperationKind;
  links: ReadonlyArray<{ kind: LinkKind; ref: string }>;
  /** The engine's state database (intents, source attempts). */
  db: DatabaseSync;
  loadIntent: (id: string) => PublishIntent | null;
  settings: Site;
  scrub: Scrub;
  /** The steps the operation stored (a sync: every source it meant to run, before the first one started). */
  steps?: readonly Step[] | undefined;
  /** For a branch deletion, which leaves no intent: the branch as it is now. */
  resolveBranch: ResolveBranch;
}

export async function verdict(input: VerdictInput): Promise<Outcome> {
  const { kind, links, db, loadIntent, settings, scrub, steps, resolveBranch } = input;
  if (links.length === 0) return NOT_STARTED;
  if (isBranchWork(links) || steps?.some((step) => step.name === 'prepare')) return branchVerdict({ links, db, loadIntent, scrub, steps, resolveBranch });
  const intents = links.filter((link) => link.kind === 'intent').map((link) => loadIntent(link.ref));
  if (intents.length > 0) {
    // The last intent decides: an operation makes one, a retry inside it a newer one.
    const last = intents.at(-1);
    const ofPreview = kind === 'preview' ? previewOutcome(intents, (intent) => intentOutcome(intent, scrub)) : null;
    if (ofPreview) return ofPreview;
    return last ? intentOutcome(last, scrub) : NOT_STARTED;
  }
  const attempts = await Promise.all(links.filter((link) => link.kind === 'attempt').map((link) => attemptOutcome(db, settings, link.ref)));
  const decided = new Map(attempts.map((attempt) => [`sync ${attempt.source}`, attempt]));
  // The steps stored before the first source started name every source the sync meant to run; one
  // without an attempt never started, and recovery does not start it.
  const planned = steps ?? attempts.map((attempt) => ({ name: `sync ${attempt.source}`, state: 'pending' as const }));
  const after: Step[] = planned.map((step) => {
    const attempt = decided.get(step.name);
    if (attempt) return { name: step.name, state: attempt.ok ? 'succeeded' : attempt.code === 'SOURCE_CANCELLED' ? 'cancelled' : 'failed' };
    // Without an attempt: a disabled source (skipped) or one stopped by a cancel request keep what was
    // stored; any other never started.
    return step.state === 'skipped' || step.state === 'cancelled' ? step : { name: step.name, state: 'failed' };
  });
  const failed = attempts.find((attempt) => !attempt.ok && attempt.code !== 'SOURCE_CANCELLED');
  // No result: what the sync read is not kept; the steps say which source got where.
  if (failed) return { state: 'failed', error: engineError(failed.code ?? 'SOURCE_SYNC_FAILED', 'The sync stopped; its outcome was read from the state of its sources.'), steps: after };
  if (after.some((step, index) => step.state === 'failed' && !decided.has(planned[index].name))) return { state: 'failed', error: INCOMPLETE, steps: after };
  if (after.some((step) => step.state === 'cancelled')) return { state: 'cancelled', steps: after };
  return { state: 'succeeded', steps: after };
}
