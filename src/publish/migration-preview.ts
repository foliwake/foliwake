// The migration preview, moved from index.ts with the whole-site migration section: the pages of a
// migration prepared against its code and committed as the preview, and the publisher's steps wired
// into unpreview.ts (page unpreview) and pending-preview.ts (new code waiting in preview).
import { noteBoundPages, snapshotItem } from './preview-evidence.js';
import { putContentRelease } from '@foliwake/versioned-repository/foliwake-records';

import { type CodeArtifact, verifyCodeArtifact } from './code.js';
import {
  type MigrationPins,
  changedPictures,
  migrationPins,
  picturesNote,
  refreshedData,
  refreshWarnings,
} from './migration-data.js';
import type { codeRules } from './code-capture.js';
import type { PinnedVersions } from '../collections/stored-versions.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import {
  assertMigrationPair,
  describeMigration,
  migrationPageSet,
  refuseOtherContractCode,
  refuseUnequalContracts,
} from './migration-rules.js';
import { pendingPreviewOps, succeeded } from './pending-preview.js';
import type { PreviewComposition, previewChecks, previewCopies } from './preview-compose.js';
import type { RebasePreviewSteps, previewSiteRelease } from './preview-op.js';
import type { precommitSteps } from './publish-op.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublishResult } from './publisher-types.js';
import {
  type CodeReleaseId,
  type ContentEntry,
  type KeyPrefix,
  PREVIEW_PREFIX,
  contentReleaseId,
  contentReleaseKey,
  contentReleaseRecord,
  siteReleaseKey,
} from './records.js';
import { withoutProblems } from './release-problems.js';
import type { PreparedEntry } from './snapshot.js';
import type { PublisherSteps } from './step-types.js';
import { unpreviewOp } from './unpreview.js';
import { noteUnreadBlocks } from './unread-block-warnings.js';
import { putUpload } from './upload-session.js';
import * as timings from '../observability/timings.js';

/** index.ts pinAndPrepare: the pinned content root's pages prepared against a code release. */
type PinAndPrepare = {
  pinAndPrepare: (
    intent: PublishIntent,
    options: {
      pageIds: string[] | null;
      keyPrefix: KeyPrefix;
      compilation: CodeReleaseId;
      pinned?: ReadonlyMap<string, PinnedVersions>;
    },
  ) => Promise<{ prepared: PreparedEntry[]; sourcePages: string[] }>;
};
type PreviewCommit = ReturnType<typeof migrationPreviewCommit>;
type PreviewBuild = ReturnType<typeof migrationPreviewBuild>;

/** The pages of a migration, and the migration preview they are committed as. */
export function migrationPreviewCommit(core: PublisherCore, steps: MigrationPreviewCommitSteps) {
  const { store, db, ts } = core;
  const { pinAndPrepare, progress, uploadSession, previewReferences, forEachBounded, verifyKept, upload } = steps;
  const { checkDataLimit, requireCatalogFiles, publicFilesNote } = steps;
  const { preparePreviewSiteRelease, commitLoop } = steps;

  // `pinned`: the live versions each page is built from (migration-data.ts migrationPins).
  async function prepareMigrationEntries(
    intent: PublishIntent,
    codeRelease: CodeReleaseId,
    pinned: ReadonlyMap<string, PinnedVersions>,
  ): Promise<{ prepared: PreparedEntry[]; sourcePages: string[] }> {
    const mode = { pageIds: intent.pages, keyPrefix: PREVIEW_PREFIX as KeyPrefix, compilation: codeRelease };
    try {
      // Always pinned, also with no pins: a page of a migration binds exactly what it is built from.
      return await timings.phase('content.prepare', () => pinAndPrepare(intent, { ...mode, pinned }));
    } catch (error) {
      if (!(error instanceof PublishError) || error.code !== 'PUBLISH_PAGE_NOT_FOUND') throw error;
      throw new PublishError(
        'PUBLISH_PAGE_NOT_FOUND',
        `${error.message} A migration rebuilds every live page: restore its source, or name it in remove. A new page must exist to be added. Nothing changed.`,
      );
    }
  }

  // The prepared pages uploaded and `entries` committed as the migration preview (kept entries' preview objects
  // verified). The message of one that landed is what the prepared pages have to say, if anything.
  async function commitMigrationPreview(
    intent: PublishIntent,
    prepared: readonly PreparedEntry[],
    entries: Record<string, ContentEntry>,
    artifact: CodeArtifact,
    kept: PreviewComposition['kept'],
  ): Promise<PublishResult> {
    checkDataLimit(Object.values(entries)); // before any upload
    await requireCatalogFiles(intent, Object.values(entries));
    intent.snapshot = prepared.map(snapshotItem);
    db.saveIntent(intent, ts());
    progress(intent, 'uploading');
    const session = uploadSession(await previewReferences(intent));
    await timings.phase('upload.content', () =>
      forEachBounded(
        prepared.flatMap((p) => p.uploads),
        (item) => putUpload(session, item),
      ),
    );
    await timings.phase('verify.kept', () => verifyKept(kept, session));
    const crRecord = contentReleaseRecord(entries, artifact.record.html_contract);
    noteBoundPages(intent, Object.values(entries));
    const crId = contentReleaseId(crRecord);
    await upload(putContentRelease(store, 'preview', crId, crRecord), intent);
    await timings.phase('records', () =>
      preparePreviewSiteRelease(intent, { content_release: crId, code_release: artifact.id }),
    );
    const publicNote = await publicFilesNote(artifact.id, prepared); // it reads the store: before the commit
    const out = await commitLoop(intent);
    if (!succeeded(out)) return out;
    out.message = publicNote.join(' ');
    noteUnreadBlocks(out, prepared);
    return out;
  }

  return { prepareMigrationEntries, commitMigrationPreview };
}

