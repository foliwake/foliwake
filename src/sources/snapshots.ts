// Snapshot store, manifests, sync attempts, selection CAS and the combined
// content root.
//
// Layout inside the site's stateDir (never in a bucket):
//   sources/<source-id>/snapshots/<snapshot-id>/manifest.json
//   sources/<source-id>/snapshots/<snapshot-id>/files/…
//   sources/<source-id>/selected.json
//   sources/<source-id>/tmp-<random>/            (an acquisition in progress)
//
// Only complete, valid snapshots ever get a snapshots/ directory: discovery
// complete, every item ready, every media reference materialized, no error
// diagnostic (content errors included), no ownership or identity conflict.
// Every sync job is a row in `source_attempts` (state database), whatever its
// outcome; a rejected attempt leaves the previous selection in place and is
// shown as such. selected.json is replaced atomically, only by the
// compare-and-set in selectSnapshot(), under the state lease. Nothing here
// touches preview/live refs, buckets or branch selections.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { documentRootsBelow, reserveDocumentPages } from '../collections/document-roots.js';

import { createPin } from '../shared/pins.js';
import { type SourceConfig, SourceError } from './config.js';
import {
  type IdentityState,
  commitBindings,
  readIdentityFile,
  readIdentityState,
  readIsStale,
  refuseBoundProblems,
  verifyIdentity,
} from './identity.js';
import { LOCAL_MARKDOWN_ID } from './local-markdown/index.js';
import { singleSourceRoot } from './single-source.js';
import { withStateLease } from './state-lease.js';
import type { KnownFiles } from '../content/known-files.js';
import type { NotReread } from './scoped.js';
import { phase } from '../observability/timings.js';
import type { PageMapper } from '../content/page-mapping.js';
import { pageMapperOf } from './mappings.js';
import {
  type ContentRootOptions,
  type ResolvedContentRoot,
  scanCombinedPages,
  readPublishedPages,
} from './content-root.js';
import { PinnedPages, bindPinnedPages } from './pinned-pages.js';
import { placeSources } from './placed-sources.js';
import { type SourceSite, compare } from './snapshot-records.js';
import { staleSources } from './snapshot-status.js';

export type { SnapshotItem, SnapshotManifest } from './snapshot-manifest.js';
export type { SelectOutcome, Selection, SnapshotId, SourceSite } from './snapshot-records.js';
export {
  findSource,
  isSnapshotId,
  isWorkingFolder,
  readManifest,
  readSelection,
  removeStaleTemps,
  replaceFile,
  selectSnapshot,
  selectionBlocked,
  snapshotDir,
  snapshotFilesDir,
  sourceDir,
} from './snapshot-records.js';
export type { SourceSummary, StaleSource } from './snapshot-status.js';
export { refuseStalePages, staleSources, summarizeSources } from './snapshot-status.js';
export { withStateLease } from './state-lease.js';
export type { ContentRootOptions, ResolvedContentRoot } from './content-root.js';
export { markdownFiles, readPublishedPages, refusePublishedPathClashes, sourceRelativeImage } from './content-root.js';

/**
 * The content root for dev/check/drafts/preview/publish (§7):
 * - one source whose plugin preserves layout: its folder (local Markdown,
 *   exactly as before) or its selected snapshot;
 * - otherwise a private directory with each source under `<source-id>/`:
 *   local Markdown folders pinned now (with their page IDs substituted where
 *   the persisted identity differs), other sources' selected snapshots.
 * With `persistIdentity`, the identity decision, its checks and the
 * write-ahead reservation of every new ID run in one state lease, before the
 * caller writes anything to the store. A remote source without a selection
 * fails with SOURCE_NOT_SYNCED (a disabled one is left out). Bound sources
 * missing from the configuration, identity conflicts, unaccepted ownership,
 * pages that would take a published path from another page, pages outside
 * their source's ownership, images of another source and paths claimed by two
 * sources fail before anything is prepared. Call dispose() when done.
 */
export async function resolveContentRoot(site: SourceSite, options: ContentRootOptions): Promise<ResolvedContentRoot> {
  const { registry, persistIdentity, publishedPages: reader, now = () => new Date() } = options;
  const sources = site.sources;
  const readInPlace = options.readInPlace ?? persistIdentity;
  const before = await readIdentityFile(site.dbPath, site.id);
  refuseBoundProblems(before, sources);
  const stale = await staleSources(site);
  if (sources.length === 1) {
    const opened = { registry, persistIdentity, reader, now, before, stale, readInPlace, documentRoots: options.documentRoots };
    const single = await singleSourceRoot(site, sources[0], opened);
    if (single) return single;
  }

  const { dir, remove: dispose } = await createPin(path.join(site.stateDir, 'tmp'), 'combined-');
  const root = path.join(dir, 'content');
  try {
    await mkdir(root, { recursive: true });
    let included: SourceConfig[] = [];
    let notReread: NotReread[] = [];
    let mapper: PageMapper | null = null;
    let known: KnownFiles | null = null;
    // The store is read before the lease (network); it is applied under the lease.
    const read = await readPublishedPages(site, reader);

    // Pins the folders and snapshots, decides identities and checks everything; returns the new bindings.
    const build = async (state: IdentityState, verified: boolean) => {
      const pinned = new PinnedPages();
      const placed = await placeSources(site, { root, pinned, readInPlace, documentRoots: options.documentRoots });
      ({ included, notReread } = placed);
      const rows = await bindPinnedPages(site, pinned, { state, verified, persistIdentity, now });
      // Ownership, isolation and published paths over the combined pages (front matter and image references, lexically).
      const roots = documentRootsBelow(options.documentRoots ?? new Map(), included.map((source) => source.id));
      mapper = reserveDocumentPages(pageMapperOf(placed.mapped), roots);
      const scanned = { included, files: pinned.markdown, digests: pinned.digests };
      const paths = await scanCombinedPages(site, dir, mapper, scanned);
      known = readInPlace ? pinned.knownBelow(root) : null;
      return { rows, paths, bound: pinned.folders.filter((p) => p.files.length).map((p) => p.source.id) };
    };

    let identity = before;
    let provisional = false;
    let pages = new Map<string, string>();
    if (persistIdentity) {
      await phase('content.pin', () => withStateLease(site, 'pin content sources', now, async (db) => {
        // Verify, decide, check and reserve in one lease: the write-ahead reservation precedes every store write.
        const { state, verified } = verifyIdentity(db, site.id, read, now, sources);
        const built = await build(state, verified);
        const pluginOf = new Map(sources.map((s) => [s.id, s.plugin]));
        commitBindings(db, site.id, built.rows, built.bound.map((id) => ({ source: id, plugin: pluginOf.get(id) ?? LOCAL_MARKDOWN_ID, binding: null })), now, built.paths);
        identity = readIdentityState(db, site.id);
        pages = built.paths;
      }));
    } else {
      provisional = read === null || read.error !== undefined || readIsStale(before, read);
      const built = await build(before, !provisional);
      identity = { ...before, bindings: [...before.bindings, ...built.rows] };
      pages = built.paths;
    }
    const sourceRoots = included.map((s) => s.id).sort(compare);
    const place = { root, sourceRoots, layout: 'combined' as const, pinWithLinks: path.dirname(dir), known };
    return { ...place, stale, notReread, identity, provisional, pages, mapper, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
