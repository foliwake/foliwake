// Code promotion, moved from index.ts:
// the site release of (live content, code), the deployment ordering mark, and the operations that make
// a prepared code release live (promoteCode, its rebase after a lost CAS, rollbackCode).
import { putSiteRelease } from '@foliwake/versioned-repository/foliwake-records';

import { type CodeArtifact, assertCompatible, assertTemplateRules, isCodeReleaseId } from './code.js';
import { codeArtifactWarnings } from './compilation-code.js';
import type { codeProvenance, codeRules } from './code-capture.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import { normalizeSourceRevision } from './git.js';
import { indexFields, indexScope } from './index-steps.js';
import { MAX_REBASES, replacedTheSite } from './intent-lifecycle.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { PromoteRequest, RollbackRequest } from './publisher-requests.js';
import type { PublishResult } from './publisher-types.js';
import {
  type CodeReleaseId,
  type SiteReleaseId,
  type SiteReleaseRecord,
  codeProvenanceKey,
  newSiteReleaseId,
  normalizeSourceRepository,
  propertyOf,
  siteReleaseKey,
} from './records.js';
import { refuseOtherLive } from './request-checks.js';
import { collectionConfigWarnings } from './collection-warnings.js';
import type { PublisherSteps } from './step-types.js';

type CodeRules = ReturnType<typeof codeRules>;
type Order = ReturnType<typeof promotionOrder>;
type Target = ReturnType<typeof codeTarget>;

/** The source revision a promotion records for a code ID. */
export function provenanceResolution({ store, db }: PublisherCore) {
  // Provenance for promotion: an explicit revision
  // must be known from SQLite or its store record; without one, exactly one
  // SQLite provenance must exist.
  async function resolveProvenance(cdId: CodeReleaseId, requested: unknown): Promise<string> {
    if (requested !== undefined && requested !== null) {
      const revision = normalizeSourceRevision(requested);
      if (!revision)
        throw new PublishError(
          'PUBLISH_BAD_REQUEST',
          '`sourceRevision` must be a full 40-hex commit SHA (optionally prefixed with "git:").',
        );
      if (db.provenanceOf(cdId).includes(revision)) return revision;
      const object = await store.get(codeProvenanceKey(cdId, revision.slice(4)));
      if (object.status === 'ok') {
        const record: unknown = JSON.parse(object.body.toString('utf8'));
        if (
          propertyOf(record, 'schema') === 'code-provenance/1' &&
          propertyOf(record, 'code_release') === cdId &&
          propertyOf(record, 'source_revision') === revision
        )
          return revision;
      }
      throw new PublishError(
        'CODE_PROVENANCE_UNKNOWN',
        `No provenance record says ${cdId} was prepared from ${revision}. Prepare that revision first.`,
      );
    }
    const known = db.provenanceOf(cdId);
    if (known.length === 1) return known[0];
    if (known.length > 1) {
      throw new PublishError(
        'CODE_PROVENANCE_AMBIGUOUS',
        `${cdId} was prepared from several revisions (${known.join(', ')}); name the one to record with sourceRevision.`,
      );
    }
    throw new PublishError(
      'CODE_PROVENANCE_UNKNOWN',
      `This publisher has no provenance for ${cdId}; pass the source revision (SHA) it was prepared from.`,
    );
  }

  return { resolveProvenance };
}

