// What a preview would change on live, page by page:
// the pages of the preview's content release that live does not have, or has with
// another rendering (entry digests), and the pages live has that the preview does not.
import {
  PREVIEW_PREFIX,
  contentReleaseKey,
  createRecordReader,
  entryDigest,
  findEntry,
  refKey,
  siteReleaseKey,
} from '../publish/records.js';
import type {
  ContentReleaseRecord,
  KeyPrefix,
  SiteRefRecord,
  SiteReleaseId,
  SiteReleaseRecord,
} from '../publish/records.js';
import type { CredentialedSite } from '../sites/config.js';
import { openStore } from '../store/index.js';

export interface PreviewChanges {
  preview: string | null;
  live: string | null;
  pages: Array<{ id: string; path: string; change: 'new' | 'changed' }>;
  /** On live, not in the preview (a publication does not remove them). */
  onlyLive: Array<{ id: string; path: string }>;
}

export async function previewChanges(site: CredentialedSite): Promise<PreviewChanges> {
  const store = openStore(site.store); // an S3 bucket or a local folder (file:), src/store/open.ts
  const read = createRecordReader(store);
  const refOf = async (channel: 'preview' | 'live'): Promise<SiteRefRecord | null> => {
    const got = await store.get(refKey(channel));
    return got.status === 'ok' ? (JSON.parse(got.body.toString('utf8')) as SiteRefRecord) : null;
  };
  const contentOf = async (srId: SiteReleaseId, prefix: KeyPrefix): Promise<ContentReleaseRecord> => {
    const sr = (await read(siteReleaseKey(srId, prefix))) as SiteReleaseRecord;
    return (await read(contentReleaseKey(sr.content_release, prefix))) as ContentReleaseRecord;
  };
  const [previewRef, liveRef] = await Promise.all([refOf('preview'), refOf('live')]);
  const previewContent = previewRef ? await contentOf(previewRef.site_release, PREVIEW_PREFIX) : null;
  const liveContent = liveRef ? await contentOf(liveRef.site_release, '') : null;
  const pages: PreviewChanges['pages'] = [];
  for (const [entryPath, entry] of Object.entries(previewContent?.entries ?? {})) {
    const before = liveContent ? findEntry(liveContent, entry.page_id) : null;
    if (!before) {
      pages.push({ id: entry.page_id, path: entryPath, change: 'new' });
      continue;
    }
    // As the publisher compares: the preview's media keys without their `preview/` prefix, and the
    // page's path too (a move changes no digest).
    const asLive = {
      ...entry,
      media: entry.media.map((key) => (key.startsWith(PREVIEW_PREFIX) ? key.slice(PREVIEW_PREFIX.length) : key)),
    };
    if (
      before.path !== entryPath ||
      entryDigest(before.entry, liveContent!.html_contract) !== entryDigest(asLive, previewContent!.html_contract)
    )
      pages.push({ id: entry.page_id, path: entryPath, change: 'changed' });
  }
  const inPreview = new Set(Object.values(previewContent?.entries ?? {}).map((entry) => entry.page_id));
  const onlyLive = Object.entries(liveContent?.entries ?? {})
    .filter(([, entry]) => !inPreview.has(entry.page_id))
    .map(([entryPath, entry]) => ({ id: entry.page_id, path: entryPath }));
  return { preview: previewRef?.site_release ?? null, live: liveRef?.site_release ?? null, pages, onlyLive };
}
