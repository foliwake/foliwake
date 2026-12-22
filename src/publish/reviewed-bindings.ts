// Step 1 of a reviewed publication of bound pages (structured-content.md §6.7): before anything is rendered, the
// versions each selected page's reviewed entry names are checked against the code the page is compiled with now
// (src/collections/review-check.ts). The pages are then built from exactly those versions (pin-prepare.ts), their
// uses are computed again from that rendering, and the result is compared with the reviewed entry
// (expected-version.ts), after preparation and again before every live write.
import { readEvidence } from '../bindings/evidence.js';
import { readCodeCollections } from '../collections/code-configs.js';
import { checkReviewedEntities, type ReviewProblem } from '../collections/review-check.js';
import type { PinnedVersions } from '../collections/stored-versions.js';
import { PublishError } from './errors.js';
import type { ExpectedVersion } from './db.js';
import type { ReviewedPreview } from './expected-version.js';
import type { PublisherCore } from './publisher-core.js';
import type { CodeReleaseId } from './records.js';

function refusal(problems: readonly ReviewProblem[], expect: ExpectedVersion): PublishError {
  const [first] = problems;
  const pages = problems.map(({ page, why }) => `"${page}": ${why}`).join('; ');
  return new PublishError(
    first!.code,
    `These pages cannot go live as they were reviewed in preview ${expect.preview}: ${pages}. Preview them again ` +
      'on the code that goes live, review them, then publish. Nothing was published.',
  );
}

/** The versions each selected, bound page of a reviewed preview is built from. */
export function reviewedBindings({ store, readStoredRecord }: Pick<PublisherCore, 'store' | 'readStoredRecord'>) {
  /**
   * The checked versions of each selected page whose reviewed entry has an entity binding; undefined when none has
   * one, so a publication of pages without bindings reads nothing more. Refuses a page that fails the check.
   */
  async function pinReviewed(
    reviewed: ReviewedPreview,
    expect: ExpectedVersion,
    pages: readonly string[],
    compilation: CodeReleaseId,
  ): Promise<ReadonlyMap<string, PinnedVersions> | undefined> {
    const entries = Object.values(reviewed.cr.entries).filter((entry) => pages.includes(entry.page_id));
    const bound = entries.filter((entry) => entry.metadata.entities !== undefined);
    if (bound.length === 0) return undefined;
    const site = await readCodeCollections(store, compilation, readStoredRecord);
    const evidence = await readEvidence(store, expect.preview);
    const { pinned, problems } = await checkReviewedEntities(store, site, bound, evidence);
    if (problems.length > 0) throw refusal(problems, expect);
    return pinned;
  }

  return { pinReviewed };
}