/** The base a code operation starts from, and the deployment ordering of promotions. */
export function promotionOrder(
  core: PublisherCore,
  { setBase, terminal }: Pick<PublisherSteps, 'setBase' | 'terminal'>,
) {
  const { db, ts, readRecord } = core;

  function setCodeBase(intent: PublishIntent, live: LiveState): void {
    setBase(intent, live);
    required(intent.base, 'base', intent).code_release = live.sr.code_release;
  }

  // Deployment ordering mark of live: the code_sequence of the newest code release on the committed
  // chain (content releases and full rollbacks are passed). null when that release predates the mark.
  async function codeSequenceMark(live: LiveState): Promise<number | null> {
    let id: SiteReleaseId | null = live.srId;
    for (let guard = 0; id && guard < 100000; guard++) {
      const record: SiteReleaseRecord =
        id === live.srId ? live.sr : await readRecord('site-release', siteReleaseKey(id));
      if (typeof record.code_sequence === 'number') return record.code_sequence;
      if (
        record.operation.kind === 'code_release' ||
        record.operation.kind === 'rollback_code' ||
        record.operation.kind === 'site_migration'
      )
        return null;
      id = record.parent;
    }
    return null;
  }

  // Applies the ordering rule to `live` for a promotion. Returns a terminal
  // result (superseded / noop re-run), or null to go on; sets the
  // code_sequence the new site release records (new, or carried forward).
  async function orderPromotion(intent: PublishIntent, live: LiveState): Promise<PublishResult | null> {
    const mark = await codeSequenceMark(live);
    const requested = intent.deploy_sequence;
    if (requested !== undefined && mark !== null && requested <= mark) {
      if (requested === mark && live.sr.code_release === intent.code_release) {
        return terminal(
          intent,
          'noop',
          null,
          `Live already uses ${intent.code_release} from deployment sequence ${mark}; nothing to commit.`,
        );
      }
      return terminal(
        intent,
        'superseded',
        'PUBLISH_SUPERSEDED',
        `Live code was already deployed with sequence ${mark}; this promotion (sequence ${requested}) is older and was not applied. Live is unchanged.`,
      );
    }
    const next = requested ?? mark;
    if (next === null) delete intent.code_sequence;
    else intent.code_sequence = next;
    db.saveIntent(intent, ts());
    return null;
  }

  return { setCodeBase, codeSequenceMark, orderPromotion };
}

export type CodeTargetSteps = Pick<PublisherSteps, 'prepareIndexes' | 'uploadIndexes' | 'upload' | 'liveRedirects'> &
  CodeRules;

/** The prepared site release of a code operation. */
export function codeTarget({ store, db, site, ts, readStoredRecord }: PublisherCore, steps: CodeTargetSteps) {
  const { prepareIndexes, uploadIndexes, upload, refuseDefaultForSources, refuseLivePolicyChange } = steps;

  // New site release = (current live content, target code), parent = live.
  // Compatibility is checked first, so an incompatible pair writes nothing.
  async function buildCodeTarget(intent: PublishIntent, live: LiveState, artifact: CodeArtifact): Promise<void> {
    const kind = intent.kind;
    if (kind !== 'code_release' && kind !== 'rollback_code')
      throw new TypeError(`buildCodeTarget: unsupported kind ${kind}`);
    assertCompatible(live.cr, artifact);
    refuseDefaultForSources(artifact.authoring);
    await refuseLivePolicyChange(live, artifact);
    assertTemplateRules(live.cr.entries, artifact.templates, artifact.id);
    // Live pages compiled with site block definitions, or bound to collection rules, this code changes or lacks:
    // reported, not refused. Entries are kept as they are (structured-content.md §6.8).
    const entries = Object.values(live.cr.entries);
    const warnings = [
      ...(await codeArtifactWarnings(store, entries, artifact)),
      ...(await collectionConfigWarnings({ store, readStoredRecord }, entries, live.sr.code_release, artifact.id)),
    ];
    if (warnings.length > 0) intent.block_warnings = warnings;
    else delete intent.block_warnings;
    // current content + the new code
    const builtIndexes = await prepareIndexes({ channel: 'live', entries: live.cr.entries, code: artifact, intent });
    const srId = newSiteReleaseId();
    intent.target = {
      generation: live.ref.generation + 1,
      content_release: live.sr.content_release,
      code_release: artifact.id,
      site_release: srId,
    };
    // All HTML and the changed index targets (query-index.md §5).
    intent.invalidation = {
      urls: indexScope(live.sr, indexFields(builtIndexes)),
      all_html: true,
      state: 'not_started',
      attempts: 0,
    };
    db.saveIntent(intent, ts()); // site release ID stored before any upload
    const srRecord: SiteReleaseRecord = {
      schema: 'site-release/1',
      site,
      content_release: live.sr.content_release,
      code_release: artifact.id,
      html_contract: live.cr.html_contract,
      parent: live.srId,
      operation: { id: intent.operation_id, kind, pages: [] },
      created_at: ts(),
    };
    if (intent.source_revision) srRecord.source_revision = intent.source_revision;
    if (intent.source_repository) srRecord.source_repository = intent.source_repository;
    if (intent.kind === 'rollback_code') srRecord.rollback_to = intent.rollback_site_release;
    if (intent.code_sequence !== undefined) srRecord.code_sequence = intent.code_sequence;
    await uploadIndexes(builtIndexes, '');
    await steps.liveRedirects(intent, srRecord, live, live.cr.entries);
    Object.assign(srRecord, indexFields(builtIndexes));
    await upload(putSiteRelease(store, 'live', srId, srRecord), intent);
    db.saveIntent(intent, ts(), 'prepared');
  }

  return { buildCodeTarget };
}

