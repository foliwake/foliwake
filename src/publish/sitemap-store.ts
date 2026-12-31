// The files of a release's sitemap in the store: sent before the site release that names them, and looked at again
// before an interrupted commit is sent once more.
import { SITEMAP_TYPE, sitemapKey } from '@foliwake/release-formats/indexes';
import {
  type SitemapManifest,
  parseSitemapManifest,
  sitemapManifestKey,
} from '@foliwake/release-formats/sitemap-files';
import { checkStoredBytes } from '@foliwake/versioned-repository/store';

import { type Digest, digestBytes } from '../shared/canonical.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import type { boundedUploads } from './receipts.js';
import { JSON_TYPE } from './records.js';
import type { SitemapBuild } from './sitemap-build.js';
import type { UploadSession } from './upload-session.js';

export interface SitemapStoreSteps {
  uploadSession: (expected?: ReadonlySet<string>) => UploadSession;
  forEachBounded: ReturnType<typeof boundedUploads>['forEachBounded'];
}

const digestsOf = ({ index, parts }: SitemapManifest): Digest[] => [index, ...parts.map(([, digest]) => digest)];

const lost = (what: string): PublishError =>
  new PublishError(
    'PUBLISH_INDEX_INVALID',
    `The prepared release lost ${what} of its sitemap. Run the operation again.`,
  );

export function sitemapStore({ store }: PublisherCore, { uploadSession, forEachBounded }: SitemapStoreSteps) {
  /** A stored manifest whose bytes match its digest; null: there is none. */
  async function readManifest(digest: Digest): Promise<SitemapManifest | null> {
    const object = await store.get(sitemapManifestKey(digest));
    if (object.status !== 'ok' || digestBytes(object.body) !== digest) return null;
    return parseSitemapManifest(object.body);
  }

  /** Stores what live does not have already. A file of live is looked at first, and stored again when it is gone. */
  async function storeSitemap({ manifest, files }: SitemapBuild, live: LiveState): Promise<void> {
    const digest = live.sr.sitemap_files?.manifest;
    const known = digest === undefined ? null : await readManifest(digest);
    const digests = known === null ? [] : digestsOf(known);
    const session = uploadSession(new Set(digests.map((file) => sitemapKey(file))));
    if (known !== null) session.markVerified(sitemapManifestKey(digest!), digest!);
    await forEachBounded(files, async ({ digest: file, bytes }) => {
      await session.put(sitemapKey(file), bytes, SITEMAP_TYPE);
    });
    await session.put(sitemapManifestKey(manifest.digest), manifest.bytes, JSON_TYPE);
  }

  /** Refuses a prepared release whose sitemap is not whole in the store any more. */
  async function requireSitemap({ sitemap_manifest: digest }: PublishIntent): Promise<void> {
    if (digest === undefined) return;
    const manifest = await readManifest(digest);
    if (manifest === null) throw lost('the list of parts');
    await forEachBounded(digestsOf(manifest), async (file) => {
      const found = await checkStoredBytes(store, sitemapKey(file), file);
      if (found.status !== 'same') throw lost('a file');
    });
  }

  return { storeSitemap, requireSitemap };
}
