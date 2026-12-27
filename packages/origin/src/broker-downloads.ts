// The read broker's proof for files that are only downloaded (docs/contracts/media-catalog.md §8.1). Other media are
// answered by the shape of their key; such a file only once a committed release of the site's live history lists it,
// so an upload nobody published, or one that only a preview shows, is not readable here by its hash.
//
// As an origin proves eligibility (chain-walks.ts): the release live now first, then its history, at most
// `maxHistoryReleases` of it in one read. Only the files of this one format are kept of what a walk reads, within the
// budget at the end of each read, and how far each file was looked for (walk-places.ts), which the budget never drops.
import type {
  ContentReleaseRecord,
  SiteReleaseId,
  SiteReleaseRecord,
} from '@foliwake/versioned-repository/foliwake-records';
import { isDownloadOnly } from '@foliwake/release-formats/download-only';

import { type BrokerRecords, LIVE_REF } from './broker-records.js';
import { type Chain, type ChainProgress, type Question, type Visit, walkChainWithinLimits } from './chain-walks.js';
import { Unavailable } from './errors.js';
import type { ReadLimits } from './read-limits.js';
import { createWalkPlaces } from './walk-places.js';

// A key or a release id as a string in a Set, as eligibility.ts counts it.
const HEAP_BYTES_PER_KEY = 180;

/** What the walks have proved. It can always be proved again, so what is over budget is dropped whole. */
function createEvidence(limits: ReadLimits | null) {
  const listed = new Set<string>();
  const known = new Set<string>();
  const learned = new Map<string, SiteReleaseId | null>();
  let generation = 0;
  const progress: ChainProgress = { known, learned, generation: () => generation, places: createWalkPlaces() };
  const isOverBudget = (): boolean => {
    const keys = listed.size + known.size + 2 * learned.size;
    return limits !== null && keys * HEAP_BYTES_PER_KEY > limits.evidenceBytes;
  };
  const dropIfOverBudget = (): void => {
    if (!isOverBudget()) return;
    generation += 1;
    listed.clear();
    known.clear();
    learned.clear();
  };
  return { listed, progress, isOverBudget, dropIfOverBudget };
}

const downloadsOf = ({ entries }: ContentReleaseRecord): string[] =>
  Object.values(entries).flatMap((entry) => entry.media.filter(isDownloadOnly));

/**
 * Whether the committed live history lists the file at `key`. Throws Unavailable when the history is longer than one
 * read may walk: not a no, and the next read goes on below.
 */
export function liveDownloads(records: BrokerRecords, limits: ReadLimits | null): (key: string) => Promise<boolean> {
  const { listed, progress, isOverBudget, dropIfOverBudget } = createEvidence(limits);
  const chain: Chain = {
    ref: LIVE_REF,
    limits,
    readRef: () => records.readLiveRef(),
    readSiteRelease: (id) => records.readImmutable<SiteReleaseRecord>(`site-releases/${id}.json`),
  };

  async function visit(siteRelease: SiteReleaseRecord, key: string): Promise<Visit<true>> {
    const contentKey = `content-releases/${siteRelease.content_release}.json`;
    const downloads = downloadsOf(await records.readImmutable<ContentReleaseRecord>(contentKey));
    const retained = !isOverBudget();
    if (retained) for (const download of downloads) listed.add(download);
    return { proof: downloads.includes(key) ? true : null, retained };
  }

  return async function isListed(key) {
    if (listed.has(key)) return true;
    const question: Question<true> = {
      id: key,
      visit: (siteRelease) => visit(siteRelease, key),
      provedByKept: () => (listed.has(key) ? true : null),
    };
    try {
      const outcome = await walkChainWithinLimits(chain, progress, question);
      if (outcome.kind !== 'incomplete') return outcome.kind === 'proved';
      throw new Unavailable(`whether live lists ${key} is unproved: ${outcome.reason}`);
    } finally {
      dropIfOverBudget();
    }
  };
}
