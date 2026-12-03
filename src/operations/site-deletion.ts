// What `sites.delete` (src/core/sites/delete.ts) reads and moves on this computer: how many pages the
// site's live release has, and its state folder and code checkout set aside under a new name. Nothing is
// deleted here: the folders are renamed beside themselves (`<folder>.deleted-<time>`) for the operator
// to remove, and the bucket is not touched at all.
import { existsSync } from 'node:fs';
import { rename } from 'node:fs/promises';

import {
  type ContentReleaseId,
  type SiteReleaseId,
  contentReleaseKey,
  refKey,
  siteReleaseKey,
} from '../publish/records.js';
import type { CredentialedSite } from '../sites/config.js';
import { ensureBucket, openStore } from '../store/index.js';
import type { Store } from '../store/index.js';

async function readJson(store: Pick<Store, 'get'>, key: string): Promise<Record<string, unknown> | null> {
  const got = await store.get(key);
  if (got.status !== 'ok') return null;
  try {
    const parsed = JSON.parse(got.body.toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The number of pages of the site's live release; 0 without a bucket, a live release or pages. */
export async function livePageCount(site: CredentialedSite): Promise<number> {
  const store = openStore(site.store);
  try {
    await ensureBucket(store, { create: false });
  } catch (error) {
    if ((error as { kind?: string }).kind === 'missing_bucket') return 0;
    throw error;
  }
  const ref = await readJson(store, refKey('live'));
  if (typeof ref?.site_release !== 'string') return 0;
  const release = await readJson(store, siteReleaseKey(ref.site_release as SiteReleaseId));
  if (typeof release?.content_release !== 'string') return 0;
  const content = await readJson(store, contentReleaseKey(release.content_release as ContentReleaseId));
  const entries = content?.entries;
  return entries && typeof entries === 'object' ? Object.keys(entries).length : 0;
}

/** `<folder>.deleted-<UTC time>`: a name beside the folder that no site's settings use. */
export function archiveNameOf(folder: string, now: Date): string {
  return `${folder}.deleted-${now.toISOString().replace(/[:.]/g, '-')}`;
}

/** Renames each existing folder that no remaining site uses; the folders set aside. */
export async function setFoldersAside(
  folders: readonly string[],
  inUse: ReadonlySet<string>,
  now: Date,
): Promise<string[]> {
  const moved: string[] = [];
  for (const folder of new Set(folders)) {
    if (inUse.has(folder) || !existsSync(folder)) continue;
    await rename(folder, archiveNameOf(folder, now));
    moved.push(folder);
  }
  return moved;
}
