// The reviewed version a publication must match: the reviewed
// preview is still the current one, built from the same source snapshots; the content and code pair
// that was reviewed is the pair publication makes live; every selected page renders as reviewed.
import type { ExpectedVersion, IntentTarget, PublishIntent, SourceInput } from './db.js';
import type { IntentFacts } from './intent-facts.js';
import { PublishError } from './errors.js';
import { required } from './facts.js';
import type { LiveState } from './live-state.js';
import { refuseOlderPreview } from './older-preview.js';
import { changedPages, isPendingCode } from './pending-code.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type CodeReleaseId,
  type ContentEntry,
  type ContentReleaseRecord,
  type SiteReleaseId,
  type SiteReleaseRecord,
  HTML_CONTRACT,
  PREVIEW_PREFIX,
  contentReleaseKey,
  entryDigest,
  findEntry,
  siteReleaseKey,
} from './records.js';
import { requireSettings, type SettingsDelivery } from './settings-activation.js';
import { retiredPagesCheck } from './retired-pages.js';
import type { PreparedEntry } from './snapshot.js';
import { boundPages } from '../bindings/records.js';
import { compareWithReview } from '../bindings/review.js';
import { refuseUnavailableBindings, refuseUnrecordedRollback } from './binding-checks.js';
import type { PublisherSteps } from './step-types.js';

const describeInput = (input: SourceInput | null | undefined): string =>
  input
    ? `snapshot ${input.snapshot}${input.revision ? ` (upstream revision ${input.revision})` : ''} selected at ${input.selected_at}`
    : 'no snapshot';

export const REVIEW_AGAIN =
  'Review the preview again (prepare it with the current version), then publish; a newer snapshot is never substituted. Nothing was published.';

// The content + code pair: a page is its content rendered with a code
// release. A publication of a reviewed preview goes live only with the code
// that preview was rendered with; there is no escape flag.
function refuseCodeChange(expect: ExpectedVersion, previewCode: CodeReleaseId, liveCode: CodeReleaseId): void {
  if (previewCode === liveCode) return;
  throw new PublishError(
    'PUBLISH_CODE_CHANGED',
    `Live code changed since the preview: preview ${expect.preview} was rendered with code ${previewCode}, live now runs code ${liveCode}. The same content with other code is not what was reviewed. ${REVIEW_AGAIN}`,
  );
}

// Reviewed on a branch host: that host's code, not the code publication would make live.
function refuseOtherBranchCode(expect: ExpectedVersion, finalCode: CodeReleaseId): void {
  if (expect.code === undefined || expect.code === finalCode) return;
  throw new PublishError(
    'PUBLISH_PREVIEW_CHANGED',
    `You reviewed preview ${expect.preview} on a branch host with code ${expect.code}, but publication would make it live with code ${finalCode}, which is not what you saw. Review it on the plain preview host and pass the X-Preview-Release it shows, or make code ${expect.code} live, prepare the preview again and review that. Nothing was published.`,
  );
}

// While new code waits, the preview's stored bodies were compiled by it. A branch host puts them into the shell of its
// own code, so no branch host shows what publication builds from the source under live code, also one that runs it.
function refuseBranchReviewWhileCodeWaits(expect: ExpectedVersion, waiting: CodeReleaseId): void {
  if (expect.code === undefined) return;
  throw new PublishError(
    'PUBLISH_PREVIEW_CHANGED',
    `You reviewed preview ${expect.preview} on a branch host with code ${expect.code}, while new code ${waiting} ` +
      'waits in that preview. Its pages were built by the waiting code, and publication builds them on live code, so ' +
      'no branch host shows what would go live. Review the page in the preview and publish that, or first release ' +
      'the waiting code or replace it with a preview on live code. Nothing was published.',
  );
}

// `preview --code`: the release was prepared to be seen on that code, whichever host was used,
// and a page with no template or site blocks has nothing in its entry to tell.
function refusePreparedForOtherCode(expect: ExpectedVersion, sr: SiteReleaseRecord, finalCode: CodeReleaseId): void {
  const preparedFor = sr.prepared_for_code;
  if (preparedFor === undefined || preparedFor === finalCode) return;
  throw new PublishError(
    'PUBLISH_PREVIEW_CHANGED',
    `Preview ${expect.preview} was prepared for code ${preparedFor} (preview --code), but publication would make it live with code ${finalCode}, so it would not go live as reviewed. Prepare the preview again without --code and review it, or make code ${preparedFor} live first and then prepare it again. Nothing was published.`,
  );
}

