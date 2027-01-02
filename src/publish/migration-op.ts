// Whole-site migration, moved from index.ts. Every page rebuilt against prepared code (a new contract, a
// new default dialect, or simply new code), as a preview;
// commit makes exactly that pair live with one conditional write of refs/live.json, recompiling nothing.
// The migration preview's own steps are migration-preview.ts.
import { reportFallback } from './redirect-activation.js';
import { refuseUnavailableBindings, refuseUnfitBindings } from './binding-checks.js';
import { keepLinkedFiles } from './catalog-file-checks.js';
import { catalogKeysOf } from './catalog-files.js';
import { putContentRelease, putSiteRelease } from '@foliwake/versioned-repository/foliwake-records';

import { type CodeArtifact, isCodeReleaseId } from './code.js';
import type { codeProvenance, codeRules } from './code-capture.js';
import type { promotionOrder, provenanceResolution } from './code-promote.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { indexFields, indexScope } from './index-steps.js';
import type { LiveState } from './live-state.js';
import { assertMigrationPair, checkPageList, migrationPageSet, refuseUnequalContracts } from './migration-rules.js';
import type { migrationPreviewBuild, pendingStep } from './migration-preview.js';
import { copyPreviewObjectToLive, requireSharedObject } from './object-copy.js';
import { asLiveEntry } from './preview-entries.js';
import type { PublisherCore } from './publisher-core.js';
import type { CommitMigrationRequest, PrepareMigrationRequest } from './publisher-requests.js';
import { type PublishResult, isSiteReleaseId } from './publisher-types.js';
import {
  type ContentEntry,
  type ContentReleaseRecord,
  type EntryObject,
  type SiteReleaseId,
  type SiteReleaseRecord,
  PREVIEW_PREFIX,
  contentReleaseId,
  contentReleaseKey,
  contentReleaseRecord,
  entryObjectKeys,
  isSharedMediaKey,
  newSiteReleaseId,
  siteReleaseKey,
  withoutMarkdown,
} from './records.js';
import { refuseEntriesWithProblems } from './release-problems.js';
import { checkCollections, checkInputs } from './request-checks.js';
import type { PublisherSteps } from './step-types.js';
import { referencedObjects, uniqueByKey } from './upload-session.js';
import * as timings from '../observability/timings.js';
import type { Store } from '../store/types.js';

type PreviewBuild = ReturnType<typeof migrationPreviewBuild>;
type Order = ReturnType<typeof promotionOrder>;

/** The migration preview a commit was reviewed against must still be the current preview. */
export function migrationReview({ readRef }: Pick<PublisherSteps, 'readRef'>) {
  async function refuseChangedMigrationPreview(reviewed: SiteReleaseId): Promise<void> {
    const current = await readRef('preview');
    if (current?.ref.site_release === reviewed) return;
    throw new PublishError(
      'PUBLISH_PREVIEW_CHANGED',
      `The preview changed since it was reviewed: you reviewed ${reviewed}, the current preview is ${current ? current.ref.site_release : 'none'}. Prepare the migration again and review it. Live is unchanged.`,
    );
  }

  return { refuseChangedMigrationPreview };
}

export type PrepareMigrationSteps = Pick<PublisherSteps, 'newIntent' | 'progress' | 'guarded' | 'requireLive'> &
  Pick<PublisherSteps, 'readPreviewBase'> &
  ReturnType<typeof provenanceResolution> &
  Pick<PreviewBuild, 'buildMigrationPreview'>;

