// The preview operation's writes and its rebase (contract §3.4), moved from
// index.ts: a composed preview's content release and site release, the rebase after a lost preview CAS,
// the code a preview is compiled against, and the current preview version. preview itself is in
// preview-request.ts.
import { putContentRelease, putSiteRelease } from '@foliwake/versioned-repository/foliwake-records';

import { isCodeReleaseId, verifyCodeArtifact } from './code.js';
import type { codeRules } from './code-capture.js';
import type { IntentTarget, PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { reviewedPreviews } from './expected-version.js';
import { required } from './facts.js';
import type { EligibilityParent } from './eligibility-step.js';
import { indexFields } from './index-steps.js';
import { MAX_REBASES } from './intent-lifecycle.js';
import type { LiveState } from './live-state.js';
import type { PreviewComposition, previewChecks, previewCopies } from './preview-compose.js';
import type { PublisherCore } from './publisher-core.js';
import type { PreviewVersion, PublishResult } from './publisher-types.js';
import {
  type CodeReleaseId,
  type ContentEntry,
  type ContentReleaseId,
  type SiteReleaseId,
  type SiteReleaseRecord,
  HTML_CONTRACT,
  PREVIEW_PREFIX,
  contentReleaseId,
  contentReleaseKey,
  contentReleaseRecord,
  entryObjectKeys,
  isSharedMediaKey,
  newSiteReleaseId,
  siteReleaseKey,
} from './records.js';
import type { PreparedEntry } from './snapshot.js';
import type { PublisherSteps } from './step-types.js';
import { uniqueByKey } from './upload-session.js';
import * as timings from '../observability/timings.js';

export type PreviewContentSteps = Pick<
  PublisherSteps,
  'uploadSession' | 'forEachBounded' | 'upload' | 'checkDataLimit'
> &
  ReturnType<typeof previewCopies> &
  ReturnType<typeof previewChecks>;

/** The uploads and the content release of a composed preview. */
export function previewContent({ store }: PublisherCore, steps: PreviewContentSteps) {
  const { uploadSession, forEachBounded, upload, checkDataLimit } = steps;
  const { copyToPreview, requireLiveMedia, previewReferences } = steps;
  const { verifyKept, verifyInherited, trustedBaseObjects } = steps;

  // Uploads of a composed preview (copies of live, then the prepared pages, then a check of kept
  // objects) and its content release; returns the content release ID. Create-only throughout.
  async function writePreviewContent(
    intent: PublishIntent,
    live: LiveState,
    composition: PreviewComposition,
    prepared: readonly PreparedEntry[],
  ): Promise<ContentReleaseId> {
    checkDataLimit(Object.values(composition.entries)); // before any upload, on every attempt
    timings.count('pages.from-live', composition.fromLive.length);
    timings.count('pages.kept', composition.kept.length);
    const references = await previewReferences(intent);
    const session = uploadSession(references);
    const base = required(intent.base, 'base', intent).site_release;
    const trusted = trustedBaseObjects(base, references);
    await timings.phase('upload.copy-live', () =>
      forEachBounded(liveBodiesOf(composition.fromLive), (object) => copyToPreview(object, session, trusted)),
    );
    await timings.phase('verify.live-media', () =>
      forEachBounded(liveMediaOf(composition.fromLive), (object) => requireLiveMedia(object, session, trusted)),
    );
    await timings.phase('upload.content', () =>
      forEachBounded(
        prepared.flatMap((p) => p.uploads),
        (item) => session.put(item.key, item.bytes, item.contentType),
      ),
    );
    await timings.phase('verify.kept', () => verifyKept(composition.kept, session, base));
    await timings.phase('verify.markdown', () => verifyInherited(composition.inherited, session, trusted));
    const crRecord = contentReleaseRecord(composition.entries, HTML_CONTRACT);
    if (live.cd.html_contract !== crRecord.html_contract) {
      throw new PublishError(
        'INCOMPATIBLE_HTML_CONTRACT',
        `Content html_contract ${crRecord.html_contract} does not match code release ${live.sr.code_release} (${live.cd.html_contract}).`,
      );
    }
    const crId = contentReleaseId(crRecord);
    await upload(putContentRelease(store, 'preview', crId, crRecord), intent);
    return crId;
  }

  return { writePreviewContent };
}

// The objects of live entries a preview copies under preview/: their bodies. Their media keys are shared.
function liveBodiesOf(entries: readonly ContentEntry[]) {
  const objects = entries.flatMap((entry) => entryObjectKeys(entry, ''));
  return uniqueByKey(objects.filter((object) => !isSharedMediaKey(object.key)));
}

// The shared media keys of live entries a preview lists as they are: checked in place, never copied.
function liveMediaOf(entries: readonly ContentEntry[]) {
  const objects = entries.flatMap((entry) => entryObjectKeys(entry, ''));
  return uniqueByKey(objects.filter((object) => isSharedMediaKey(object.key)));
}

export type PreviewReleaseSteps = Pick<
  PublisherSteps,
  'prepareIndexes' | 'uploadIndexes' | 'upload' | 'attachEligibility'
>;

/** The preview site release of an intent's content and code pair. */
export function previewSiteRelease(
  core: PublisherCore,
  { prepareIndexes, uploadIndexes, upload, attachEligibility }: PreviewReleaseSteps,
) {
  const { store, db, site, ts, readRecord } = core;

  // The preview release the new one names as `parent` (intent.base), or null for the first preview.
  async function previewParent(id: SiteReleaseId | null): Promise<EligibilityParent | null> {
    if (id === null) return null;
    return { id, record: await readRecord('site-release', siteReleaseKey(id, PREVIEW_PREFIX)) };
  }

  // Preview site release for the intent's content release, parented on the
  // current preview reference (intent.base). New ID on every (re)build.
  // `release` is the content/code pair of this preview.
  async function preparePreviewSiteRelease(
    intent: PublishIntent,
    release: Pick<IntentTarget, 'content_release' | 'code_release'> = required(intent.target, 'target', intent),
  ): Promise<void> {
    const base = required(intent.base, 'base', intent);
    // Query indexes of the preview's content and pinned code, under preview/ (query-index.md §2).
    const previewContent = () =>
      readRecord('content-release', contentReleaseKey(release.content_release, PREVIEW_PREFIX));
    const previewEntries = async () => (await previewContent()).entries;
    const builtIndexes = await prepareIndexes(previewEntries, release.code_release, intent);
    intent.target = {
      generation: base.generation + 1,
      content_release: release.content_release,
      code_release: release.code_release,
      site_release: newSiteReleaseId(),
    };
    db.saveIntent(intent, ts());
    const srRecord: SiteReleaseRecord = {
      schema: 'site-release/1',
      site,
      content_release: intent.target.content_release,
      code_release: intent.target.code_release,
      html_contract: HTML_CONTRACT,
      parent: base.site_release,
      operation: { id: intent.operation_id, kind: 'preview', pages: [...intent.pages] },
      live_site_release: required(intent.live_base, 'live_base', intent).site_release,
      created_at: ts(),
    };
    if (intent.preview_mode === 'selected') {
      srRecord.preview_update = 'selected';
      if (base.site_release !== null) srRecord.retained_from = base.site_release;
    }
    if (intent.preview_mode === 'migration')
      Object.assign(
        srRecord,
        { preview_update: 'migration' },
        intent.source_revision ? { source_revision: intent.source_revision } : {},
      );
    if (intent.preview_code && intent.preview_code !== release.code_release)
      srRecord.prepared_for_code = intent.preview_code;
    await uploadIndexes(builtIndexes, PREVIEW_PREFIX);
    Object.assign(srRecord, indexFields(builtIndexes));
    // The preview parent's sets and this preview's content; code only for a migration preview (§6.1).
    const parent = await previewParent(base.site_release);
    const content = await previewContent();
    await attachEligibility(intent, srRecord, { channel: 'preview', parent, content });
    await upload(putSiteRelease(store, 'preview', intent.target.site_release, srRecord), intent);
    db.saveIntent(intent, ts(), 'prepared');
  }

  return { preparePreviewSiteRelease };
}

export type RebasePreviewSteps = Pick<PublisherSteps, 'terminal' | 'readPreviewBase' | 'walkChain' | 'requireLive'> &
  Pick<PublisherSteps, 'commitLoop'> &
  Pick<ReturnType<typeof previewContent>, 'writePreviewContent'> &
  Pick<ReturnType<typeof previewSiteRelease>, 'preparePreviewSiteRelease'> & {
    composePreview: (
      intent: PublishIntent,
      live: LiveState,
      options?: { recheck?: boolean },
    ) => Promise<PreviewComposition>;
  };

// A lost preview CAS: another preview committed meanwhile (§6.3 for the preview channel).
// - full: its content does not depend on earlier previews, so only parent and generation
//   change — unless a selected-page update was committed in between: a full preview pinned
//   before it would silently undo it, so this ends in `conflict` (re-run the full preview).
// - selected: composed again on the new preview and current live from the stored pinned
//   entries (their uploads are done); a prepared page another update changed meanwhile → conflict.
// - no preview_mode (not a preview operation): never re-interpreted → conflict.
export function rebasePreviewOp({ db, ts }: PublisherCore, steps: RebasePreviewSteps) {
  const { terminal, readPreviewBase, walkChain, requireLive, commitLoop } = steps;
  const { composePreview, writePreviewContent, preparePreviewSiteRelease } = steps;

  async function rebasePreview(intent: PublishIntent): Promise<PublishResult> {
    intent.rebase_count += 1;
    if (intent.rebase_count > MAX_REBASES) {
      return terminal(
        intent,
        'failed',
        'PUBLISH_REBASE_LIMIT',
        `refs/preview.json kept changing (${MAX_REBASES} rebases); re-run the preview.`,
      );
    }
    if (intent.preview_mode === undefined) {
      return terminal(
        intent,
        'conflict',
        'PUBLISH_CONFLICT',
        'Another preview was saved before this one could commit, and this operation records no preview mode, so it cannot be combined with it safely. Run the preview again; the current preview is unchanged.',
      );
    }
    if (intent.preview_mode === 'migration') {
      return terminal(
        intent,
        'conflict',
        'PUBLISH_CONFLICT',
        'Another preview was saved while this migration was prepared. Prepare it again; the current preview is unchanged.',
      );
    }
    const previous = required(intent.base, 'base', intent).site_release;
    intent.base = await readPreviewBase();
    db.saveIntent(intent, ts());
    if (intent.preview_mode === 'full') {
      const current = intent.base.site_release;
      if (current !== null) {
        const chain = await walkChain(current, previous, PREVIEW_PREFIX);
        const update = chain.visited.find((item) => item.record.preview_update === 'selected');
        if (update) {
          return terminal(
            intent,
            'conflict',
            'PUBLISH_CONFLICT',
            `A selected-page preview update (${update.id}, pages ${update.record.operation.pages.join(', ') || 'none'}) was saved while this full preview was prepared; this full preview could undo it. Run the full preview again; the current preview is unchanged.`,
          );
        }
      }
      await preparePreviewSiteRelease(intent);
      return commitLoop(intent);
    }
    const live = await requireLive();
    intent.live_base = { generation: live.ref.generation, site_release: live.srId };
    let composition: PreviewComposition;
    try {
      composition = await composePreview(intent, live, { recheck: true });
    } catch (error) {
      if (error instanceof PublishError && (error.code === 'PUBLISH_CONFLICT' || error.code === 'PUBLISH_PATH_TAKEN'))
        return terminal(intent, 'conflict', error.code, error.message);
      throw error;
    }
    db.saveIntent(intent, ts());
    // the prepared uploads were written before the first CAS
    const crId = await writePreviewContent(intent, live, composition, []);
    await preparePreviewSiteRelease(intent, { content_release: crId, code_release: live.sr.code_release });
    return commitLoop(intent);
  }

  return { rebasePreview };
}

export type PreviewReadSteps = Pick<PublisherSteps, 'readRef' | 'readLiveRef'> &
  Pick<ReturnType<typeof reviewedPreviews>, 'previewIntentOf'> &
  Pick<ReturnType<typeof codeRules>, 'refuseDefaultForSources'>;

/** The code a preview is compiled against, and the current preview version. */
export function previewReads({ store, readRecord }: PublisherCore, steps: PreviewReadSteps) {
  const { readRef, readLiveRef, previewIntentOf, refuseDefaultForSources } = steps;

  // The code a preview is compiled against: live code, unless the caller names prepared code.
  async function previewCompilation(
    compilationCode: string | null | undefined,
    live: LiveState,
  ): Promise<CodeReleaseId> {
    if (compilationCode === undefined || compilationCode === null) return live.sr.code_release;
    if (!isCodeReleaseId(compilationCode)) {
      throw new PublishError('PUBLISH_BAD_REQUEST', '`compilationCode` must be a full code release ID (cd_<64 hex>).');
    }
    const artifact = await verifyCodeArtifact(store, compilationCode);
    refuseDefaultForSources(artifact.authoring);
    if (artifact.record.html_contract !== live.cd.html_contract) {
      throw new PublishError(
        'INCOMPATIBLE_HTML_CONTRACT',
        `Code release ${compilationCode} supports html_contract ${artifact.record.html_contract}, not ${live.cd.html_contract}.`,
      );
    }
    return compilationCode;
  }

  const previewVersion = async (): Promise<PreviewVersion | null> => {
    const current = await readRef('preview');
    if (!current) return null;
    const made = previewIntentOf(current.ref.site_release);
    const sr = await readRecord('site-release', siteReleaseKey(current.ref.site_release, PREVIEW_PREFIX));
    const live = await readLiveRef();
    const liveCode = live
      ? (await readRecord('site-release', siteReleaseKey(live.ref.site_release))).code_release
      : null;
    return {
      site_release: current.ref.site_release,
      generation: current.ref.generation,
      committed_at: current.ref.committed_at,
      pages: made ? [...made.pages] : null,
      inputs: made?.inputs ?? null,
      code_release: sr.code_release,
      live_code_release: liveCode,
      ...(sr.prepared_for_code ? { prepared_for_code: sr.prepared_for_code } : {}),
      ...(sr.preview_update ? { preview_update: sr.preview_update } : {}),
      ...(sr.source_revision ? { source_revision: sr.source_revision } : {}),
    };
  };

  return { previewCompilation, previewVersion };
}
