// The commit point of every operation (contract §3.5, §6.3, §6.6), moved from index.ts: the CAS of the
// channel's reference, its body fixed and recorded before it is sent; a lost CAS (412) and where it
// leads; and the wiring of the commit steps (commit-record.ts, commit-unknown.ts, content-rebase.ts).
import { prepareRefWrite, writeRefOnce } from '@foliwake/versioned-repository/foliwake-records';

import { type CacheDecision, commitAtOnce, commitRecord, decideCaches } from './commit-record.js';
import { redirectRecovery } from './redirect-recovery.js';
import { refPrecondition } from './commit-ref.js';
import { casReview, unknownCas } from './commit-unknown.js';
import { type ContentRebaseSteps, contentRebase } from './content-rebase.js';
import type { PublishIntent } from './db.js';
import type { reviewRecheck } from './expected-version.js';
import { required } from './facts.js';
import type { rebaseCodeOp } from './code-promote.js';
import type { rebasePreviewOp } from './preview-op.js';
import type { precommitSteps } from './publish-op.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublishResult } from './publisher-types.js';
import { liveRefRecord } from './records.js';
import { sitemapReplacement } from './sitemap-replacement.js';
import type { recordSizeGate } from './size-gate.js';
import type { PublisherSteps } from './step-types.js';
import { toldFailure } from './told-failure.js';
import * as timings from '../observability/timings.js';
import { canonicalJson } from '../shared/canonical.js';
import { writeProvenance } from '../sources/provenance.js';

const MIGRATION_LIVE_CHANGED =
  'Live changed since this migration was prepared, and a migration never rebases. Prepare it again and review it. Live is unchanged.';

type CommitFn = (intent: PublishIntent, options?: { superseded?: boolean }) => Promise<PublishResult>;

export type CasLoopSteps = Pick<PublisherSteps, 'hook' | 'progress' | 'receipts' | 'sitemapProblem'> &
  ReturnType<typeof sitemapReplacement> &
  Pick<ReturnType<typeof reviewRecheck>, 'recheckReviewed'> &
  Pick<ReturnType<typeof precommitSteps>, 'runPrecommit'> &
  Pick<CacheDecision, 'activeTarget' | 'activeMembers' | 'hasSeveralCaches'> &
  ReturnType<typeof recordSizeGate> & {
    commit: CommitFn;
    lostCas: (intent: PublishIntent) => Promise<PublishResult>;
    resolveUnknown: (intent: PublishIntent) => Promise<PublishResult>;
  };

/** commitLoop: the provenance, the checks right before the CAS, the CAS, and what its outcome leads to. */
export function casLoop({ store, db, site, ts }: PublisherCore, steps: CasLoopSteps) {
  const { hook, progress, receipts, recheckReviewed, runPrecommit, checkRecordSizes } = steps;
  const { commit, lostCas, resolveUnknown, sitemapProblem, commitWithoutSitemap } = steps;

  async function commitLoop(intent: PublishIntent): Promise<PublishResult> {
    await hook('afterPrepared', intent);
    const target = required(intent.target, 'target', intent);
    const ref = liveRefRecord({
      site,
      channel: required(intent.channel, 'channel', intent),
      generation: target.generation,
      siteRelease: target.site_release,
      operation: intent.operation_id,
      committedAt: ts(),
    });
    intent.cas_body = canonicalJson(ref);
    intent.committed_at = ref.committed_at;
    // D7 call site 1: the ref write this CAS sends, fixed as soon as its body exists.
    const refWrite = prepareRefWrite({
      channel: intent.channel,
      body: intent.cas_body,
      expected: refPrecondition(intent),
    });
    // Provenance: an immutable record of the state database that made this release,
    // bound to its exact bytes, before the CAS (a no-op for sites without identity state).
    const own = receipts.get(intent.operation_id);
    try {
      // The size gate (size-gate.ts): before provenance and commit_pending, so a refusal moves no reference.
      await checkRecordSizes(intent, own);
      await timings.phase('provenance', () =>
        writeProvenance({
          store,
          db: db.raw,
          site,
          channel: required(intent.channel, 'channel', intent),
          siteRelease: target.site_release,
          contentRelease: target.content_release,
          generation: target.generation,
          known: (key) => own?.get(key),
        }),
      );
    } finally {
      receipts.delete(intent.operation_id); // used once; a rebase uploads (and records) its new records again
    }
    await timings.phase('recheck-reviewed', () => recheckReviewed(intent, target)); // Still the reviewed preview and code (before commit_pending)
    const leftOut = await sitemapProblem(intent, target.code_release);
    if (leftOut) return commitWithoutSitemap(intent, leftOut); // a rollback, and nothing of it was sent
    await runPrecommit(intent, target); // the caller's bounded check, as close to the CAS as the publisher gets
    // Contract §8.4: the cache decision of this CAS (the cache's target, or
    // null: no cache) is durable with the intent before the CAS, so a
    // recovering publisher completes the commit with it, whatever cache it
    // has configured itself (never a credential). A write prepared again is
    // another CAS: its decision is made again as a whole.
    if (intent.channel === 'live') {
      intent.invalidation = decideCaches(required(intent.invalidation, 'invalidation', intent), steps);
    }
    db.saveIntent(intent, ts(), 'commit_pending'); // durable BEFORE the CAS (§3.5)
    progress(intent, 'committing');
    await hook('beforeCas', intent);
    const outcome = await timings.phase('cas', () => writeRefOnce(store, refWrite));
    if (outcome.status === 'unknown') {
      db.saveIntent(intent, ts(), 'commit_unknown', `CAS outcome unknown: ${toldFailure(outcome.cause)}`);
      return resolveUnknown(intent);
    }
    if (outcome.status === 'applied') {
      await hook('afterCas', intent);
      return timings.phase('commit', () => commit(intent));
    }
    timings.count('cas.lost');
    return lostCas(intent);
  }

  return { commitLoop };
}

