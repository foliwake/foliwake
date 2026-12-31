// A CAS whose outcome is unknown (§6.6), moved from index.ts: resolved by reading the reference back,
// never by a CAS with a fresh token before it is proven that ours did not commit. A first CAS still in
// transit is fenced off when its review no longer holds.
import { type RefWriteOutcome, prepareRefWrite, writeRefOnce } from '@foliwake/versioned-repository/foliwake-records';

import { createsRef, refPrecondition, restoredRefWrite } from './commit-ref.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { reviewRecheck } from './expected-version.js';
import type { recordSizeGate } from './size-gate.js';
import { required } from './facts.js';
import type { FoundRef } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublishResult } from './publisher-types.js';
import { type Channel, PREVIEW_PREFIX, refKey, siteReleaseKey } from './records.js';
import type { redirectRecovery } from './redirect-recovery.js';
import { readReleaseRedirects } from '../redirects/object.js';
import type { PublisherSteps } from './step-types.js';
import { toldFailure } from './told-failure.js';
import { StoreError } from '../store/errors.js';
import { canonicalJson } from '../shared/canonical.js';
import type { Store } from '../store/types.js';

const MAX_RESOLVE_ATTEMPTS = 4;

// A first CAS that timed out can still reach the store later, and no deadline tells when it no
// longer can. Its If-Match names the token it was sent with, so a conditional write that changes
// that token makes it fail whenever it arrives. S3 and R2 tokens are ETags of the bytes, so the
// body must differ: the release, generation, operation and time stay, and one field is added.
function fenceFirstCas(store: Store, intent: PublishIntent, current: FoundRef): Promise<RefWriteOutcome> {
  const body = canonicalJson({ ...current.ref, fenced_by: intent.operation_id });
  return writeRefOnce(store, prepareRefWrite({ channel: intent.channel, body, expected: refPrecondition(intent) }));
}

// Why a create-only first write is held: its code fails a check, or its records are over the size gate's budget.
function holdNote(refusal: PublishError, channel: Channel | null): string {
  const oversized = refusal.code === 'RELEASE_RECORD_TOO_LARGE';
  const reason = oversized ? 'its records are over the budget' : 'its code fails this check';
  const notSent = `The first ${channel ?? 'live'} reference was not created and is not sent again while ${reason};`;
  const inTransit = 'a create-only write still in transit cannot be fenced.';
  return `${notSent} ${inTransit} recover() keeps resolving it: if it lands, this operation is committed.`;
}

/** Whether the review of an intent still holds, and the hold of a create-only CAS it refuses. */
export function casReview(
  { db, ts, readRecord, store }: PublisherCore,
  steps: Pick<PublisherSteps, 'result'> &
    Pick<PublisherSteps, 'recheckLinkedFiles' | 'sitemapProblem'> &
    Pick<ReturnType<typeof reviewRecheck>, 'recheckReviewed'> &
    Pick<ReturnType<typeof recordSizeGate>, 'recoveryRefusal'>,
) {
  const { result, recheckReviewed, recheckLinkedFiles, recoveryRefusal, sitemapProblem } = steps;

  // A create-only first CAS (init) that has not landed, now refused by its review (its code is
  // damaged) or by the size gate: there is no reference whose token a fence could change, and none is
  // written for it.
  // The CAS is never resent unverified, and the operation stays commit_unknown with the reason, since
  // the CAS it may still have in transit can land: every recover() classifies it again. Landed with
  // this operation's release: committed, with its own cache refresh. Another reference: not ours.
  // Still absent: held again with the reason. A later init cannot race it into a mixed state: the
  // reference is create-only, so exactly one of the two writes can create it.
  function holdUnlandedCreate(intent: PublishIntent, refusal: PublishError): PublishResult {
    const message = `${refusal.message} ${holdNote(refusal, intent.channel)}`;
    db.saveIntent(intent, ts(), 'commit_unknown', message);
    return result(intent, { state: 'commit_unknown', code: refusal.code, message });
  }

  // A store failure is not a refusal: it propagates and the operation stays commit_unknown.
  async function reviewRefusal(intent: PublishIntent): Promise<PublishError | null> {
    const target = required(intent.target, 'target', intent);
    let leftOut: PublishError | null;
    try {
      await recheckReviewed(intent, target);
      // The object may have disappeared while this process was down. Never reconstruct it from today's source.
      if (intent.redirect_activation) {
        const prefix = intent.channel === 'preview' ? PREVIEW_PREFIX : '';
        const release = await readRecord('site-release', siteReleaseKey(target.site_release, prefix));
        if (!(await readReleaseRedirects(store, prefix, release))) {
          throw new PublishError('PUBLISH_REDIRECTS_INVALID', 'The prepared release lost its redirect table.');
        }
      }
      await recheckLinkedFiles(intent); // the settings of this process: they may be others than when it was prepared
      leftOut = await sitemapProblem(intent, target.code_release);
    } catch (error) {
      if (error instanceof PublishError) return error;
      throw error;
    }
    // The size gate holds for the write it resends too (size-gate.ts recoveryRefusal).
    // What refuses the whole release goes first: without its sitemap it would be refused all the same.
    return (await recoveryRefusal(intent)) ?? leftOut;
  }

  return { holdUnlandedCreate, reviewRefusal };
}