// The content and code pair that was reviewed must be the pair publication makes live.
// Everything read here is immutable, so a retry only has to call this again with its final code.
function refuseUnreviewedPair(expect: ExpectedVersion, sr: SiteReleaseRecord, finalCode: CodeReleaseId): void {
  refuseCodeChange(expect, sr.code_release, finalCode);
  refuseOtherBranchCode(expect, finalCode);
  refusePreparedForOtherCode(expect, sr, finalCode);
}

// A template or site block page compiled against other code than publication's differs by
// `compiled_with` even with the same source, so the message names the code.
function refuseOtherCompilation(publishing: ContentEntry, reviewed: ContentEntry, expect: ExpectedVersion): void {
  const publishingCode = publishing.metadata.compiled_with;
  const reviewedAgainst = reviewed.metadata.compiled_with;
  if (publishingCode === undefined || reviewedAgainst === undefined || publishingCode === reviewedAgainst) return;
  throw new PublishError(
    'PUBLISH_PREVIEW_CHANGED',
    `Page "${publishing.page_id}" in the reviewed preview ${expect.preview} was compiled against code ${reviewedAgainst}, but live runs code ${publishingCode}, so it would not go live as reviewed. ${REVIEW_AGAIN}`,
  );
}

// The same source under another default dialect differs by `authoring`, so the message names it.
function refuseOtherDialect(publishing: ContentEntry, reviewed: ContentEntry, expect: ExpectedVersion): void {
  if (publishing.metadata.authoring === reviewed.metadata.authoring) return;
  throw new PublishError(
    'PUBLISH_PREVIEW_CHANGED',
    `Page "${publishing.page_id}" in the reviewed preview ${expect.preview} was compiled with dialect ${reviewed.metadata.authoring ?? 'none'}, and would now be compiled with ${publishing.metadata.authoring ?? 'none'}, so it would not go live as reviewed. ${REVIEW_AGAIN}`,
  );
}

/** The reviewed preview as checkExpectedPreview read it, compared with the publication by comparePreviewed. */
export interface ReviewedPreview {
  cr: ContentReleaseRecord;
  /** New code waiting in the preview (its pages are compared by source). */
  pendingCode: CodeReleaseId | null;
  /** The pages the preview operation prepared; null: it is not recorded in this state database. */
  preparedPages: readonly string[] | null;
}

/** A page the reviewed preview does not have. */
export function notPreviewed(pageId: string, expect: ExpectedVersion): PublishError {
  return new PublishError(
    'PUBLISH_NOT_PREVIEWED',
    `Page "${pageId}" is not part of the reviewed preview ${expect.preview}. Preview it, review it, then publish. Nothing was published.`,
  );
}

/** The message of a page whose prepared entry differs from its reviewed entry. */
export function changedPage(pageId: string, expect: ExpectedVersion, moved = '', sameSource = false): PublishError {
  const reason = sameSource
    ? '. Its source did not change. The page is now built differently, possibly due to a Foliwake update or setting.'
    : ': its source changed after the preview was prepared.';
  return new PublishError(
    'PUBLISH_PREVIEW_CHANGED',
    `Page "${pageId}" differs from the reviewed preview ${expect.preview}${moved}${reason} ${REVIEW_AGAIN}`,
  );
}

function changedBindings(pageId: string, expect: ExpectedVersion): PublishError {
  return new PublishError(
    'PUBLISH_PREVIEW_CHANGED',
    `Page "${pageId}" would not show the entities and pictures the reviewed preview ${expect.preview} showed: a reference was added, removed or changed for the code that goes live. ${REVIEW_AGAIN}`,
  );
}

/** A reviewed entry as a live entry: its media keys without the preview prefix. */
function asReviewedEntry(entry: ContentEntry): ContentEntry {
  const media = entry.media.map((key) => (key.startsWith(PREVIEW_PREFIX) ? key.slice(PREVIEW_PREFIX.length) : key));
  return { ...entry, media };
}

