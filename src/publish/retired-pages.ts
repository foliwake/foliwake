// The last check that no release brings back a page of a source taken out of the site for good
// (src/sources/retirement.ts). Such a page may be in the release an operation is about to make when the operation
// read its content before the retirement: a publication, a preview, or a migration whose reviewed preview still had
// it. It is asked where every operation passes right before its reference write, also one that recovery sends again.
//
// A page that is live as it is stays: a release may hold it after a rollback, and publishing other pages beside it,
// or taking it off, goes on. A rollback itself puts back what was live before.
import type { IntentTarget, PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import { asLiveEntry } from './preview-entries.js';
import type { PublisherCore } from './publisher-core.js';
import {
  type ContentReleaseRecord,
  type SiteReleaseId,
  PREVIEW_PREFIX,
  contentReleaseKey,
  entryDigest,
  findEntry,
  siteReleaseKey,
} from './records.js';
import { retiredPages } from '../sources/retirement.js';

const SHOWN_PAGES = 20;

/** Operations that bring no page that was not live. */
const BRINGS_NONE: ReadonlySet<string> = new Set([
  'unpublish',
  'collection_withdraw',
  'rollback_full',
  'rollback_code',
]);

/** The pages of `next` that a retired source owns and that are not live as they are there. */
function broughtBack(
  next: ContentReleaseRecord,
  live: ContentReleaseRecord | null,
  owners: ReadonlyMap<string, string>,
): string[] {
  const isLive = (entryPath: string, entry: ContentReleaseRecord['entries'][string]): boolean => {
    const found = live && findEntry(live, entry.page_id);
    if (!live || !found || found.path !== entryPath) return false;
    return entryDigest(found.entry, live.html_contract) === entryDigest(asLiveEntry(entry), next.html_contract);
  };
  return Object.entries(next.entries)
    .filter(([entryPath, entry]) => owners.has(entry.page_id) && !isLive(entryPath, entry))
    .map(([, entry]) => entry.page_id);
}

function refused(pages: readonly string[], owners: ReadonlyMap<string, string>): PublishError {
  const sources = [...new Set(pages.map((page) => owners.get(page)))].map((id) => `"${id}"`).join(', ');
  const more = pages.length > SHOWN_PAGES ? ` and ${pages.length - SHOWN_PAGES} more` : '';
  return new PublishError(
    'PUBLISH_SOURCE_RETIRED',
    `Page(s) ${pages.slice(0, SHOWN_PAGES).join(', ')}${more} belong to source ${sources}, which was removed from ` +
      'this site for good. This work read its content before that, or was reviewed in a preview from before it. ' +
      'Prepare a full preview, then run this again. Nothing was changed.',
  );
}

export function retiredPagesCheck({ db, site, readRecord }: PublisherCore) {
  async function liveContent(intent: PublishIntent): Promise<ContentReleaseRecord | null> {
    const base = intent.channel === 'preview' ? intent.live_base : intent.base;
    const id = base?.site_release as SiteReleaseId | null | undefined;
    if (!id) return null;
    const release = await readRecord('site-release', siteReleaseKey(id));
    return readRecord('content-release', contentReleaseKey(release.content_release));
  }

  return async function refuseRetiredPages(intent: PublishIntent, target: IntentTarget): Promise<void> {
    if (BRINGS_NONE.has(intent.kind)) return;
    const owners = retiredPages(db.raw, site);
    if (owners.size === 0) return;
    const prefix = intent.channel === 'preview' ? PREVIEW_PREFIX : '';
    const next = await readRecord('content-release', contentReleaseKey(target.content_release, prefix));
    const pages = broughtBack(next, await liveContent(intent), owners);
    if (pages.length > 0) throw refused(pages, owners);
  };
}
