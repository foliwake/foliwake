// Step 1 of a reviewed publication of bound pages (structured-content.md §6.7): before anything is rendered, the
// collection versions each selected page's reviewed entry names are checked against the code the page is compiled with
// now (src/collections/review-check.ts), and what it showed of the media catalog is read from its uses record
// (media-catalog.md §7.4). The pages are then built from exactly those versions (pin-prepare.ts), their
// uses are computed again from that rendering, and the result is compared with the reviewed entry
// (expected-version.ts), after preparation and again before every live write.
import { readEvidence } from '../bindings/evidence.js';
import { type ReviewedUses, readReviewedUses } from '../catalog/index.js';
import { readCodeCollections } from '../collections/code-configs.js';
import { checkReviewedEntities, type ReviewProblem } from '../collections/review-check.js';
import type { PinnedVersions } from '../collections/stored-versions.js';
import { PublishError } from './errors.js';
import type { ExpectedVersion } from './db.js';
import { REVIEW_AGAIN, type ReviewedPreview, notPreviewed } from './expected-version.js';
import type { EntityMode } from './pin-prepare.js';
import type { ReviewedAssetUses } from './pinned-assets.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId, ContentEntry } from './records.js';
import type { PublisherSteps } from './step-types.js';
import { onceEach } from '../shared/once-each.js';

function refusal(problems: readonly ReviewProblem[], expect: ExpectedVersion): PublishError {
  const [first] = problems;
  const pages = problems.map(({ page, why }) => `"${page}": ${why}`).join('; ');
  return new PublishError(
    first!.code,
    `These pages cannot go live as they were reviewed in preview ${expect.preview}: ${pages}. Preview them again ` +
      'on the code that goes live, review them, then publish. Nothing was published.',
  );
}

const unrecorded = (pageId: string, expect: ExpectedVersion) =>
  new PublishError(
    'PUBLISH_BINDING_UNAVAILABLE',
    `The record of the pictures that page "${pageId}" shows in preview ${expect.preview} is no longer stored. ` +
      'Preview the page again, review it, then publish. Nothing was published.',
  );

/** A page has a file of the media catalog in a place where the reviewed preview had none or another one. */
function newPicture(pageId: string, expect: ExpectedVersion): PublishError {
  return new PublishError(
    'PUBLISH_PREVIEW_CHANGED',
    `Page "${pageId}" has a file from Media that the reviewed preview ${expect.preview} does not have there. ${REVIEW_AGAIN}`,
  );
}

/** The versions each selected, bound page of a reviewed preview is built from. */
export function reviewedBindings(
  { store, readStoredRecord }: Pick<PublisherCore, 'store' | 'readStoredRecord'>,
  { forEachBounded }: Pick<PublisherSteps, 'forEachBounded'>,
) {
  /**
   * The checked versions of each selected page whose reviewed entry has an entity binding; undefined when none has
   * one, so a publication of pages without bindings reads nothing more. Refuses a page that fails the check.
   */
  async function pinnedCollections(
    entries: readonly ContentEntry[],
    expect: ExpectedVersion,
    compilation: CodeReleaseId,
  ): Promise<ReadonlyMap<string, PinnedVersions> | undefined> {
    const bound = entries.filter((entry) => entry.metadata.entities !== undefined);
    if (bound.length === 0) return undefined;
    const site = await readCodeCollections(store, compilation, readStoredRecord);
    const evidence = await readEvidence(store, expect.preview);
    const { pinned, problems } = await checkReviewedEntities(store, site, bound, evidence);
    if (problems.length > 0) throw refusal(problems, expect);
    return pinned;
  }

  /** What each selected page showed of the media catalog. A reviewed page names nothing else (`missing`). */
  async function reviewedAssetUses(
    entries: readonly ContentEntry[],
    expect: ExpectedVersion,
  ): Promise<ReviewedAssetUses> {
    const pages = new Map<string, ReviewedUses>();
    const records = onceEach<ReviewedUses | null>(); // pages may share one
    await forEachBounded(entries, async ({ page_id: pageId, metadata: { assets } }) => {
      const uses = assets === undefined ? new Map() : await records(assets.uses, () => readReviewedUses(store, assets));
      if (uses === null) throw unrecorded(pageId, expect);
      pages.set(pageId, uses);
    });
    const verified = entries.flatMap(({ metadata }) => metadata.assets?.uses ?? []);
    const missing = (pageId: string) => (pages.has(pageId) ? newPicture : notPreviewed)(pageId, expect);
    return { pages, verified, missing: ({ pageId, source }) => missing(pageId ?? source) };
  }

  /** What the selected pages are built from: exactly what the reviewed preview showed. */
  async function pinReviewed(
    reviewed: ReviewedPreview,
    expect: ExpectedVersion,
    pages: readonly string[],
    compilation: CodeReleaseId,
  ): Promise<Pick<EntityMode, 'pinned'> & { reviewedAssets: ReviewedAssetUses }> {
    const selected = new Set(pages);
    const entries = Object.values(reviewed.cr.entries).filter((entry) => selected.has(entry.page_id));
    const pinned = await pinnedCollections(entries, expect, compilation);
    return { pinned, reviewedAssets: await reviewedAssetUses(entries, expect) };
  }

  return { pinReviewed };
}