/** `migration prepare`: the migration preview of prepared code. */
export function prepareMigrationOp({ db, ts }: PublisherCore, steps: PrepareMigrationSteps) {
  const { newIntent, progress, guarded, requireLive, readPreviewBase, resolveProvenance, buildMigrationPreview } =
    steps;

  async function prepareMigration({
    codeRelease,
    add,
    remove,
    collections,
    sourceRevision,
    requestedBy,
    inputs: inputsRequest,
  }: PrepareMigrationRequest = {}): Promise<PublishResult> {
    const intent = newIntent('preview', { requestedBy, channel: 'preview' });
    intent.preview_mode = 'migration';
    intent.keeps_live_lookups = true;
    progress(intent, 'validating');
    return guarded(intent, async () => {
      if (!isCodeReleaseId(codeRelease))
        throw new PublishError('PUBLISH_BAD_REQUEST', '`codeRelease` must be a code release ID (cd_<64 hex>).');
      intent.code_release = codeRelease;
      if (sourceRevision != null || db.provenanceOf(codeRelease).length === 1)
        intent.source_revision = await resolveProvenance(codeRelease, sourceRevision);
      intent.collections = checkCollections(collections);
      const added = checkPageList(add, 'add');
      const removed = checkPageList(remove, 'remove');
      const inputs = checkInputs(inputsRequest);
      if (inputs) intent.inputs = inputs;
      const live = await requireLive();
      intent.live_base = { generation: live.ref.generation, site_release: live.srId };
      intent.base = await readPreviewBase();
      intent.pages = migrationPageSet(live, added, removed);
      db.saveIntent(intent, ts());

      return buildMigrationPreview(intent, codeRelease, { added, removed });
    });
  }

  return { prepareMigration };
}

/** An object of the reviewed preview, and whether it is a file of the media catalog. */
type ReviewedObject = EntryObject & { isOfCatalog: boolean };

// Every object the reviewed preview's entries name, as they name it (Markdown stays preview-only).
function reviewedObjects(reviewed: ContentReleaseRecord): ReviewedObject[] {
  const entries = Object.values(reviewed.entries).map(withoutMarkdown);
  const ofCatalog = catalogKeysOf(entries);
  const objects = uniqueByKey(entries.flatMap((entry) => entryObjectKeys(entry, PREVIEW_PREFIX)));
  return objects.map((object) => ({ ...object, isOfCatalog: ofCatalog.has(object.key) }));
}

// A shared media key is already where live reads it; a preview/ object (bodies, media of older previews) is
// copied to its live key.
// verifyExisting: a shared object is read and its SHA-256 compared, never proved by a cached ETag.
function objectToLive(
  store: Store,
  object: ReviewedObject,
  { onLive, verifyExisting }: { onLive: ReadonlySet<string>; verifyExisting: boolean },
): Promise<void> {
  const { key, digest, isOfCatalog } = object;
  if (isSharedMediaKey(key) && digest !== null) {
    return requireSharedObject(store, { key, digest, isOfCatalog }, { verifyExisting });
  }
  const liveKey = key.slice(PREVIEW_PREFIX.length);
  return copyPreviewObjectToLive(store, { key: liveKey, digest }, onLive, { verifyExisting });
}

export type MigrationTargetSteps = Pick<PublisherSteps, 'prepareIndexes' | 'progress' | 'forEachBounded'> &
  Pick<PublisherSteps, 'uploadIndexes' | 'upload' | 'checkDataLimit' | 'verifyExisting' | 'liveRedirects'> &
  Pick<PublisherSteps, 'releaseSitemap' | 'noteLeftOutPages' | 'liveLookups'>;

