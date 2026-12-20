// The entries pages have before an operation prepares them again (structured-content.md §6.4): those of live, then
// those of the preview the operation started from, which show what was last previewed. Read only when a prepared
// page has a binding, so an operation on a site without one reads nothing more.
import type { PublishIntent } from './db.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type ContentEntry,
  type KeyPrefix,
  type SiteReleaseId,
  PREVIEW_PREFIX,
  contentReleaseKey,
  siteReleaseKey,
} from './records.js';

/**
 * Page ID → its entry in live, replaced by its entry in the base preview for a preview operation. A live operation's
 * base is live itself.
 */
export async function previousEntries(
  readRecord: PublisherCore['readRecord'],
  intent: Pick<PublishIntent, 'base' | 'live_base'>,
  keyPrefix: KeyPrefix,
): Promise<Map<string, ContentEntry>> {
  const entries = new Map<string, ContentEntry>();
  const add = async (siteRelease: SiteReleaseId, prefix: KeyPrefix) => {
    const sr = await readRecord('site-release', siteReleaseKey(siteRelease, prefix));
    const cr = await readRecord('content-release', contentReleaseKey(sr.content_release, prefix));
    for (const entry of Object.values(cr.entries)) entries.set(entry.page_id, entry);
  };
  const base = intent.base?.site_release ?? null;
  if (keyPrefix !== PREVIEW_PREFIX) {
    if (base !== null) await add(base as SiteReleaseId, '');
    return entries;
  }
  if (intent.live_base?.site_release) await add(intent.live_base.site_release, '');
  if (base !== null) await add(base as SiteReleaseId, PREVIEW_PREFIX);
  return entries;
}

/** A value computed once, when first asked for. */
export function once<T>(compute: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | null = null;
  return () => (value ??= compute());
}