export type MigrationPreviewCommitSteps = PinAndPrepare &
  Pick<PublisherSteps, 'progress' | 'uploadSession' | 'forEachBounded' | 'upload' | 'commitLoop'> &
  Pick<PublisherSteps, 'checkDataLimit' | 'requireCatalogFiles' | 'publicFilesNote'> &
  Pick<ReturnType<typeof previewCopies>, 'previewReferences'> &
  Pick<ReturnType<typeof previewChecks>, 'verifyKept'> &
  ReturnType<typeof previewSiteRelease>;

export type MigrationPreviewBuildSteps = PreviewCommit & Pick<ReturnType<typeof codeRules>, 'refuseDefaultForSources'>;

/** A migration preview built: every page of the intent rebuilt against the prepared code. */
export function migrationPreviewBuild(core: PublisherCore, steps: MigrationPreviewBuildSteps) {
  const { store, readRecord } = core;
  const { refuseDefaultForSources, prepareMigrationEntries, commitMigrationPreview } = steps;

  // The live entries a migration starts from: what its pages are pinned to and compared with.
  async function liveEntries(intent: PublishIntent): Promise<ContentEntry[]> {
    const live = intent.live_base?.site_release;
    if (!live) return [];
    const sr = await readRecord('site-release', siteReleaseKey(live));
    return Object.values((await readRecord('content-release', contentReleaseKey(sr.content_release))).entries);
  }

  // The prepared pages whose data was read again are listed on the operation (structured-content.md §6.8).
  type Refresh = { live: ContentEntry[]; why: MigrationPins['why']; codeRelease: CodeReleaseId };
  function noteRefreshed(intent: PublishIntent, prepared: PreparedEntry[], { live, why, codeRelease }: Refresh) {
    const refreshed = refreshedData(
      live,
      prepared.map((p) => p.entry),
    );
    const warnings = refreshWarnings(refreshed, why, codeRelease);
    if (warnings.length > 0) intent.block_warnings = warnings;
    else delete intent.block_warnings;
  }

  const checkedArtifact = async (code: CodeReleaseId): Promise<CodeArtifact> =>
    verifyCodeArtifact(store, code).then(
      (artifact) => (refuseOtherContractCode(artifact), refuseDefaultForSources(artifact.authoring), artifact),
    );

  // Every page of `intent.pages` rebuilt against `codeRelease` as the preview (preview_mode `migration`).
  async function buildMigrationPreview(
    intent: PublishIntent,
    codeRelease: CodeReleaseId,
    { added, removed }: { added: readonly string[]; removed: readonly string[] },
  ): Promise<PublishResult> {
    const artifact = await checkedArtifact(codeRelease);
    const live = await liveEntries(intent);
    const { pins, why } = await migrationPins(core, live, intent.pages, codeRelease);
    const { prepared, sourcePages } = await prepareMigrationEntries(intent, codeRelease, pins);
    noteRefreshed(intent, prepared, { live, why, codeRelease });
    timings.count('pages.built', prepared.length);
    const entries: Record<string, ContentEntry> = {};
    for (const p of prepared) entries[p.path] = p.entry;
    assertMigrationPair(withoutProblems(entries), artifact); // pages with problems are shown, and refused by the commit
    const out = await commitMigrationPreview(intent, prepared, entries, artifact, []);
    if (!succeeded(out)) return out; // a conflict or an unknown outcome says itself what to do
    const built = new Set(intent.pages);
    const leftOut = sourcePages.filter((pageId) => !built.has(pageId));
    const pictures = changedPictures(
      live,
      prepared.map((p) => p.entry),
    );
    const notes = [...picturesNote(pictures), ...(out.message ? [out.message] : [])];
    out.message = [describeMigration(prepared.length, removed, added, leftOut), ...notes].join(' ');
    return out;
  }

  return { checkedArtifact, buildMigrationPreview };
}

