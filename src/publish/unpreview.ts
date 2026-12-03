// Removing a page from the preview (`foliwake page unpreview`), live untouched. It is a selected-page
// preview update without prepared pages: the base preview's entries are kept as such an update keeps
// them, except the named page, whose entry is dropped (PublishIntent.unpreview, composePreview). A
// preview always shows live as far as it has no edit of its own, so a page that is live goes back to
// its live version in the preview; a page that is not live leaves the preview.
//
// It runs inside the publisher (its lock, its intent, its commit and recovery) through the steps the
// publisher hands over, so this module writes nothing by itself. It is refused when new code waits in
// the preview (its pages are compiled for that code) and when the preview already shows the live
// version of the page (to take a page off both, unpublish it), and when the preview is not the one the
// caller expected, also when it changes before the commit (PUBLISH_PRECOMMIT_REJECTED; never rebased).
import type { IntentBase, PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { PublishResult } from './publisher-types.js';
import { asLiveEntry } from './preview-entries.js';
import { type CodeReleaseId, type ContentEntry, type ContentReleaseId, type ContentReleaseRecord, PREVIEW_PREFIX, type SiteReleaseId, type SiteReleaseRecord, type TrustedRecords, contentReleaseKey, entryDigest, findEntry, siteReleaseKey } from './records.js';

/** PublishRequest of `unpreview`. */
export interface UnpreviewRequest {
  /** The page path in the current preview. */
  path?: string;
  /** The preview site release the caller saw (refs/preview.json); another one refuses the request. Omitted: not checked. */
  expectPreview?: string | null;
  requestedBy?: string | null;
}

interface Live {
  srId: SiteReleaseId;
  ref: { generation: number };
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
}

/** The publisher's own steps this operation uses. */
export interface UnpreviewSteps<L extends Live, C> {
  newIntent(requestedBy: string | null | undefined): PublishIntent;
  guarded(intent: PublishIntent, body: () => Promise<PublishResult>): Promise<PublishResult>;
  progress(intent: PublishIntent, stage: 'validating' | 'uploading'): void;
  readRecord<K extends keyof TrustedRecords>(kind: K, key: string): Promise<TrustedRecords[K]>;
  requireLive(): Promise<L>;
  readPreviewBase(): Promise<IntentBase>;
  save(intent: PublishIntent): void;
  /** composePreview, writePreviewContent (no prepared pages), preparePreviewSiteRelease and commitLoop. */
  compose(intent: PublishIntent, live: L): Promise<C>;
  write(intent: PublishIntent, live: L, composition: C): Promise<ContentReleaseId>;
  prepare(intent: PublishIntent, release: { content_release: ContentReleaseId; code_release: CodeReleaseId }): Promise<void>;
  /** The publisher's precommit registration: `check` runs right before every CAS of the intent (fail closed). */
  registerPrecommit(intent: PublishIntent, check: () => Promise<void>): void;
  commit(intent: PublishIntent): Promise<PublishResult>;
}

export function unpreviewOp<L extends Live, C>(steps: UnpreviewSteps<L, C>): (request?: UnpreviewRequest) => Promise<PublishResult> {
  return async ({ path, expectPreview, requestedBy }: UnpreviewRequest = {}) => {
    const intent = steps.newIntent(requestedBy);
    steps.progress(intent, 'validating');
    return steps.guarded(intent, async () => {
      if (typeof path !== 'string' || !path.startsWith('/')) throw new PublishError('PUBLISH_BAD_REQUEST', '`path` must be a page path (starting with /).');
      const live = await steps.requireLive();
      intent.live_base = { generation: live.ref.generation, site_release: live.srId };
      intent.base = await steps.readPreviewBase();
      const baseId = intent.base.site_release;
      if (expectPreview !== undefined && expectPreview !== baseId) {
        throw new PublishError('PUBLISH_SUPERSEDED', `The preview is ${baseId ?? 'none'}, not ${expectPreview ?? 'none'} as expected: it changed since you looked. The preview is unchanged.`);
      }
      if (baseId === null) throw new PublishError('PUBLISH_NOT_IN_PREVIEW', 'This site has no preview yet; nothing to remove.');
      // The preview must still be this one at the commit: a newer preview is never re-targeted.
      steps.registerPrecommit(intent, async () => {
        const now = (await steps.readPreviewBase()).site_release;
        if (now !== baseId) throw new Error(`The preview changed while this page was being removed from it (now ${now ?? 'none'}, not ${baseId}); nothing was changed. Look at the preview again and run the command again.`);
      });
      const sr = await steps.readRecord('site-release', siteReleaseKey(baseId, PREVIEW_PREFIX));
      const cr = await steps.readRecord('content-release', contentReleaseKey(sr.content_release, PREVIEW_PREFIX));
      const entry: ContentEntry | undefined = cr.entries[path];
      if (!entry) throw new PublishError('PUBLISH_NOT_IN_PREVIEW', `No page is in the preview at ${path}; nothing to remove.`);
      if (sr.code_release !== live.sr.code_release || sr.preview_update === 'migration') {
        throw new PublishError('PUBLISH_PREVIEW_RECONCILE', 'New code is waiting in the preview (its pages are compiled for it), so a page cannot be removed from it alone. Release that code or run a full preview first. The preview is unchanged.');
      }
      const atLive = findEntry(live.cr, entry.page_id);
      if (atLive && atLive.path === path && entryDigest(atLive.entry, live.cr.html_contract) === entryDigest(asLiveEntry(entry), cr.html_contract)) {
        throw new PublishError('PUBLISH_PREVIEW_IS_LIVE', `The preview shows the live version of page "${entry.page_id}" at ${path}; the preview follows live there, so it leaves the preview only with \`page unpublish\` (which takes it off live). Nothing changed.`);
      }
      intent.pages = [entry.page_id];
      intent.unpreview = [entry.page_id];
      intent.preview_mode = 'selected';
      intent.snapshot = [];
      // Every other entry of the base preview is kept as a selected update keeps it; none is dropped as missing.
      intent.source_pages = [...new Set(Object.values(cr.entries).map((e) => e.page_id))].sort();
      steps.save(intent);
      const composition = await steps.compose(intent, live);
      steps.save(intent);
      steps.progress(intent, 'uploading');
      const content = await steps.write(intent, live, composition);
      await steps.prepare(intent, { content_release: content, code_release: live.sr.code_release });
      const out = await steps.commit(intent);
      if (!out.message && (out.state === 'done' || out.state === 'committed')) {
        out.message = atLive ? `Page "${entry.page_id}" shows its live version in the preview again; live is unchanged.` : `Page "${entry.page_id}" left the preview; live is unchanged.`;
      }
      return out;
    });
  };
}