/** The prepared live site release of a migration: the reviewed preview's pair, copied to live keys. */
export function migrationTarget({ store, db, site, ts }: PublisherCore, steps: MigrationTargetSteps) {
  const { prepareIndexes, progress, forEachBounded, uploadIndexes, upload, checkDataLimit } = steps;

  async function buildMigrationTarget(
    intent: PublishIntent,
    live: LiveState,
    reviewed: { id: SiteReleaseId; sr: SiteReleaseRecord; cr: ContentReleaseRecord },
    artifact: CodeArtifact,
    redirects?: SiteReleaseRecord,
  ): Promise<void> {
    const entries: Record<string, ContentEntry> = {};
    for (const [entryPath, entry] of Object.entries(reviewed.cr.entries))
      entries[entryPath] = withoutMarkdown(asLiveEntry(entry));
    checkDataLimit(Object.values(entries)); // the site's limit now, before any copy to live
    // Bound pages carry their reviewed bindings.
    await refuseUnavailableBindings(store, Object.values(entries), forEachBounded);
    keepLinkedFiles(intent, Object.values(entries));
    const crRecord = contentReleaseRecord(entries, reviewed.cr.html_contract);
    const crId = contentReleaseId(crRecord);
    const builtIndexes = await prepareIndexes({ channel: 'live', entries, code: artifact });
    const srId = newSiteReleaseId();
    intent.target = {
      generation: live.ref.generation + 1,
      content_release: crId,
      code_release: artifact.id,
      site_release: srId,
    };
    const everyPath = new Set([
      ...Object.keys(live.cr.entries),
      ...Object.keys(entries),
      ...indexScope(live.sr, indexFields(builtIndexes)),
    ]);
    intent.invalidation = { urls: [...everyPath].sort(), all_html: true, state: 'not_started', attempts: 0 };
    db.saveIntent(intent, ts()); // the pair and its site release ID are stored before any upload

    progress(intent, 'uploading');
    const onLive = referencedObjects(live.cr, '');
    await timings.phase('upload.content', () =>
      forEachBounded(reviewedObjects(reviewed.cr), (object) =>
        objectToLive(store, object, { onLive, verifyExisting: steps.verifyExisting }),
      ),
    );
    await uploadIndexes(builtIndexes, '');
    await upload(putContentRelease(store, 'live', crId, crRecord), intent);
    const srRecord: SiteReleaseRecord = {
      schema: 'site-release/1',
      site,
      content_release: crId,
      code_release: artifact.id,
      html_contract: crRecord.html_contract,
      parent: live.srId,
      operation: {
        id: intent.operation_id,
        kind: 'site_migration',
        pages: [...intent.pages],
        ...(intent.collections ? { collections: [...intent.collections] } : {}),
      },
      created_at: ts(),
    };
    if (intent.source_revision) srRecord.source_revision = intent.source_revision;
    if (intent.source_repository) srRecord.source_repository = intent.source_repository;
    if (intent.code_sequence !== undefined) srRecord.code_sequence = intent.code_sequence;
    await steps.liveRedirects(intent, srRecord, live, entries, redirects);
    await steps.releaseSitemap(intent, srRecord, live, entries);
    await steps.noteLeftOutPages(intent, { code: srRecord.code_release, entries });
    await steps.liveLookups(intent, srRecord, live.sr, artifact.record);
    Object.assign(srRecord, indexFields(builtIndexes));
    await upload(putSiteRelease(store, 'live', srId, srRecord), intent);
    db.saveIntent(intent, ts(), 'prepared');
  }

  return { buildMigrationTarget };
}

export type CommitMigrationSteps = Pick<PublisherSteps, 'newIntent' | 'progress' | 'guarded' | 'requireLive'> &
  Pick<PublisherSteps, 'liveCode' | 'commitLoop' | 'selectMigrationLookups'> &
  ReturnType<typeof provenanceResolution> &
  Pick<ReturnType<typeof codeProvenance>, 'provenanceRepository'> &
  Pick<ReturnType<typeof codeRules>, 'refuseDefaultForSources'> &
  Pick<Order, 'setCodeBase' | 'orderPromotion'> &
  ReturnType<typeof migrationReview> &
  ReturnType<typeof migrationTarget> &
  ReturnType<typeof pendingStep>;

function recordSequence(intent: PublishIntent, sequence: CommitMigrationRequest['sequence']) {
  if (sequence == null) return;
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence <= 0) {
    throw new PublishError(
      'PUBLISH_BAD_REQUEST',
      '`sequence` must be a positive integer (the deployment ordering sequence).',
    );
  }
  intent.deploy_sequence = sequence;
}

function migrationRedirects(
  intent: PublishIntent,
  reviewed: { id: SiteReleaseId; sr: SiteReleaseRecord },
  live: SiteReleaseRecord,
  db: PublisherCore['db'],
  allowed: boolean,
  accept: boolean,
) {
  const review = db.committedPreview(reviewed.id);
  const report = review?.redirect_report;
  if (report) intent.redirect_report = report;
  if (reviewed.sr.redirects?.digest === live.redirects?.digest) return;
  let reason: string;
  if (!report?.accepted || (!reviewed.sr.redirects && report.rows)) {
    reason = report?.message ?? 'Preview a valid table first.';
  } else if (!allowed) reason = 'Publishing a changed table needs permission to publish content.';
  else if (report.omitted && !accept) reason = 'Review the omitted rows and confirm their omission.';
  else if (review?.redirect_base !== (live.redirects?.digest ?? null)) reason = 'Live redirects changed since review.';
  else return reviewed.sr;
  reportFallback(intent, 'Kept live redirects. ' + reason);
}

