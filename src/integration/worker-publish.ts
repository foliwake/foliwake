// The publish-reviewed command of the integration worker, moved from worker.ts: the pins come
// from the stored review record and target only; the gate and the re-confirm verdict run at start and again in the
// publisher's precommit check, which writes the command → intent association before the CAS; then the bounded
// cache refresh wait.
import type { ContentOperationOutcome } from '../operations/content-operation.js';
import { committedFact, isCommitted } from '../operations/delivery.js';
import type { ObjectWarning, PrecommitCheck, PublishResult } from '../publish/index.js';
import { phase } from '../observability/timings.js';
import { FreshnessError, RelatedNotVerifiable } from './freshness.js';
import { readChannel } from './release.js';
import type { CommandRow } from './store.js';
import type { ConnectionRuntime } from './worker.js';
import { type ReviewSteps, liveVerdict } from './worker-review.js';
import {
  type CommandSteps,
  type OperationSteps,
  type WorkerClock,
  AlreadyPublished,
  COMMITTED,
  CommandFailure,
  RETRY_MS,
} from './worker-steps.js';

/** What the publish-reviewed steps read from the worker. */
export type PublishCore = WorkerClock &
  Pick<CommandSteps, 'set' | 'deferReconcile'> &
  Pick<OperationSteps, 'checkDeadline' | 'associating' | 'settledOperation'> &
  Pick<ReviewSteps, 'reviewOf' | 'alreadyPublished' | 'gate'> & { refreshTimeoutMs: number | undefined };

export function publishSteps(core: PublishCore) {
  const finishCommitted = finishCommittedStep(core);
  const publishOutcome = publishOutcomeStep({ ...core, finishCommitted });
  const reconcilePublish = reconcilePublishStep({ ...core, finishCommitted });
  const runPublish = runPublishStep({ ...core, publishOutcome, reconcilePublish });
  return { runPublish };
}

type RunPublishCore = PublishCore & {
  publishOutcome: ReturnType<typeof publishOutcomeStep>;
  reconcilePublish: ReturnType<typeof reconcilePublishStep>;
};

function runPublishStep(core: RunPublishCore) {
  const { at, set, checkDeadline, associating, reviewOf, alreadyPublished, gate, publishOutcome, reconcilePublish } =
    core;

  async function runPublish(rt: ConnectionRuntime, cmd: CommandRow): Promise<void> {
    if (cmd.intentId) return reconcilePublish(rt, cmd);
    cmd = set(rt, cmd, 'validating-review', 'validating-review');
    const review = reviewOf(rt, cmd);
    const pageIds = [
      ...cmd.pages.map((p) => {
        const page = review.target.pages.find((t) => t.uuid === p.uuid && t.lang === p.lang);
        if (!page)
          throw new CommandFailure(
            'PAGE_NOT_IN_TARGET',
            `Node ${p.uuid} (${p.lang}) is not part of review target ${review.target.targetId}.`,
          );
        return page.pageId;
      }),
      ...cmd.relatedPages.map((id) => {
        if (!review.target.related.some((r) => r.pageId === id))
          throw new CommandFailure(
            'PAGE_NOT_IN_TARGET',
            `Page ${id} is not a related page of review target ${review.target.targetId}.`,
          );
        return id;
      }),
    ];
    // §11 re-confirm: a second tab or a repeated click on a version that is already live is a no-op;
    // a page that live changed under the review (another path) is refused, never silently undone.
    const start = await phase('review.live-verdict', () => liveVerdict(rt, review, pageIds, 'failed'));
    if (start.already) return alreadyPublished(rt, cmd, start.release, start.generation);
    await phase('review.gate', () => gate(rt, cmd, review));
    cmd = set(rt, cmd, 'preparing', 'preparing');
    let rejection: unknown = null;
    const precommit: PrecommitCheck = async (ctx) => {
      rt.store.associateIntent(cmd.commandId, ctx.operationId, at());
      try {
        await gate(rt, cmd, review);
        const verdict = await liveVerdict(rt, review, pageIds, 'precommit-rejected');
        if (verdict.already) throw new AlreadyPublished(verdict.release, verdict.generation);
      } catch (error) {
        rejection = error;
        throw error;
      }
      set(rt, cmd, 'commit-pending', 'commit-pending');
    };
    checkDeadline(rt, cmd);
    let outcome: ContentOperationOutcome;
    try {
      outcome = await phase('publish', () =>
        rt.engine.publish({
          pages: pageIds,
          expect: { preview: review.target.previewRelease, sources: review.target.sources },
          requestedBy: `integration:${rt.config.id}:${cmd.actor.uid}`,
          precommit,
          precommitTimeoutMs: rt.config.precommitTimeoutMs,
          onProgress: associating(rt, cmd),
        }),
      );
    } catch (error) {
      const current = rt.store.getCommand(cmd.commandId) as CommandRow;
      if (current.intentId) return reconcilePublish(rt, current);
      throw error;
    }
    cmd = rt.store.getCommand(cmd.commandId) as CommandRow;
    await publishOutcome(rt, cmd, outcome.result, rejection);
  }

  return runPublish;
}