export type UnpreviewSteps = Pick<PublisherSteps, 'newIntent' | 'guarded' | 'progress' | 'requireLive'> &
  Pick<PublisherSteps, 'readPreviewBase' | 'commitLoop'> &
  Pick<RebasePreviewSteps, 'composePreview' | 'writePreviewContent' | 'preparePreviewSiteRelease'> &
  Pick<ReturnType<typeof precommitSteps>, 'registerPrecommit' | 'precommits'>;

/** `page unpreview` (unpreview.ts) through this publisher's own steps. */
export function unpreviewStep({ db, ts, readRecord }: PublisherCore, steps: UnpreviewSteps) {
  const { newIntent, guarded, progress, requireLive, readPreviewBase, commitLoop } = steps;
  const { composePreview, writePreviewContent, preparePreviewSiteRelease, registerPrecommit, precommits } = steps;

  // A page out of the preview, live untouched (src/publish/unpreview.ts), through this publisher's own steps.
  const unpreview = unpreviewOp<LiveState, PreviewComposition>({
    newIntent: (requestedBy) => newIntent('preview', { requestedBy, channel: 'preview' }),
    guarded,
    progress,
    readRecord,
    requireLive,
    readPreviewBase,
    save: (intent) => db.saveIntent(intent, ts()),
    prepare: preparePreviewSiteRelease,
    compose: (intent, live) => composePreview(intent, live),
    write: (intent, live, composition) => writePreviewContent(intent, live, composition, []),
    registerPrecommit: (intent, check) => registerPrecommit(intent, check, undefined),
    commit: (intent) => commitLoop(intent).finally(() => precommits.delete(intent.operation_id)),
  });

  return { unpreview };
}

export type PendingSteps = PinAndPrepare &
  Pick<PublisherSteps, 'requireLive' | 'walkChain'> &
  Pick<PreviewCommit, 'commitMigrationPreview'> &
  PreviewBuild;

/** New code waiting in preview (pending-preview.ts) through this publisher's own steps. */
export function pendingStep({ db, ts, readRecord }: PublisherCore, steps: PendingSteps) {
  const { pinAndPrepare, requireLive, walkChain, checkedArtifact, buildMigrationPreview, commitMigrationPreview } =
    steps;

  // New code waiting in preview (src/publish/pending-preview.ts), through this publisher's own steps.
  const pending = pendingPreviewOps<LiveState>({
    readRecord,
    requireLive,
    checkedArtifact,
    walkChain: (from, stopAt) => walkChain(from, stopAt),
    save: (intent) => db.saveIntent(intent, ts()),
    checkPair: (entries, artifact, reviewed) => (
      reviewed && refuseUnequalContracts(reviewed, artifact),
      assertMigrationPair(entries, artifact)
    ),
    prepare: async (intent, pageIds, code) =>
      (
        await timings.phase('content.prepare', () =>
          pinAndPrepare(intent, { pageIds, keyPrefix: PREVIEW_PREFIX, compilation: code }),
        )
      ).prepared,
    pageSet: migrationPageSet,
    rebuild: buildMigrationPreview,
    commitPreview: commitMigrationPreview,
  });

  return { pending };
}
