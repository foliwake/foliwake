// Whether the preview made after a removal holds exactly the pages of the other sources, no more and no less: asked
// before any file of the removed source goes.
import { readChannelEntries } from '../../collections/channel-marks.js';
import type { CredentialedSite } from '../../sites/config.js';
import { SourceError } from '../../sources/config.js';
import { retiredPages } from '../../sources/retirement.js';
import { openStateReadOnly } from '../../sources/state-db.js';
import type { Store } from '../../store/types.js';
import { recordedPreview } from '../recorded-preview.js';
import { readSourceInputs, sameInputs } from '../source-inputs.js';

const SHOWN_PAGES = 20;

export interface ComparisonJob {
  /** The settings as they load after the retirement: without the source. */
  site: CredentialedSite;
  store: Store;
  /** The pages of the site's sources now, by ID; nothing is written. */
  openContent: () => Promise<{ pages: ReadonlyMap<string, string> | null; dispose(): Promise<void> }>;
}

export interface PreviewComparison {
  /** The preview that was looked at; null: the site has none. */
  release: string | null;
  /** Null: it holds exactly the pages of the other sources. */
  problem: string | null;
}

const AGAIN = 'Make a preview of every page, then run the removal again.';

function listed(pages: readonly string[]): string {
  const more = pages.length > SHOWN_PAGES ? ` and ${pages.length - SHOWN_PAGES} more` : '';
  return `${pages.slice(0, SHOWN_PAGES).join(', ')}${more}`;
}

async function retiredIn({ dbPath, id }: CredentialedSite): Promise<Map<string, string>> {
  const db = await openStateReadOnly(dbPath);
  if (!db) return new Map();
  try {
    return retiredPages(db, id);
  } finally {
    db.close();
  }
}

/** The IDs of the pages the sources of the site have now, or why they cannot be read. */
async function contentPages({ openContent }: ComparisonJob): Promise<Set<string> | string> {
  try {
    const content = await openContent();
    await content.dispose();
    return new Set(content.pages?.keys());
  } catch (error) {
    if (error instanceof SourceError) return `The pages of the other sources cannot be read (${error.code}).`;
    throw error;
  }
}

/** `live`: its pages are in every preview, whatever their sources have now; a page with errors is left out. */
function differenceOf(
  shown: ReadonlySet<string>,
  { live, sources, skipped }: Record<'live' | 'sources' | 'skipped', ReadonlySet<string>>,
): string | null {
  const required = new Set([...live, ...[...sources].filter((id) => !skipped.has(id))]);
  const missing = [...required].filter((id) => !shown.has(id));
  if (missing.length > 0) return `The preview does not hold ${missing.length} page(s) it should: ${listed(missing)}.`;
  const extra = [...shown].filter((id) => !sources.has(id) && !live.has(id));
  if (extra.length > 0) return `The preview holds ${extra.length} page(s) that no source has: ${listed(extra)}.`;
  return null;
}

export async function comparePreview(job: ComparisonJob): Promise<PreviewComparison> {
  const { site, store } = job;
  const preview = await readChannelEntries(store, 'preview');
  if (preview === null) return { release: null, problem: `This site has no preview. ${AGAIN}` };
  const release = preview.siteRelease;
  const answer = (problem: string | null): PreviewComparison => ({
    release,
    problem: problem === null ? null : `${problem} ${AGAIN}`,
  });
  const live = new Set((await readChannelEntries(store, 'live'))?.entries.map((entry) => entry.page_id));
  const shown = new Set(preview.entries.map((entry) => entry.page_id));
  const owners = await retiredIn(site);
  const left = [...shown].filter((id) => owners.has(id) && !live.has(id));
  if (left.length > 0) return answer(`The preview still holds ${left.length} page(s) of a removed source.`);
  const made = await recordedPreview(site.dbPath, release);
  if (made === null) return answer('The preview was not made with this state database.');
  if (!sameInputs(made.inputs ?? {}, await readSourceInputs(site))) {
    return answer('The preview was made from other snapshots than the sources have now.');
  }
  const sources = await contentPages(job);
  if (typeof sources === 'string') return answer(sources);
  return answer(differenceOf(shown, { live, sources, skipped: new Set(made.skipped) }));
}
