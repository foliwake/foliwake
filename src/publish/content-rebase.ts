// The §6.3 rebase of a content publish or unpublish whose CAS was lost, moved from index.ts: onto the
// current live release when every selected page can still be applied as requested, else a terminal
// answer (conflict, superseded by a rollback or migration, already satisfied, or changed live code).
import { preparedRulesRefusal } from './binding-checks.js';
import { preparedPolicyRefusal } from './compilation-policy.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { REVIEW_AGAIN } from './expected-version.js';
import { required } from './facts.js';
import { MAX_REBASES, replacedTheSite } from './intent-lifecycle.js';
import { classifySelected, type contentTarget } from './content-target.js';
import type { LiveState } from './live-state.js';
import { isPendingCode } from './pending-code.js';
import { operationPolicy } from './operation-policy.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublishResult } from './publisher-types.js';
import { type SiteReleaseId, PREVIEW_PREFIX, siteReleaseKey } from './records.js';
import { isSitemapDue } from './sitemap-steps.js';
import type { PublisherSteps } from './step-types.js';

export type ContentRebaseSteps = Pick<
  PublisherSteps,
  'terminal' | 'loadLive' | 'walkChain' | 'setBase' | 'commitLoop' | 'policyOf'
> &
  ReturnType<typeof contentTarget>;

/**
 * Why a content operation cannot rebase onto the current live release (its terminal answer), or null:
 * a broken chain, a rollback or migration since its base, a conflicting or satisfied selection, or a
 * reviewed preview whose code is no longer live.
 */
export function rebaseRefusals({ readRecord }: PublisherCore, steps: Pick<PublisherSteps, 'terminal' | 'walkChain'>) {
  const { terminal, walkChain } = steps;

  async function refuseRebase(intent: PublishIntent, live: LiveState): Promise<PublishResult | null> {
    const base = required(intent.base, 'base', intent);
    const chain = await walkChain(live.srId, base.site_release);
    if (!chain.reachedStop) {
      return terminal(
        intent,
        'failed',
        'PUBLISH_CHAIN_BROKEN',
        `The committed chain from ${live.srId} does not reach base ${base.site_release}.`,
      );
    }
    const barrier = chain.visited.find((item) => replacedTheSite(item.record.operation.kind));
    if (barrier) {
      return terminal(
        intent,
        'superseded',
        'PUBLISH_SUPERSEDED',
        `A rollback or migration (${barrier.id}) was committed after this request; publish again to apply this change.`,
      );
    }
    const outcome = classifySelected(intent, live);
    if (outcome.conflict) {
      const detail = outcome.moved ? ` (its path moved from ${outcome.moved.from} to ${outcome.moved.to})` : '';
      const what = `${outcome.isCollection ? 'Collection' : 'Page'} "${outcome.conflict}"`;
      return terminal(
        intent,
        'conflict',
        'PUBLISH_CONFLICT',
        `${what} changed since the request${detail}; re-run the request against the current live site.`,
      );
    }
    if (outcome.allSatisfied && !isSitemapDue(intent, live.sr)) {
      return terminal(intent, 'noop', null, 'Live already has the requested state; nothing to commit.');
    }
    // A publication of a reviewed preview never rebases onto other live code.
    if (intent.kind === 'content_publish' && intent.expect) {
      const reviewed = await readRecord(
        'site-release',
        siteReleaseKey(intent.expect.preview as SiteReleaseId, PREVIEW_PREFIX),
      );
      // New code waiting in that preview: the pages were built on the live code of the start, which must still be live.
      const code = isPendingCode(reviewed, live.sr.code_release)
        ? (intent.compilation_code_release ?? reviewed.code_release)
        : reviewed.code_release;
      if (code !== live.sr.code_release) {
        return terminal(
          intent,
          'failed',
          'PUBLISH_CODE_CHANGED',
          `Live code changed while this publication was prepared: preview ${intent.expect.preview} was rendered with code ${code}, live now runs code ${live.sr.code_release}. ${REVIEW_AGAIN}`,
        );
      }
    }
    return null;
  }

  return { refuseRebase };
}

/** rebase: the content operation again on the current live release, or its terminal answer. */
export function contentRebase(core: PublisherCore, steps: ContentRebaseSteps) {
  const { db, ts } = core;
  const { terminal, loadLive, setBase, commitLoop, policyOf, buildTarget } = steps;
  const { refuseRebase } = rebaseRefusals(core, steps);
  const policyOfOperation = operationPolicy(core, steps);

  // Pages prepared with other code than live has now: under another policy, or bound by other rules
  // (structured-content.md §6.8).
  const codeRefusal = async (intent: PublishIntent, live: LiveState) => {
    const entries = (intent.snapshot ?? []).map((item) => item.entry);
    const prepared = intent.compilation_code_release;
    const id = live.sr.code_release;
    if (intent.kind !== 'content_publish' || entries.length === 0 || prepared === id) return null;
    const policy = preparedPolicyRefusal(await policyOfOperation(intent), { ...(await policyOf(id)), id });
    if (policy) return policy;
    return prepared ? preparedRulesRefusal(core, entries, prepared, id) : null;
  };

  // §6.3 rebase rule (content publish / unpublish only).
  async function rebase(intent: PublishIntent): Promise<PublishResult> {
    intent.rebase_count += 1;
    if (intent.rebase_count > MAX_REBASES) {
      return terminal(
        intent,
        'failed',
        'PUBLISH_REBASE_LIMIT',
        `Live kept changing (${MAX_REBASES} rebases); re-run the request.`,
      );
    }
    db.saveIntent(intent, ts());
    const live = await loadLive();
    if (!live) return terminal(intent, 'failed', 'PUBLISH_NOT_INITIALIZED', 'refs/live.json is missing.');
    const refusal = await refuseRebase(intent, live);
    if (refusal) return refusal;
    const code = await codeRefusal(intent, live);
    if (code) return terminal(intent, 'failed', code.code, code.message);
    setBase(intent, live);
    try {
      await buildTarget(intent, live);
    } catch (error) {
      if (error instanceof PublishError && error.code === 'PUBLISH_PATH_TAKEN') {
        return terminal(intent, 'conflict', 'PUBLISH_CONFLICT', error.message);
      }
      throw error;
    }
    return commitLoop(intent);
  }

  return { rebase };
}
