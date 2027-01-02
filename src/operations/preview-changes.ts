// What a preview would change on live, page by page:
// the pages of the preview's content release that live does not have, or has with
// another rendering (entry digests), and the pages live has that the preview does not.
import { waitingCollections, type WaitingCollection } from '../collections/lookup-status.js';
import { asLiveEntry } from '../publish/preview-entries.js';
import {
  PREVIEW_PREFIX,
  contentReleaseKey,
  createRecordReader,
  entryDigest,
  pagesById as pagesOfContent,
  refKey,
  siteReleaseKey,
} from '../publish/records.js';
import type {
  Channel,
  ContentReleaseRecord,
  PagesById,
  PlacedEntry,
  SiteRefRecord,
  SiteReleaseId,
  SiteReleaseRecord,
} from '../publish/records.js';
import type { CredentialedSite } from '../sites/config.js';
import { openStore } from '../store/index.js';
import type { Store } from '../store/types.js';

export interface PreviewChanges {
  preview: string | null;
  live: string | null;
  pages: Array<{ id: string; path: string; change: 'new' | 'changed' }>;
  /** On live, not in the preview (a publication does not remove them). */
  onlyLive: Array<{ id: string; path: string }>;
}

/** A site release with its content release: records that never change once written. */
export interface ChannelRelease {
  id: SiteReleaseId;
  sr: SiteReleaseRecord;
  cr: ContentReleaseRecord;
}

export type { PlacedEntry } from '../publish/records.js';

type Reads = Pick<Store, 'get'>;

/**
 * The ref of a channel as it is now; null: nothing was committed there. One that is there and names no release is a
 * failure: taken for none, it would make every page of the channel look gone.
 */
export async function readChannelRef(store: Reads, channel: Channel): Promise<SiteRefRecord | null> {
  const got = await store.get(refKey(channel));
  if (got.status !== 'ok') return null;
  const ref = JSON.parse(got.body.toString('utf8')) as Partial<SiteRefRecord> | null;
  const release: unknown = ref?.site_release;
  if (typeof release !== 'string' || release === '') throw new Error(`the ref of ${channel} names no release`);
  return ref as SiteRefRecord;
}

export async function readChannelRelease(store: Reads, channel: Channel, id: SiteReleaseId): Promise<ChannelRelease> {
  const prefix = channel === 'preview' ? PREVIEW_PREFIX : '';
  const read = createRecordReader(store);
  const sr = (await read(siteReleaseKey(id, prefix))) as SiteReleaseRecord;
  const cr = (await read(contentReleaseKey(sr.content_release, prefix))) as ContentReleaseRecord;
  return { id, sr, cr };
}

const NO_PAGES: PagesById = new Map();

/** The pages of a release by ID; none without a release. */
export const pagesById = (release: ChannelRelease | null): PagesById =>
  release === null ? NO_PAGES : pagesOfContent(release.cr);

/**
 * As the publisher compares: the preview's media keys without their `preview/` prefix, and the page's path too (a move
 * changes no digest).
 */
function isAsLive(now: PlacedEntry, live: PlacedEntry, contracts: { preview: number; live: number }): boolean {
  if (live.path !== now.path) return false;
  return entryDigest(live.entry, contracts.live) === entryDigest(asLiveEntry(now.entry), contracts.preview);
}

/** The one answer to "which pages does this preview change", for every caller that compares whole entries. */
export function changesBetween(preview: ChannelRelease | null, live: ChannelRelease | null): PreviewChanges {
  const before = pagesById(live);
  const contracts = { preview: preview?.cr.html_contract ?? 0, live: live?.cr.html_contract ?? 0 };
  const pages: PreviewChanges['pages'] = [];
  for (const [path, entry] of Object.entries(preview?.cr.entries ?? {})) {
    const id = entry.page_id;
    const was = before.get(id);
    if (!was) pages.push({ id, path, change: 'new' });
    else if (!isAsLive({ path, entry }, was, contracts)) pages.push({ id, path, change: 'changed' });
  }
  const inPreview = pagesById(preview);
  const onlyLive = Object.entries(live?.cr.entries ?? {})
    .filter(([, entry]) => !inPreview.has(entry.page_id))
    .map(([path, entry]) => ({ id: entry.page_id, path }));
  return { preview: preview?.id ?? null, live: live?.id ?? null, pages, onlyLive };
}

export async function previewChanges(
  site: CredentialedSite,
): Promise<PreviewChanges & { collections?: WaitingCollection[] }> {
  const store = openStore(site.store); // an S3 bucket or a local folder (file:), src/store/open.ts
  const [previewRef, liveRef] = await Promise.all([readChannelRef(store, 'preview'), readChannelRef(store, 'live')]);
  const preview = previewRef ? await readChannelRelease(store, 'preview', previewRef.site_release) : null;
  const live = liveRef ? await readChannelRelease(store, 'live', liveRef.site_release) : null;
  const collections = await waitingCollections(store, live?.sr ?? null, preview?.sr ?? null);
  return { ...changesBetween(preview, live), ...(collections.length > 0 ? { collections } : {}) };
}
