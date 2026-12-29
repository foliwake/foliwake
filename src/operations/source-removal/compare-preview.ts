// Whether the preview made after a removal holds exactly the pages of the other sources, no more and no less: asked
// before any file of the removed source goes.
import { readChannelEntries } from '../../collections/channel-marks.js';
import type { CredentialedSite } from '../../sites/config.js';
import { provenanceKey } from '../../sources/provenance.js';
import { retiredBefore } from '../../sources/retirement.js';
import { type SnapshotId, readManifest } from '../../sources/snapshots.js';
import type { Store } from '../../store/types.js';
import { type RecordedPreview, recordedPreview } from '../recorded-preview.js';
import { readSourceInputs, sameInputs } from '../source-inputs.js';

const SHOWN_PAGES = 20;

export interface ComparisonJob {
  /** The settings as they load after the retirement: without the source. */
  site: CredentialedSite;
  store: Store;
  /** The source that was taken out. */
  source: string;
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

/** Whether the release was made after the source had been taken out: its own record names it then. */
async function isMadeAfter({ store, source }: ComparisonJob, release: string): Promise<boolean> {
  const found = await store.get(provenanceKey('preview', release));
  return found.status === 'ok' && retiredBefore(JSON.parse(found.body.toString('utf8'))).includes(source);
}

/**
 * The page IDs of the sources a full preview was made from: by the manifests of its snapshots, and by its own record,
 * which alone has the pages of local folders as they were then. No folder is opened or copied.
 */
async function sourcePages({ site }: ComparisonJob, made: RecordedPreview): Promise<Set<string>> {
  const pages = new Set(made.pages);
  for (const [source, { snapshot }] of Object.entries(made.inputs ?? {})) {
    const { items } = await readManifest(site, source, snapshot as SnapshotId);
    for (const item of items) pages.add(item.page_id);
  }
  return pages;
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
  if (!(await isMadeAfter(job, release))) return answer('The preview was made before the removal.');
  const live = new Set((await readChannelEntries(store, 'live'))?.entries.map((entry) => entry.page_id));
  const shown = new Set(preview.entries.map((entry) => entry.page_id));
  const made = await recordedPreview(site.dbPath, release);
  if (made === null) return answer('The preview was not made with this state database.');
  if (!made.isFull) return answer('The preview was not made as one of every page.');
  if (!sameInputs(made.inputs ?? {}, await readSourceInputs(site))) {
    return answer('The preview was made from other snapshots than the sources have now.');
  }
  const sources = await sourcePages(job, made);
  return answer(differenceOf(shown, { live, sources, skipped: new Set(made.skipped) }));
}