export type PromoteSteps = Pick<PublisherSteps, 'newIntent' | 'progress' | 'guarded' | 'terminal' | 'requireLive'> &
  Pick<PublisherSteps, 'liveCode' | 'commitLoop'> &
  Pick<ReturnType<typeof provenanceResolution>, 'resolveProvenance'> &
  Pick<ReturnType<typeof codeProvenance>, 'provenanceRepository'> &
  Pick<Order, 'setCodeBase' | 'orderPromotion'> &
  Target;

/** `code release`: a prepared code release made live with the current live content. */
export function promoteOp({ db, ts }: PublisherCore, steps: PromoteSteps) {
  const { newIntent, progress, guarded, terminal, requireLive, liveCode, commitLoop } = steps;
  const { resolveProvenance, provenanceRepository, setCodeBase, orderPromotion, buildCodeTarget } = steps;

  async function promoteCode({
    codeRelease,
    sourceRevision,
    requestedBy,
    sequence,
    expectLive,
  }: PromoteRequest = {}): Promise<PublishResult> {
    const intent = newIntent('code_release', { requestedBy });
    intent.code_release = typeof codeRelease === 'string' ? codeRelease : null;
    progress(intent, 'validating');
    return guarded(intent, async () => {
      if (!isCodeReleaseId(codeRelease)) {
        throw new PublishError('PUBLISH_BAD_REQUEST', '`codeRelease` must be a code release ID (cd_<64 hex>).');
      }
      if (sequence !== undefined && sequence !== null) {
        if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence <= 0) {
          throw new PublishError(
            'PUBLISH_BAD_REQUEST',
            '`sequence` must be a positive integer (the deployment ordering sequence).',
          );
        }
        intent.deploy_sequence = sequence;
      }
      // Pin the exact target (code ID + SHA) before anything else; retries,
      // rebases and recovery only ever use these stored values.
      intent.source_revision = await resolveProvenance(codeRelease, sourceRevision);
      const sourceRepository = await provenanceRepository(codeRelease, intent.source_revision);
      if (sourceRepository) intent.source_repository = sourceRepository;
      db.saveIntent(intent, ts());
      const artifact = await liveCode.verify(intent.operation_id, codeRelease);
      const live = await requireLive();
      refuseOtherLive(intent, expectLive, live);
      setCodeBase(intent, live);
      db.saveIntent(intent, ts());
      const ordered = await orderPromotion(intent, live);
      if (ordered) return ordered;
      if (live.sr.code_release === codeRelease && intent.deploy_sequence === undefined) {
        return terminal(intent, 'noop', null, `Live already uses ${codeRelease}; nothing to commit.`);
      }
      await buildCodeTarget(intent, live, artifact);
      return commitLoop(intent);
    });
  }

  return { promoteCode };
}

export type RebaseCodeSteps = Pick<PublisherSteps, 'terminal' | 'loadLive' | 'walkChain' | 'liveCode' | 'commitLoop'> &
  Pick<Order, 'setCodeBase' | 'orderPromotion'> &
  Target;

