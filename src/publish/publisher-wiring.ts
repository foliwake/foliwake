// The steps of one publisher, wired, moved from index.ts createPublisher: the
// facts (`core`), the shared steps every operation picks from, then each group of operations built on
// the steps before it. Every factory gets the steps it names (`Pick<PublisherSteps, ...>`) from one
// growing set, under the same names it was handed one by one before.
import { catalogFileChecks } from './catalog-file-checks.js';
import { codeCapture, codeProvenance, codeRules, codeUpload, initOp, prepareCodeOp } from './code-capture.js';
import { codeTarget, promoteOp, promotionOrder, provenanceResolution } from './code-promote.js';
import { rebaseCodeOp } from './code-promote.js';
import { rollbackCodeOp } from './code-rollback.js';
import { compilationCodeReader } from './compilation-code.js';
import { codeDeclarations, contentTarget } from './content-target.js';
import type { PublishIntent, PublisherDatabase } from './db.js';
import { expectedPreview, reviewRecheck, reviewedPreviews } from './expected-version.js';
import { reviewedBindings } from './reviewed-bindings.js';
import { indexBuilds, indexObjects } from './index-steps.js';
import { liveLookupSteps } from './live-lookups.js';
import { lookupObjects } from './lookup-objects.js';
import { lookupCode } from './lookup-code.js';
import { lookupPictures } from './lookup-pictures.js';
import { lookupSelection } from './lookup-selection.js';
import { previewLookups } from './lookup-steps.js';
import { intentCreation, intentEvents, intentResults } from './intent-lifecycle.js';
import { createLiveCodeCheck } from './live-code.js';
import { liveStateSteps } from './live-state.js';
import { commitMigrationOp, migrationReview, migrationTarget, prepareMigrationOp } from './migration-op.js';
import { migrationPreviewBuild, migrationPreviewCommit, pendingStep, unpreviewStep } from './migration-preview.js';
import { dataLimit } from './data-limit.js';
import { documentRules } from './document-collections.js';
import { storeBlobs } from '../files/pointed.js';
import { pinPrepare } from './pin-prepare.js';
import { previewChecks, previewCopies } from './preview-compose.js';
import { previewComposition } from './preview-composition.js';
import { previewContent, previewReads, previewSiteRelease, rebasePreviewOp } from './preview-op.js';
import { previewOp } from './preview-request.js';
import { precommitSteps, publishOp, rollbackOp, unpublishOp } from './publish-op.js';
import { publicFiles } from './public-files.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublisherSettings } from './publisher-settings.js';
import type { PublishResult } from './publisher-types.js';
import { boundedUploads, writeReceipts } from './receipts.js';
import { type TrustedRecords, createRecordReader, trustRecord } from './records.js';
import { redirectSteps } from './redirect-steps.js';
import { languageLinkSteps } from './language-links.js';
import { sitemapSteps } from './sitemap-steps.js';
import { createUploadSession } from './upload-session.js';
import { withdrawOp } from './withdraw-op.js';

/** The facts of one publisher over its store and state database. */
export function publisherCore(db: PublisherDatabase, settings: PublisherSettings): PublisherCore {
  const { store, site, now, records } = settings;
  const readStoredRecord = createRecordReader(store, records);
  // Release records by kind; the trust assertion is records.ts trustRecord.
  const readRecord = async <K extends keyof TrustedRecords>(kind: K, key: string): Promise<TrustedRecords[K]> =>
    trustRecord(kind, await readStoredRecord(key));
  const ts = () => now().toISOString();
  const nowMs = () => now().getTime();
  return { store, db, site, now, ts, nowMs, readStoredRecord, readRecord };
}

type CommitLoop = (intent: PublishIntent) => Promise<PublishResult>;

/** The steps every operation picks from; `commitLoop` is the late-bound commit point (index.ts). */
export function sharedSteps(core: PublisherCore, settings: PublisherSettings, commitLoop: CommitLoop) {
  const { store, readStoredRecord } = core;
  const { hooks, onProgress, liveOrigin, objectConcurrency, verifyExisting, deliveryCeiling } = settings;
  // Code ID -> what content is compiled with: block definitions, templates, compilation policy, reference tables.
  const compilation = compilationCodeReader(store, readStoredRecord);
  const { forEachBounded } = boundedUploads(objectConcurrency);
  const uploadSession = (expected?: ReadonlySet<string>) => createUploadSession(store, expected, { verifyExisting });
  // Who closes every page when the code has no access rules: a delivery by a Worker.
  const closedWithoutRules = deliveryCeiling !== null;
  const indexes = indexBuilds(core);
  const pictures = lookupPictures(core, settings);
  const lookups = { ...lookupCode(core, settings.collections, { forEachBounded, ...pictures }), ...indexes };
  const steps = {
    closedWithoutRules,
    ...compilation,
    ...redirectSteps(core, settings, compilation),
    ...liveStateSteps(core),
    ...writeReceipts(),
    forEachBounded,
    ...intentResults(core),
    ...intentEvents({ hooks, onProgress }),
    ...intentCreation(core, liveOrigin),
    uploadSession,
    verifyExisting,
    ...dataLimit(settings.data, settings.fileCeilings, deliveryCeiling),
    ...catalogFileChecks(store, { forEachBounded, delivery: deliveryCeiling }),
    ...publicFiles(core, deliveryCeiling),
    // Code going live is checked file by file by its operation, and again before a CAS a recovery
    // resends (live-code.ts).
    liveCode: createLiveCodeCheck(store, compilation.rememberSettings),
    ...indexObjects(store, forEachBounded),
    ...lookups,
    ...previewLookups(core, lookups),
    ...lookupSelection(core, lookups),
    ...liveLookupSteps(core, lookups),
    ...lookupObjects(core, { forEachBounded, verifyExisting }),
    ...sitemapSteps(core, { ...compilation, uploadSession, forEachBounded, closedWithoutRules }),
    ...languageLinkSteps(core, { ...compilation, closedWithoutRules }),
    ...codeDeclarations(store),
    commitLoop,
  };
  return { ...steps, ...contentTarget(core, steps) };
}