/** Why a page that differs from its reviewed entry is refused, beyond a changed source. */
function refuseDifferent(
  p: PreparedEntry,
  reviewed: ReviewedPreview,
  reviewedEntry: ContentEntry,
  expect: ExpectedVersion,
) {
  // A page the preview only copied from live (it did not prepare it) was never reviewed in its new state.
  if (reviewed.preparedPages && !reviewed.preparedPages.includes(p.entry.page_id)) {
    throw new PublishError(
      'PUBLISH_NOT_PREVIEWED',
      `Page "${p.entry.page_id}" changed, but the reviewed preview ${expect.preview} did not prepare it (it only shows its live version or an entry kept from an earlier preview). Preview it, review it, then publish. Nothing was published.`,
    );
  }
  refuseOtherCompilation(p.entry, reviewedEntry, expect);
  refuseOtherDialect(p.entry, reviewedEntry, expect);
  refuseOlderPreview(p.entry, reviewedEntry, expect.preview);
}

/**
 * Every selected page must render exactly as in the reviewed preview (same path, body, metadata and media), through
 * the review comparison shared by every binding domain (src/bindings/review.ts). New code waiting in that preview
 * (`pendingCode`): its pages were built on code that is not live, so publication builds them on live code and
 * requires the reviewed SOURCE at the reviewed path, and the reviewed bindings. Pure: run after preparation and
 * again before every live write.
 */
export function comparePrepared(
  prepared: readonly Pick<PreparedEntry, 'path' | 'entry' | 'htmlContract'>[],
  reviewed: ReviewedPreview,
  expect: ExpectedVersion,
): void {
  const { cr: previewCr, pendingCode } = reviewed;
  for (const p of prepared) {
    const found = findEntry(previewCr, p.entry.page_id);
    if (!found) throw notPreviewed(p.entry.page_id, expect);
    const reviewedEntry = asReviewedEntry(found.entry);
    const sameEntry = () =>
      entryDigest(reviewedEntry, previewCr.html_contract) === entryDigest(p.entry, p.htmlContract);
    const verdict = compareWithReview(
      { path: found.path, source_digest: found.entry.source_digest, metadata: found.entry.metadata },
      { path: p.path, source_digest: p.entry.source_digest, metadata: p.entry.metadata },
      { pending: pendingCode !== null, sameEntry },
    );
    if (verdict === 'same') continue;
    if (verdict === 'bindings') throw changedBindings(p.entry.page_id, expect);
    const moved = found.path !== p.path ? ` (path ${found.path} → ${p.path})` : '';
    if (!pendingCode) refuseDifferent(p as PreparedEntry, reviewed, reviewedEntry, expect);
    const sameSource = p.entry.source_digest === reviewedEntry.source_digest;
    throw changedPage(p.entry.page_id, expect, moved, sameSource);
  }
}

/** The preview operations this state database recorded, and a publication compared with its preview. */
export function reviewedPreviews({ db }: PublisherCore) {
  // The preview operation (recorded in this state database) that committed `siteRelease`.
  const previewIntentOf = (siteRelease: string): IntentFacts | null => db.committedPreview(siteRelease);
  // Whether there is one, without reading its body (the page snapshot it holds).
  const previewRecorded = (siteRelease: string): boolean => db.hasCommittedPreview(siteRelease);

  return { previewIntentOf, previewRecorded, comparePreviewed: comparePrepared };
}

type TableChange = (source: string, reviewed: string, now: string) => Promise<boolean>;

// A table-only sync leaves the page inputs alone. Bound pages use the versions in the reviewed preview.
async function onlyTables(
  change: TableChange | null | undefined,
  source: string,
  recorded?: SourceInput,
  now?: SourceInput,
): Promise<boolean> {
  if (!change || !recorded || !now) return false;
  return change(source, recorded.snapshot, now.snapshot);
}

export type ExpectedPreviewSteps = Pick<PublisherSteps, 'readRef'> &
  Pick<ReturnType<typeof reviewedPreviews>, 'previewIntentOf'> & {
    /** Whether two snapshots of a source differ in their tables only (structured-content.md §6.7); null: never. */
    tableOnlyChange?: TableChange | null;
    redirectChange?: TableChange | null;
  };