// §6.3 code/code race rules for a code_release that lost its CAS.
export function rebaseCodeOp({ db, ts }: PublisherCore, steps: RebaseCodeSteps) {
  const { terminal, loadLive, walkChain, orderPromotion, setCodeBase, liveCode, buildCodeTarget, commitLoop } = steps;

  async function rebaseCode(intent: PublishIntent): Promise<PublishResult> {
    intent.rebase_count += 1;
    if (intent.rebase_count > MAX_REBASES) {
      return terminal(
        intent,
        'failed',
        'PUBLISH_REBASE_LIMIT',
        `Live kept changing (${MAX_REBASES} rebases); re-run the promotion.`,
      );
    }
    db.saveIntent(intent, ts());
    const live = await loadLive();
    if (!live) return terminal(intent, 'failed', 'PUBLISH_NOT_INITIALIZED', 'refs/live.json is missing.');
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
        `A rollback or migration (${barrier.id}) was committed after this request; promote again to apply this code release.`,
      );
    }
    const current = live.sr.code_release;
    // Deployment ordering against what is live now (a newer deployment may
    // have been committed meanwhile).
    const ordered = await orderPromotion(intent, live);
    if (ordered) return ordered;
    if (current === intent.code_release && intent.deploy_sequence === undefined) {
      return terminal(
        intent,
        'noop',
        null,
        `Live already uses ${intent.code_release} (committed by another operation); nothing to commit.`,
      );
    }
    if (current !== base.code_release && current !== intent.code_release) {
      return terminal(
        intent,
        'conflict',
        'PUBLISH_CONFLICT',
        `Live code changed from ${base.code_release} to ${current} since the request; ${intent.code_release} was not promoted. Re-run the promotion to replace ${current}.`,
      );
    }
    // Only content changed since the base: keep it and retry on top of it.
    setCodeBase(intent, live);
    const target = intent.code_release;
    if (!isCodeReleaseId(target))
      // validated by promoteCode()
      throw new TypeError(`operation ${intent.operation_id}: code_release ${target} is not a code release ID`);
    const artifact = await liveCode.verify(intent.operation_id, target);
    await buildCodeTarget(intent, live, artifact);
    return commitLoop(intent);
  }

  return { rebaseCode };
}

export type RollbackCodeSteps = Pick<
  PublisherSteps,
  'newIntent' | 'guarded' | 'terminal' | 'requireLive' | 'walkChain'
> &
  Pick<PublisherSteps, 'liveCode' | 'commitLoop'> &
  Pick<Order, 'setCodeBase' | 'codeSequenceMark'> &
  Target;

/** `code rollback`: live goes back to a code release from its committed history, content kept. */
export function rollbackCodeOp({ db, site, ts }: PublisherCore, steps: RollbackCodeSteps) {
  const { newIntent, guarded, terminal, requireLive, walkChain, setCodeBase, codeSequenceMark } = steps;
  const { liveCode, buildCodeTarget, commitLoop } = steps;

  async function rollbackCode({ to, requestedBy, expectLive }: RollbackRequest = {}): Promise<PublishResult> {
    const intent = newIntent('rollback_code', { requestedBy, rollbackTo: typeof to === 'string' ? to : null });
    intent.code_release = typeof to === 'string' ? to : null;
    return guarded(intent, async () => {
      if (!isCodeReleaseId(to)) {
        throw new PublishError('PUBLISH_BAD_REQUEST', '`to` must be a code release ID (cd_<64 hex>).');
      }
      const live = await requireLive();
      refuseOtherLive(intent, expectLive, live);
      setCodeBase(intent, live);
      const chain = await walkChain(live.srId, null);
      const found = chain.visited.filter((item) => item.record.code_release === to);
      if (found.length === 0) {
        throw new PublishError(
          'PUBLISH_ROLLBACK_TARGET_UNKNOWN',
          `${to} was never live on ${site} (not on the committed chain).`,
        );
      }
      intent.rollback_site_release = found[0].id; // newest committed site release with that code
      const withRevision = found.find((item) => item.record.source_revision);
      intent.source_revision = withRevision?.record.source_revision ?? null;
      const sourceRepository = normalizeSourceRepository(withRevision?.record.source_repository);
      if (sourceRepository) intent.source_repository = sourceRepository;
      db.saveIntent(intent, ts());
      if (live.sr.code_release === to) {
        return terminal(intent, 'noop', null, `Live already uses ${to}; nothing to roll back.`);
      }
      // A rollback keeps the deployment ordering mark: an older delayed
      // deployment cannot re-promote what was rolled back.
      const mark = await codeSequenceMark(live);
      if (mark !== null) intent.code_sequence = mark;
      const artifact = await liveCode.verify(intent.operation_id, to);
      await buildCodeTarget(intent, live, artifact);
      return commitLoop(intent);
    });
  }

  return { rollbackCode };
}