export type UnknownCasSteps = Pick<PublisherSteps, 'result' | 'terminal' | 'hook' | 'readRef' | 'walkChain'> &
  Pick<PublisherSteps, 'prefixOf'> &
  ReturnType<typeof redirectRecovery> &
  ReturnType<typeof casReview> & {
    commit: (intent: PublishIntent, options?: { superseded?: boolean }) => Promise<PublishResult>;
    lostCas: (intent: PublishIntent) => Promise<PublishResult>;
  };

/** resolveUnknown: our CAS landed, landed and was superseded, never landed, or is still unknown. */
export function unknownCas({ store, db, ts }: PublisherCore, steps: UnknownCasSteps) {
  const { result, terminal, hook, readRef, walkChain, prefixOf } = steps;
  const { holdUnlandedCreate, reviewRefusal, commit, lostCas } = steps;

  // §6.6: resolve a CAS whose outcome is unknown. Never CAS with a fresh token
  // without first proving that ours did not commit.
  async function resolveUnknown(intent: PublishIntent): Promise<PublishResult> {
    for (let attempt = 0; attempt < MAX_RESOLVE_ATTEMPTS; attempt++) {
      let current: FoundRef | null;
      let chain: Awaited<ReturnType<typeof walkChain>> | null = null;
      try {
        current = await readRef(intent.channel);
        if (
          current &&
          current.ref.operation === intent.operation_id &&
          current.ref.site_release === required(intent.target, 'target', intent).site_release
        ) {
          return commit(intent);
        }
        if (current) {
          chain = await walkChain(
            current.ref.site_release,
            createsRef(intent) ? null : required(intent.base, 'base', intent).site_release,
            prefixOf(intent),
          );
        }
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        return result(intent, {
          state: 'commit_unknown',
          code: 'PUBLISH_COMMIT_UNKNOWN',
          message: `Cannot resolve CAS outcome yet (${toldFailure(error)}); run recover()`,
        });
      }
      if (chain && chain.visited.some((item) => item.id === required(intent.target, 'target', intent).site_release)) {
        return commit(intent, { superseded: true });
      }
      const untouched = createsRef(intent)
        ? current === null
        : current !== null && current.token === required(intent.base, 'base', intent).ref_token;
      if (untouched) {
        // Not committed so far, but the first CAS may still be on its way: the review must still hold.
        const refusal = await reviewRefusal(intent);
        if (refusal) {
          if (current === null) return holdUnlandedCreate(intent, refusal);
          const fence = await fenceFirstCas(store, intent, required(current, 'current ref', intent));
          if (fence.status === 'applied') return steps.afterFence(intent, fence.token, refusal);
          continue; // the first CAS landed, someone else wrote, or no answer: re-read and classify again
        }
        // Not committed so far, and nothing else committed: resend the IDENTICAL CAS.
        const outcome = await writeRefOnce(store, restoredRefWrite(intent));
        if (outcome.status === 'applied') {
          await hook('afterCas', intent);
          return commit(intent);
        }
        continue; // unknown, or someone else wrote meanwhile: re-read and classify again
      }
      // Live moved on without our release: proven non-commit.
      if (current === null) {
        db.saveIntent(intent, ts(), 'rebasing');
        return terminal(intent, 'failed', 'PUBLISH_NOT_INITIALIZED', `${refKey(intent.channel)} disappeared.`);
      }
      if (current.ref.fenced_by === intent.operation_id) {
        // Our fence applied, but its answer was lost or the process stopped before recording it.
        const refusal = await reviewRefusal(intent);
        if (refusal) return steps.afterFence(intent, current.token, refusal);
      }
      return lostCas(intent);
    }
    return result(intent, {
      state: 'commit_unknown',
      code: 'PUBLISH_COMMIT_UNKNOWN',
      message: 'CAS outcome still unknown after retries; run recover()',
    });
  }

  return { resolveUnknown };
}