/** Before a publication prepares anything: the reviewed preview and its source snapshots. */
export function expectedPreview(
  { readRecord }: PublisherCore,
  { readRef, previewIntentOf, tableOnlyChange, redirectChange }: ExpectedPreviewSteps,
) {
  // The reviewed preview must still be the current one, built from the same source snapshots.
  async function checkExpectedPreview(
    expect: ExpectedVersion,
    inputs: Record<string, SourceInput> | null,
    live: LiveState,
  ): Promise<ReviewedPreview> {
    const current = await readRef('preview');
    if (!current)
      throw new PublishError(
        'PUBLISH_PREVIEW_CHANGED',
        `There is no preview any more; you reviewed ${expect.preview}. ${REVIEW_AGAIN}`,
      );
    if (current.ref.site_release !== expect.preview) {
      throw new PublishError(
        'PUBLISH_PREVIEW_CHANGED',
        `The preview changed since it was reviewed: you reviewed ${expect.preview}, the current preview is ${current.ref.site_release} (generation ${current.ref.generation}, ${current.ref.committed_at}). ${REVIEW_AGAIN}`,
      );
    }
    const made = previewIntentOf(expect.preview);
    const recorded = made?.inputs ?? null;
    const now = inputs ?? {};
    if (recorded === null) {
      if (Object.keys(now).length > 0 || (expect.sources && Object.keys(expect.sources).length > 0)) {
        throw new PublishError(
          'PUBLISH_PREVIEW_UNVERIFIED',
          `The source snapshots preview ${expect.preview} was built from are not recorded in this state database (it was prepared before this version or with another state database), so the reviewed version cannot be proven. Prepare the preview again and review it. Nothing was published.`,
        );
      }
    } else {
      const change = tableOnlyChange ?? (made?.redirect_report ? redirectChange : null);
      const sources = [...new Set([...Object.keys(recorded), ...Object.keys(now)])].sort();
      for (const source of sources) {
        if (recorded[source]?.snapshot === now[source]?.snapshot) continue;
        if (!(await onlyTables(change, source, recorded[source], now[source]))) {
          throw new PublishError(
            'PUBLISH_PREVIEW_CHANGED',
            `Source "${source}" changed since the preview: preview ${expect.preview} was built from ${describeInput(recorded[source])}; ${describeInput(now[source])} is selected now. ${REVIEW_AGAIN}`,
          );
        }
      }
      for (const [source, snapshot] of Object.entries(expect.sources ?? {})) {
        if ((recorded[source]?.snapshot ?? null) !== snapshot) {
          throw new PublishError(
            'PUBLISH_PREVIEW_CHANGED',
            `Source "${source}": you reviewed ${snapshot ?? 'no snapshot'}, but preview ${expect.preview} was built from ${describeInput(recorded[source])}. ${REVIEW_AGAIN}`,
          );
        }
      }
    }
    const sr = await readRecord('site-release', siteReleaseKey(current.ref.site_release, PREVIEW_PREFIX));
    const pendingCode = isPendingCode(sr, live.sr.code_release) ? sr.code_release : null;
    if (pendingCode) refuseBranchReviewWhileCodeWaits(expect, pendingCode);
    else refuseUnreviewedPair(expect, sr, live.sr.code_release);
    return {
      cr: await readRecord('content-release', contentReleaseKey(sr.content_release, PREVIEW_PREFIX)),
      pendingCode,
      preparedPages: made?.pages ?? null,
    };
  }

  return { checkExpectedPreview };
}

export type RecheckSteps = Pick<
  PublisherSteps,
  'liveCode' | 'readRef' | 'forEachBounded' | 'requireRedirectDelivery'
> & {
  settingsDelivery: SettingsDelivery | undefined;
  refuseChangedMigrationPreview: (reviewed: SiteReleaseId) => Promise<void>;
};

/** A publication's prepared pages, as the comparison reads them. */
function preparedOf(intent: PublishIntent) {
  return (intent.snapshot ?? []).map(({ path, entry }) => ({ path, entry, htmlContract: HTML_CONTRACT }));
}