export type LostCasSteps = Pick<PublisherSteps, 'terminal'> &
  ReturnType<typeof rebasePreviewOp> &
  ReturnType<typeof rebaseCodeOp> & {
    rebase: (intent: PublishIntent) => Promise<PublishResult>;
  };

/** lostCas: a rebase where the operation allows one, else its terminal answer. */
export function lostCasStep({ db, ts }: PublisherCore, steps: LostCasSteps) {
  const { terminal, rebasePreview, rebaseCode, rebase } = steps;

  // CAS answered 412 (or create-only "exists"): nothing was written.
  async function lostCas(intent: PublishIntent): Promise<PublishResult> {
    if (intent.channel === 'preview') {
      db.saveIntent(intent, ts(), 'rebasing');
      return rebasePreview(intent);
    }
    if (intent.init) {
      return terminal(
        intent,
        'conflict',
        'PUBLISH_ALREADY_INITIALIZED',
        'Another publisher created refs/live.json first.',
      );
    }
    if (intent.kind.startsWith('rollback_')) {
      return terminal(
        intent,
        'superseded',
        'PUBLISH_SUPERSEDED',
        'Live changed since the rollback was requested; rollbacks never rebase. Re-run it.',
      );
    }
    if (intent.kind === 'site_migration') {
      return terminal(intent, 'superseded', 'PUBLISH_SUPERSEDED', MIGRATION_LIVE_CHANGED);
    }
    if (intent.expect_live) {
      return terminal(
        intent,
        'superseded',
        'PUBLISH_SUPERSEDED',
        `Live changed from the expected ${intent.expect_live} while this ran. Live is unchanged; check it and run it again.`,
      );
    }
    db.saveIntent(intent, ts(), 'rebasing');
    return intent.kind === 'code_release' ? rebaseCode(intent) : rebase(intent);
  }

  return { lostCas };
}

export type CommitSteps = Omit<CasLoopSteps, 'commit' | 'lostCas' | 'resolveUnknown' | 'commitWithoutSitemap'> &
  Omit<LostCasSteps, 'rebase'> &
  Omit<ContentRebaseSteps, 'commitLoop'> &
  CacheDecision &
  Pick<PublisherSteps, 'result' | 'readRef' | 'prefixOf' | 'recheckLinkedFiles'> &
  Pick<PublisherSteps, 'requireLive' | 'liveRedirects' | 'previewTable'>;

/**
 * The commit point, wired: commitLoop, commit (recovery commits a landed CAS with it) and
 * resolveUnknown. A rebase ends in commitLoop again; that one call is bound late.
 */
export function commitSteps(core: PublisherCore, steps: CommitSteps) {
  const { commitWithoutCache, commitPreview } = commitAtOnce(core, steps);
  const { commit } = commitRecord(core, { ...steps, commitWithoutCache, commitPreview });
  const { rebase } = contentRebase(core, { ...steps, commitLoop: (intent) => commitLoop(intent) });
  const { lostCas } = lostCasStep(core, { ...steps, rebase });
  const { holdUnlandedCreate, reviewRefusal } = casReview(core, steps);
  const { commitWithoutSitemap } = sitemapReplacement(core, { commitLoop: (intent) => commitLoop(intent) });
  const replacing = { ...steps, commitWithoutSitemap, commitLoop: (intent: PublishIntent) => commitLoop(intent) };
  const { afterFence } = redirectRecovery(core, replacing);
  const recovery = { ...steps, commit, lostCas, holdUnlandedCreate, reviewRefusal, afterFence };
  const { resolveUnknown } = unknownCas(core, recovery);
  const { commitLoop } = casLoop(core, { ...steps, commit, lostCas, resolveUnknown, commitWithoutSitemap });
  return { commitLoop, commit, resolveUnknown };
}