type FinishCommitted = ReturnType<typeof finishCommittedStep>;

function publishOutcomeStep(core: PublishCore & { finishCommitted: FinishCommitted }) {
  const { set, deferReconcile, reviewOf, alreadyPublished, finishCommitted } = core;

  async function publishOutcome(
    rt: ConnectionRuntime,
    cmd: CommandRow,
    result: PublishResult,
    rejection: unknown,
  ): Promise<void> {
    // Delivery facts (src/operations/delivery.ts). The integration API reports a commit with no cache
    // configured as refresh "done" (finishCommitted: nothing is pending); its payload is unchanged.
    const fact = committedFact(result);
    if (isCommitted(fact))
      return finishCommitted(rt, cmd, result.operationId, result.siteRelease ?? null, result.generation ?? null, {
        warnings: result.objectWarnings ?? [],
      });
    if (fact === 'commit_unknown')
      return deferReconcile(rt, cmd, 'The live commit outcome is unknown; reconciling with the publisher recovery.');
    if (result.state === 'noop') {
      const live = await readChannel(rt.engine.store, 'live');
      const review = reviewOf(rt, cmd);
      // Not the exact reviewed version when live runs other code than the target was reviewed with.
      if (live && live.sr.code_release !== review.target.codeRelease)
        throw new CommandFailure(
          'PUBLISH_CODE_CHANGED',
          `Live code changed since target ${review.target.targetId} was reviewed (it was rendered with code ${review.target.codeRelease}, live now runs ${live.sr.code_release}); nothing was published. Update preview and review again.`,
        );
      return alreadyPublished(rt, cmd, live?.siteRelease ?? null, live?.generation ?? null, result.operationId);
    }
    if (rejection instanceof AlreadyPublished && result.code === 'PUBLISH_PRECOMMIT_REJECTED')
      return alreadyPublished(rt, cmd, rejection.release, rejection.generation, result.operationId);
    if (result.code === 'PUBLISH_PRECOMMIT_REJECTED') {
      const code =
        rejection instanceof FreshnessError ||
        rejection instanceof CommandFailure ||
        rejection instanceof RelatedNotVerifiable
          ? rejection.code
          : /did not answer within/.test(result.message ?? '')
            ? 'CANNOT_VERIFY'
            : 'PUBLISH_PRECOMMIT_REJECTED';
      set(rt, cmd, 'precommit-rejected', 'precommit-rejected', {
        errorCode: code,
        errorMessage: result.message ?? 'Rejected right before the commit; nothing was published.',
      });
      return;
    }
    throw new CommandFailure(
      result.code ?? 'PUBLISH_FAILED',
      result.message ?? `The publication ended in state ${result.state}; nothing was published.`,
    );
  }

  return publishOutcome;
}

// The post-commit recheck's findings (publish-op.ts noteSkippedRecheck) in the command's event text:
// codes and counts only; the keys are in the result's `warnings`.
function objectWarningsNote(warnings: readonly ObjectWarning[]): string {
  if (warnings.length === 0) return '';
  const parts = warnings.map(({ code, keys }) => `${code} (${keys.length} file${keys.length === 1 ? '' : 's'})`);
  return ` Warning: the release lists stored files that are missing or could not be checked: ${parts.join(', ')}.`;
}

// A reconcile or refresh retry has no publish result: it keeps the warnings the first attempt recorded.
function recordedWarnings(cmd: CommandRow): ObjectWarning[] {
  const recorded = cmd.result?.warnings;
  return Array.isArray(recorded) ? (recorded as ObjectWarning[]) : [];
}

/**
 * The publish-reviewed fields of a command's API view (§11): `outcome` is "published", or "already-published"
 * (a no-op: the target was already live); `warnings` what the post-commit recheck found ([] if nothing).
 */
