// The preview operation (contract §3.4), moved from index.ts: a full or
// selected preview prepared from the content root, composed with live (and the current preview), uploaded
// under preview/ and committed to refs/preview.json. New code waiting in preview keeps it (pending).
import { snapshotItem } from './preview-evidence.js';
import type { PublishIntent, SkippedPage } from './db.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import type { pendingStep } from './migration-preview.js';
import { succeeded } from './pending-preview.js';
import type { pinPrepare } from './pin-prepare.js';
import type { previewComposition } from './preview-composition.js';
import type { previewContent, previewReads, previewSiteRelease } from './preview-op.js';
import { checkPages, type precommitSteps } from './publish-op.js';
import type { PublisherCore } from './publisher-core.js';
import type { PreviewRequest } from './publisher-requests.js';
import { type PublishResult, isSiteReleaseId } from './publisher-types.js';
import { type CodeReleaseId, type SiteReleaseId, PREVIEW_PREFIX } from './records.js';
import { checkCollections, checkInputs } from './request-checks.js';
import type { PreparedEntry } from './snapshot.js';
import type { PublisherSteps } from './step-types.js';
import { noteUnreadBlocks } from './unread-block-warnings.js';
import * as timings from '../observability/timings.js';

/** What pinAndPrepare returned for a preview. */
interface PreparedPages {
  prepared: PreparedEntry[];
  skipped: string[];
  skippedProblems: SkippedPage[];
  sourcePages: string[];
}

function checkPinnedBase(
  pinnedBase: string | null | undefined,
): asserts pinnedBase is SiteReleaseId | null | undefined {
  if (pinnedBase !== undefined && pinnedBase !== null && !isSiteReleaseId(pinnedBase)) {
    throw new PublishError(
      'PUBLISH_BAD_REQUEST',
      '`pinnedBase` must be the preview site release (sr_<32 hex>) read before the content root was pinned, or null.',
    );
  }
}

// What the request selects, on the intent: pages (null: every page), the redirect table, lookups of collections.
function recordSelection(
  intent: PublishIntent,
  pages: string[] | null,
  { includeRedirects, collections }: Pick<PreviewRequest, 'includeRedirects' | 'collections'>,
): void {
  intent.preview_mode = pages === null ? 'full' : 'selected';
  if (includeRedirects === true) intent.refresh_redirects = true;
  const named = checkCollections(collections);
  if (pages === null) return;
  intent.collections = named;
  const mayNameNoPage = includeRedirects === true || named.length > 0;
  const namesNoPage = Array.isArray(pages) && pages.length === 0;
  if (!(mayNameNoPage && namesNoPage)) intent.pages = checkPages(pages);
}

// The prepared pages on the intent: the full preview's page list, the pages left out, the snapshot.
function recordPrepared(intent: PublishIntent, explicit: boolean, pages: PreparedPages): void {
  const { prepared, skipped, skippedProblems, sourcePages } = pages;
  if (!explicit) intent.pages = prepared.map((p) => p.entry.page_id);
  intent.skipped = skipped;
  if (skippedProblems.length > 0) intent.skipped_problems = skippedProblems;
  intent.snapshot = prepared.map(snapshotItem);
  if (explicit) intent.source_pages = sourcePages;
}

// Pages left out with errors, pages no longer in any source, and what else the preview has to say (`more`).
function notePreview(out: PublishResult, pages: PreparedPages, dropped: readonly string[], more: readonly string[]) {
  const { skipped, skippedProblems } = pages;
  if (skippedProblems.length > 0) out.leftOut = skippedProblems;
  const notes: string[] = [];
  if (skipped.length > 0) notes.push(`Pages with errors were left out of the preview: ${skipped.join(', ')}.`);
  if (dropped.length > 0) {
    notes.push(
      `Pages no longer in any source were not kept (they show their live version, if any): ${dropped.join(', ')}.`,
    );
  }
  notes.push(...more);
  // Why a preview was not made stands alone; anything else that is said already goes with the notes.
  if (out.message && !out.siteRelease) return;
  if (notes.length > 0) out.message = [...notes, ...(out.message ? [out.message] : [])].join(' ');
}

type WriteSteps = Pick<PublisherSteps, 'progress' | 'commitLoop'> &
  ReturnType<typeof previewComposition> &
  ReturnType<typeof previewContent> &
  ReturnType<typeof previewSiteRelease>;

/** writeAndCommit: a preview's prepared pages composed, uploaded and committed. */
function previewWrites({ db, ts }: PublisherCore, steps: WriteSteps) {
  const { progress, commitLoop, composePreview, writePreviewContent, preparePreviewSiteRelease } = steps;

  // The prepared pages composed into a preview, uploaded and committed.
  async function writeAndCommit(intent: PublishIntent, live: LiveState, pages: PreparedPages) {
    // Selected update: the current preview with the prepared pages replaced; full or first: live + prepared.
    const composition = await timings.phase('compose', () => composePreview(intent, live));
    db.saveIntent(intent, ts()); // the base preview's kept entries and the selection are durable before any upload

    progress(intent, 'uploading');
    const crId = await writePreviewContent(intent, live, composition, pages.prepared);
    const release = { content_release: crId, code_release: live.sr.code_release };
    await timings.phase('records', () => preparePreviewSiteRelease(intent, release));
    return commitLoop(intent);
  }

  return { writeAndCommit };
}