/** `migration commit`: the reviewed migration preview made live. */
export function commitMigrationOp(core: PublisherCore, steps: CommitMigrationSteps) {
  const { db, ts, readRecord } = core;
  const { newIntent, progress, guarded, requireLive, liveCode, commitLoop, resolveProvenance } = steps;
  const { provenanceRepository, refuseDefaultForSources, setCodeBase, orderPromotion } = steps;
  const { refuseChangedMigrationPreview, buildMigrationTarget, pending } = steps;

  async function readReviewedMigration(
    preview: SiteReleaseId,
    live: LiveState,
  ): Promise<{ id: SiteReleaseId; sr: SiteReleaseRecord; cr: ContentReleaseRecord }> {
    await refuseChangedMigrationPreview(preview);
    const sr = await readRecord('site-release', siteReleaseKey(preview, PREVIEW_PREFIX));
    if (sr.preview_update !== 'migration') {
      throw new PublishError(
        'PUBLISH_BAD_REQUEST',
        `Preview ${preview} was not prepared by a migration. Run \`migration prepare\` and review what it builds.`,
      );
    }
    const cr = await readRecord('content-release', contentReleaseKey(sr.content_release, PREVIEW_PREFIX));
    // The reviewed entries go live as they are: each bound version answers under the code's rules (§6.8).
    await refuseUnfitBindings(core, Object.values(cr.entries), sr.code_release);
    if (sr.live_site_release !== live.srId) await pending.refuseLiveChangesNotInPreview(sr, cr, live);
    return { id: preview, sr, cr };
  }

  async function commitMigration({
    preview,
    collections,
    acceptRedirectOmissions,
    mayPublishRedirects,
    sourceRevision,
    sequence,
    requestedBy,
  }: CommitMigrationRequest = {}): Promise<PublishResult> {
    const intent = newIntent('site_migration', { requestedBy });
    progress(intent, 'validating');
    return guarded(intent, async () => {
      if (!isSiteReleaseId(preview))
        throw new PublishError(
          'PUBLISH_BAD_REQUEST',
          '`preview` must be the preview release the migration prepared (sr_<32 hex>).',
        );
      recordSequence(intent, sequence);
      const live = await requireLive();
      setCodeBase(intent, live);
      const reviewed = await readReviewedMigration(preview, live);
      const redirects = migrationRedirects(
        intent,
        reviewed,
        live.sr,
        db,
        mayPublishRedirects !== false,
        acceptRedirectOmissions === true,
      );
      const codeRelease = reviewed.sr.code_release;
      intent.code_release = codeRelease;
      intent.migration = { preview, live_site_release: live.srId };
      intent.pages = Object.values(reviewed.cr.entries)
        .map((entry) => entry.page_id)
        .sort();
      intent.source_revision = await resolveProvenance(codeRelease, sourceRevision ?? reviewed.sr.source_revision);
      const sourceRepository = await provenanceRepository(codeRelease, intent.source_revision);
      if (sourceRepository) intent.source_repository = sourceRepository;
      await steps.selectMigrationLookups(intent, checkCollections(collections), { reviewed: reviewed.sr, live });
      db.saveIntent(intent, ts());

      const artifact = await liveCode.verify(intent.operation_id, codeRelease);
      refuseUnequalContracts(reviewed, artifact);
      refuseDefaultForSources(artifact.authoring);
      refuseEntriesWithProblems(reviewed.cr.entries);
      assertMigrationPair(reviewed.cr.entries, artifact);
      const ordered = await orderPromotion(intent, live);
      if (ordered) return ordered;
      await buildMigrationTarget(intent, live, reviewed, artifact, redirects);
      return commitLoop(intent);
    });
  }

  return { commitMigration };
}