export function publishReviewedView(cmd: CommandRow): { outcome?: string | null; warnings?: ObjectWarning[] } {
  if (cmd.kind !== 'publish-reviewed') return {};
  const outcome = cmd.result?.outcome;
  return { outcome: typeof outcome === 'string' ? outcome : null, warnings: recordedWarnings(cmd) };
}

function finishCommittedStep(core: PublishCore) {
  const { ms, set, refreshTimeoutMs } = core;

  async function finishCommitted(
    rt: ConnectionRuntime,
    cmd: CommandRow,
    operationId: string,
    siteRelease: string | null,
    generation: number | null,
    { warnings = recordedWarnings(cmd) }: { warnings?: readonly ObjectWarning[] } = {},
  ): Promise<void> {
    const published = { outcome: 'published', operationId, liveRelease: siteRelease, generation };
    const base = warnings.length > 0 ? { ...published, warnings } : published;
    cmd = set(
      rt,
      cmd,
      'committed-refresh-pending',
      'cache-refresh',
      { result: { ...base, refresh: { state: 'pending', reason: null } } },
      `Published; cache refresh pending.${objectWarningsNote(warnings)}`,
    );
    const settled = await phase('refresh.settle', () => rt.engine.settle(operationId, refreshTimeoutMs ?? 45_000));
    if (settled.pending === 0) {
      set(
        rt,
        cmd,
        'succeeded',
        'succeeded',
        { result: { ...base, refresh: { state: 'done', reason: null } } },
        `Published.${objectWarningsNote(warnings)}`,
      );
      return;
    }
    set(rt, cmd, 'committed-refresh-pending', 'cache-refresh', {
      result: { ...base, refresh: { state: 'pending', reason: settled.reason } },
      notBefore: ms() + RETRY_MS,
    });
  }

  return finishCommitted;
}

function reconcilePublishStep(core: PublishCore & { finishCommitted: FinishCommitted }) {
  const { settledOperation, reviewOf, alreadyPublished, finishCommitted } = core;

  async function reconcilePublish(rt: ConnectionRuntime, cmd: CommandRow): Promise<void> {
    const op = await settledOperation(rt, cmd);
    if (!op) return;
    if (COMMITTED.has(op.state))
      return finishCommitted(
        rt,
        rt.store.getCommand(cmd.commandId) as CommandRow,
        op.operationId,
        op.siteRelease,
        op.generation,
      );
    if (op.state === 'noop') {
      const live = await readChannel(rt.engine.store, 'live');
      const review = reviewOf(rt, cmd);
      if (live && live.sr.code_release !== review.target.codeRelease)
        throw new CommandFailure(
          'PUBLISH_CODE_CHANGED',
          `Live code changed since target ${review.target.targetId} was reviewed (it was rendered with code ${review.target.codeRelease}, live now runs ${live.sr.code_release}); nothing was published. Update preview and review again.`,
        );
      return alreadyPublished(rt, cmd, live?.siteRelease ?? null, live?.generation ?? null, op.operationId);
    }
    if (op.code === 'PUBLISH_PRECOMMIT_REJECTED') {
      // The check may have stopped it because the target was already live (§11): report that, not a refusal.
      const review = reviewOf(rt, cmd);
      const pageIds = [
        ...cmd.pages.map((p) => review.target.pages.find((t) => t.uuid === p.uuid && t.lang === p.lang)?.pageId ?? ''),
        ...cmd.relatedPages,
      ];
      if (review.record.live && pageIds.every((id) => id !== '')) {
        const verdict = await liveVerdict(rt, review, pageIds, 'precommit-rejected').catch(() => null);
        if (verdict?.already) return alreadyPublished(rt, cmd, verdict.release, verdict.generation, op.operationId);
      }
    }
    if (op.code === 'PUBLISH_PRECOMMIT_REJECTED')
      throw new CommandFailure(
        'PUBLISH_PRECOMMIT_REJECTED',
        op.message ?? 'Rejected right before the commit; nothing was published.',
        'precommit-rejected',
      );
    throw new CommandFailure(
      op.code ?? 'PUBLISH_FAILED',
      `The publication ${op.operationId} ended in state ${op.state}${op.message ? `: ${op.message}` : ''}. Nothing was published by it; confirm and publish again.`,
    );
  }

  return reconcilePublish;
}