/** writeWithNotes: the same, and what is to be known of the preview said in its answer. */
function notedWrites(core: PublisherCore, steps: WriteSteps & Pick<PublisherSteps, 'publicFilesNote'>) {
  const { db } = core;
  const { publicFilesNote } = steps;
  const { writeAndCommit } = previewWrites(core, steps);

  /** The same note by code that went live while the preview was written. The preview is made, so nothing fails now. */
  async function noteAfterCommit(code: CodeReleaseId, { prepared }: PreparedPages): Promise<string[]> {
    return publicFilesNote(code, prepared).catch(() => [
      'New code went live meanwhile, and its access rules could not be read: it is not known whether pages that link ' +
        'files of the media catalog are restricted. Such files are public once published.',
    ]);
  }

  async function writeWithNotes(intent: PublishIntent, live: LiveState, pages: PreparedPages): Promise<PublishResult> {
    // By the live code, which the preview names, also with --code. It reads the store: before a commit.
    const publicNote = await publicFilesNote(live.sr.code_release, pages.prepared);
    const out = await writeAndCommit(intent, live, pages);
    const { dropped = [], target } = db.loadIntentFacts(intent.operation_id) ?? {};
    const isOnOtherCode = target != null && target.code_release !== live.sr.code_release; // it went live meanwhile
    const note = isOnOtherCode ? await noteAfterCommit(target.code_release, pages) : publicNote;
    notePreview(out, pages, dropped, note);
    if (succeeded(out)) noteUnreadBlocks(out, pages.prepared);
    return out;
  }

  return { writeWithNotes };
}

export type PreviewSteps = Pick<PublisherSteps, 'newIntent' | 'progress' | 'guarded' | 'requireLive'> &
  Pick<PublisherSteps, 'readPreviewBase' | 'commitLoop' | 'publicFilesNote'> &
  Pick<ReturnType<typeof precommitSteps>, 'precommits' | 'registerPrecommit'> &
  Pick<ReturnType<typeof previewReads>, 'previewCompilation'> &
  ReturnType<typeof pendingStep> &
  ReturnType<typeof pinPrepare> &
  ReturnType<typeof previewComposition> &
  ReturnType<typeof previewContent> &
  ReturnType<typeof previewSiteRelease>;

/** `preview`: the content root's pages (all, or the requested ones) in the preview channel. */
export function previewOp(core: PublisherCore, steps: PreviewSteps) {
  const { db, ts } = core;
  const { newIntent, progress, guarded, requireLive, readPreviewBase } = steps;
  const { precommits, registerPrecommit, previewCompilation, pending, pinAndPrepare } = steps;
  const { writeWithNotes } = notedWrites(core, steps);

  // The starting points: live (code release and starting entries) and the current preview.
  async function readBases(intent: PublishIntent, explicit: boolean, pinnedBase: string | null | undefined) {
    const live = await timings.phase('live.read', () => requireLive()); // code release and starting entries come from live
    intent.live_base = { generation: live.ref.generation, site_release: live.srId };
    intent.base = await timings.phase('preview-base.read', () => readPreviewBase());
    checkPinnedBase(pinnedBase);
    // Only the caller knows when its content root was pinned (configured sources are materialised
    // before the publisher is opened): without its evidence nothing is dropped for being missing.
    if (explicit && pinnedBase !== undefined) intent.preview_pinned_base = pinnedBase;
    db.saveIntent(intent, ts());
    return { live, base: intent.base };
  }

  async function preview({
    pages: requestedPages,
    collections,
    includeRedirects,
    requestedBy,
    inputs: inputsRequest,
    precommit,
    precommitTimeoutMs,
    pinnedBase,
    compilationCode,
  }: PreviewRequest = {}): Promise<PublishResult> {
    const namesCollections = Array.isArray(collections) && collections.length > 0;
    const pages = requestedPages ?? (namesCollections ? [] : undefined);
    const explicit = pages !== undefined;
    const intent = newIntent('preview', {
      requestedBy,
      channel: 'preview',
      pages: explicit && Array.isArray(pages) ? [...new Set(pages)] : [],
    });
    progress(intent, 'validating');
    return guarded(intent, async () => {
      registerPrecommit(intent, precommit, precommitTimeoutMs);
      recordSelection(intent, explicit ? pages : null, { includeRedirects, collections });
      const inputs = checkInputs(inputsRequest);
      if (inputs) intent.inputs = inputs;
      const { live, base } = await readBases(intent, explicit, pinnedBase);

      // New code waits in preview: a content update keeps it, rebuilt on that code (the preview is
      // the future live). Only an explicit other `compilationCode` (preview --code) replaces it.
      const waiting = await pending.pendingCodePreview(base.site_release, live);
      if (waiting && (compilationCode == null || compilationCode === waiting.sr.code_release)) {
        // Adopting the waiting code changes preview_mode to migration. Keep the author's selection.
        if (explicit && !intent.refresh_redirects) {
          const reviewed = waiting.sr.redirects || db.committedPreview(waiting.id)?.redirect_report;
          if (reviewed) intent.refresh_redirects = false;
        }
        return explicit
          ? await pending.updatePendingPages(intent, live, waiting)
          : await pending.rebuildPendingCode(intent, live, waiting);
      }

      const compilation = await previewCompilation(compilationCode, live);
      if (compilationCode) intent.preview_code = compilation;
      const pageIds = explicit ? intent.pages : null;
      const prepared = await timings.phase('content.prepare', () =>
        pinAndPrepare(intent, { pageIds, keyPrefix: PREVIEW_PREFIX, compilation }),
      );
      timings.count('pages.prepared', prepared.prepared.length);
      recordPrepared(intent, explicit, prepared);
      db.saveIntent(intent, ts());

      return writeWithNotes(intent, live, prepared);
    }).finally(() => precommits.delete(intent.operation_id));
  }

  return { preview };
}