/**
 * Right before the CAS (and before a recovery resends it): no page of a source removed for good; still the reviewed
 * preview and code; the bound objects of the pages still in the store; and bound pages still as reviewed
 * (structured-content.md §6.7).
 */
export function reviewRecheck(core: PublisherCore, steps: RecheckSteps) {
  const { store, readRecord } = core;
  const refuseRetiredPages = retiredPagesCheck(core);
  const { liveCode, readRef, forEachBounded, refuseChangedMigrationPreview } = steps;

  // The review comparison of bound pages again, with the pending state of the code that goes live now.
  async function compareBoundAgain(intent: PublishIntent, expect: ExpectedVersion, reviewed: SiteReleaseRecord) {
    const prepared = preparedOf(intent);
    if (boundPages(prepared.map((p) => p.entry)).length === 0) return;
    const cr = await readRecord('content-release', contentReleaseKey(reviewed.content_release, PREVIEW_PREFIX));
    const pendingCode = isPendingCode(reviewed, required(intent.target, 'target', intent).code_release)
      ? reviewed.code_release
      : null;
    comparePrepared(prepared, { cr, pendingCode, preparedPages: null }, expect);
  }

  // The pages a full rollback changes, found from the entries: target against the live it goes back from.
  async function checkRollback(intent: PublishIntent, target: IntentTarget): Promise<void> {
    const back = await readRecord('content-release', contentReleaseKey(target.content_release));
    const withPictures = Object.values(back.entries).filter((entry) => entry.metadata.assets !== undefined);
    if (withPictures.length === 0) return;
    const from = required(required(intent.base, 'base', intent).site_release, 'base site release', intent);
    const base = await readRecord('site-release', siteReleaseKey(from));
    const live = await readRecord('content-release', contentReleaseKey(base.content_release));
    const changed = new Set(
      changedPages(
        live,
        back,
        withPictures.map((entry) => entry.page_id),
      ),
    );
    await refuseUnrecordedRollback(
      store,
      withPictures.filter((entry) => changed.has(entry.page_id)),
      forEachBounded,
    );
  }

  // Right before the live CAS of a publication of a reviewed preview: the
  // preview ref still names the reviewed release (another state database may
  // have previewed meanwhile) and the release goes live with the
  // reviewed code (the CAS then proves live did not change since).
  async function recheckReviewed(intent: PublishIntent, target: IntentTarget): Promise<void> {
    await steps.requireRedirectDelivery(intent);
    await refuseRetiredPages(intent, target);
    const level = await liveCode.beforeCas(intent, target.code_release);
    await requireSettings(core, steps.settingsDelivery, intent, target, level);
    if (intent.kind === 'site_migration') {
      await refuseChangedMigrationPreview(required(intent.migration, 'migration', intent).preview);
      const cr = await readRecord('content-release', contentReleaseKey(target.content_release));
      await refuseUnavailableBindings(store, Object.values(cr.entries), forEachBounded);
      return;
    }
    if (intent.kind === 'rollback_full') return checkRollback(intent, target);
    if (intent.kind !== 'content_publish' && !(intent.kind === 'unpublish' && intent.redirect_selection)) return;
    await refuseUnavailableBindings(
      store,
      preparedOf(intent).map((p) => p.entry),
      forEachBounded,
    );
    const expect = intent.expect;
    if (!expect) return;
    const current = await readRef('preview');
    if (current?.ref.site_release !== expect.preview) {
      throw new PublishError(
        'PUBLISH_PREVIEW_CHANGED',
        `The preview changed while this publication was prepared: you reviewed ${expect.preview}, the current preview is ${current ? current.ref.site_release : 'none'}. ${REVIEW_AGAIN}`,
      );
    }
    const reviewed = await readRecord('site-release', siteReleaseKey(expect.preview as SiteReleaseId, PREVIEW_PREFIX));
    // New code waiting in the reviewed preview: the pages go live on live code (checked by source).
    if (isPendingCode(reviewed, target.code_release)) refuseBranchReviewWhileCodeWaits(expect, reviewed.code_release);
    else refuseUnreviewedPair(expect, reviewed, target.code_release);
    await compareBoundAgain(intent, expect, reviewed);
  }

  return { recheckReviewed };
}