type Shared = ReturnType<typeof sharedSteps>;

/** Code capture and the code operations: init, prepare, promote, its rebase, rollback. */
export function codeOperations(core: PublisherCore, shared: Shared, settings: PublisherSettings) {
  const { cwd, repository, sourcePlugins, collections } = settings;
  const rules = { ...codeRules({ sourcePlugins, policyOf: shared.policyOf }), ...documentRules(core, collections) };
  const capture = codeCapture(core, { ...shared, ...rules, cwd, repository });
  const provenance = codeProvenance(core, shared);
  const steps = { ...shared, ...rules, ...capture, ...provenance };
  const upload = codeUpload(core, steps);
  const promotion = {
    ...steps,
    ...upload,
    ...provenanceResolution(core),
    ...promotionOrder(core, steps),
    ...codeTarget(core, steps),
  };
  return {
    ...promotion,
    ...initOp(core, promotion),
    ...prepareCodeOp(core, promotion),
    ...promoteOp(core, promotion),
    ...rebaseCodeOp(core, promotion),
    ...rollbackCodeOp(core, promotion),
  };
}

type Code = ReturnType<typeof codeOperations>;

/** How a reviewed publication tells a table-only sync (collections/snapshot-change.ts); null: it does not. */
function tableOnlyChangeOf(collections: PublisherSettings['collections']) {
  const check = collections?.tableOnlyChange;
  return check === undefined ? null : check.bind(collections);
}

/** Content operations on live (publish, unpublish, withdraw, rollback) and the checks of a reviewed preview. */
export function contentOperations(core: PublisherCore, code: Code, settings: PublisherSettings) {
  const { cwd, root, sourceRoots, pinWithLinks, mapper, dbPath, imageResize, imageLoading, data, collections } =
    settings;
  const { assets, deliveryCeiling } = settings;
  const pinImages = { imageResize, imageLoading };
  const blobs = storeBlobs(core.store, settings.verifyExisting ?? false);
  const pinned = { cwd, contentRoot: root, sourceRoots, pinWithLinks, known: settings.known };
  const pinSettings = { ...pinned, mapper, dbPath, ...pinImages, data, blobs };
  const pinWith = { ...pinSettings, collections, assets, deliveryCeiling };
  const reviewed = reviewedPreviews(core);
  const migration = migrationReview(code);
  const tableOnlyChange = tableOnlyChangeOf(collections);
  const redirectChange = tableOnlyChangeOf(settings.redirects?.tables ?? null);
  const steps = {
    ...code,
    ...pinPrepare(core, pinWith, code),
    ...precommitSteps(core),
    ...reviewed,
    ...expectedPreview(core, { ...code, ...reviewed, tableOnlyChange, redirectChange }),
    ...reviewedBindings(core, code),
    ...migration,
    ...reviewRecheck(core, { ...code, ...migration, settingsDelivery: settings.settingsDelivery }),
  };
  return {
    ...steps,
    ...publishOp(core, steps),
    ...unpublishOp(steps),
    ...withdrawOp(core, steps),
    ...rollbackOp(core, steps),
  };
}

type Content = ReturnType<typeof contentOperations>;

/** The preview channel's steps: copies of live, checks, composition, writes, its rebase and reads. */
export function previewOperations(core: PublisherCore, content: Content) {
  const steps = {
    ...content,
    ...previewCopies(core, content),
    ...previewChecks(core, content),
    ...previewComposition(core, content),
  };
  const writes = {
    ...steps,
    ...previewContent(core, steps),
    ...previewSiteRelease(core, steps),
  };
  return {
    ...writes,
    ...rebasePreviewOp(core, writes),
    ...previewReads(core, writes),
  };
}

type Preview = ReturnType<typeof previewOperations>;

// Whole-site migration: every page rebuilt against prepared code (a new contract, a new default
// dialect, or simply new code), as a preview; commit makes
// exactly that pair live with one conditional write of refs/live.json, recompiling nothing. With it,
// unpreview, new code waiting in preview (pending), and the preview operation that keeps it.
export function migrationOperations(core: PublisherCore, preview: Preview) {
  const commit = { ...preview, ...migrationPreviewCommit(core, preview) };
  const build = { ...commit, ...migrationPreviewBuild(core, commit) };
  const steps = { ...build, ...unpreviewStep(core, build), ...pendingStep(core, build) };
  return {
    ...steps,
    ...previewOp(core, steps),
    ...prepareMigrationOp(core, steps),
    ...commitMigrationOp(core, { ...steps, ...migrationTarget(core, steps) }),
  };
}
