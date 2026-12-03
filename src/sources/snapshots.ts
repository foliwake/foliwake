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
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { createStateLock } from '../shared/state-lock.js';
import { type SourceConfig, SourceError } from './config.js';
import {
  type BindingRow,
  type IdentityState,
  bindKey,
  bindPageIds,
  boundSourceProblems,
  commitBindings,
  newBindingRows,
  readIdentityFile,
  readIdentityState,
  readIsStale,
  verifyIdentity,
} from './identity.js';
import { LOCAL_MARKDOWN_ID } from './local-markdown/index.js';
import { substituteFrontMatterId } from './plugin-helpers.js';
import { setBusyTimeout } from './state-db.js';
import { documentPageIds } from './snapshot-manifest.js';
import { type NotReread, notRereadItems } from './scoped.js';
import { phase } from '../observability/timings.js';
import type { PageMapper } from '../content/page-mapping.js';
import { type MappedRoot, pageMapperOf } from './mappings.js';
import {
  type ContentRootOptions,
  type ResolvedContentRoot,
  scanCombinedPages,
  checkFolderOwnership,
  linkTree,
  stateTemp,
  localRoot,
  noDispose,
  notSynced,
  pinWorkingFolder,
  readPublishedPages,
} from './content-root.js';
import { type SourceSite, compare, isWorkingFolder, readManifest, readSelection, snapshotDir, snapshotFilesDir } from './snapshot-records.js';
import { type StaleSource, staleSources } from './snapshot-status.js';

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
export type { ContentRootOptions, ResolvedContentRoot } from './content-root.js';
export { localRoot, markdownFiles, readPublishedPages, refusePublishedPathClashes, sourceRelativeImage } from './content-root.js';

/** Opens the state database and runs `fn` under the state lease. */
export async function withStateLease<T>(site: Pick<SourceSite, 'dbPath' | 'lockWaitMs'>, command: string, now: () => Date, fn: (db: DatabaseSync) => Promise<T>): Promise<T> {
  await mkdir(path.dirname(site.dbPath), { recursive: true });
  // Loaded here, like the publisher: importing node:sqlite warns on Node 22.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(site.dbPath);
  setBusyTimeout(db);
  const lock = createStateLock(db, { waitMs: site.lockWaitMs ?? 60000, label: 'sources', now });
  try {
    return await lock.run(command, () => fn(db));
  } finally {
    lock.dispose();
    db.close();
  }
}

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
export async function resolveContentRoot(site: SourceSite, { registry, persistIdentity, publishedPages: reader, now = () => new Date() }: ContentRootOptions): Promise<ResolvedContentRoot> {
  const sources = site.sources;
  const before = await readIdentityFile(site.dbPath, site.id);
  const bound = boundSourceProblems(before, sources);
  if (bound.length) throw new SourceError(bound[0].code, `${bound.map((p) => p.message).join(' ')} Nothing was changed.`);
  const stale = await staleSources(site);
  if (sources.length === 1) {
    const single = await singleSourceRoot(site, sources[0], { registry, persistIdentity, reader, now, before, stale });
    if (single) return single;
  }

  const dir = await mkdtemp(path.join(await stateTemp(site.stateDir), 'combined-')); // F2: links, not copies
  const root = path.join(dir, 'content');
  const dispose = (): Promise<void> => rm(dir, { recursive: true, force: true });
  try {
    await mkdir(root, { recursive: true });
    const included: SourceConfig[] = [];
    let notReread: NotReread[] = [];
    let mapper: PageMapper | null = null;
    // The store is read before the lease (network); it is applied under the lease.
    const read = await readPublishedPages(site, reader);

    // Pins the folders and snapshots, decides identities and checks everything; returns the new bindings.
    const build = async (state: IdentityState, verified: boolean) => {
      const pinned: Array<{ source: SourceConfig; files: Array<{ absolute: string; bytes: Buffer; nativeId: string }> }> = [];
      notReread = [];
      const mapped: MappedRoot[] = [];
      for (const source of [...sources].sort((a, b) => compare(a.id, b.id))) {
        const target = path.join(root, source.id);
        if (isWorkingFolder(source)) {
          mapped.push({ prefix: `${source.id}/`, source: source.id, rules: source.mappings ?? [] });
          pinned.push({ source, files: await pinWorkingFolder(source, target) });
          included.push(source);
          continue;
        }
        const selection = await readSelection(site, source.id);
        if (!selection) {
          if (source.enabled) throw notSynced(source);
          continue;
        }
        await linkTree(snapshotFilesDir(site, source.id, selection.snapshot), target);
        const manifest = await readManifest(site, source.id, selection.snapshot);
        mapped.push({ prefix: `${source.id}/`, source: source.id, rules: manifest.mappings ?? [], pageIds: documentPageIds(manifest) });
        notReread.push(...(await notRereadItems(source.id, snapshotDir(site, source.id, selection.snapshot), manifest, selection)));
        included.push(source);
      }
      const rows = await bindPinnedPages(site, sources, pinned, { state, verified, persistIdentity, now });
      // Ownership, isolation and published paths over the combined pages (front matter and image references, lexically).
      mapper = pageMapperOf(mapped);
      const paths = await scanCombinedPages(site, dir, mapper, included);
      return { rows, paths, bound: pinned.filter((p) => p.files.length).map((p) => p.source.id) };
    };

    let identity = before;
    let provisional = false;
    let pages = new Map<string, string>();
    if (persistIdentity) {
      await phase('content.pin', () => withStateLease(site, 'pin content sources', now, async (db) => {
        // Verify, decide, check and reserve in one lease: the write-ahead reservation precedes every store write.
        const { state, verified } = verifyIdentity(db, site.id, read, now);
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
    return { root, sourceRoots: included.map((s) => s.id).sort(compare), layout: 'combined', pinWithLinks: path.dirname(dir), stale, notReread, identity, provisional, pages, mapper, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** The content root of a single source that preserves its layout (its folder or its selected snapshot), or null. */
async function singleSourceRoot(
  site: SourceSite,
  source: SourceConfig,
  { registry, persistIdentity, reader, now, before, stale }: { registry: ContentRootOptions['registry']; persistIdentity: boolean; reader: ContentRootOptions['publishedPages']; now: () => Date; before: IdentityState; stale: StaleSource[] },
): Promise<ResolvedContentRoot | null> {
  const preserves = isWorkingFolder(source) || registry?.get(source.plugin)?.descriptor.capabilities.preservesLayout === true;
  if (preserves && isWorkingFolder(source)) {
    const root = localRoot(source);
    if (!root) throw new SourceError('SOURCE_CONFIG_INVALID', `source "${source.id}" has no content folder`);
    const mapper = pageMapperOf([{ prefix: '', source: source.id, rules: source.mappings ?? [] }]);
    if (!source.ownership.some((o) => o.kind === 'prefix' && o.path === '/')) await checkFolderOwnership(source, root, mapper);
    return { root, sourceRoots: null, layout: 'folder', stale, notReread: [], identity: before, provisional: false, pages: null, mapper, dispose: noDispose };
  }
  if (preserves) {
    const selection = await readSelection(site, source.id);
    if (!selection) throw notSynced(source);
    // A single remote source binds at sync, but its pin still verifies (lost database, provenance, stale backup).
    let identity = before;
    if (persistIdentity) {
      const read = await readPublishedPages(site, reader);
      await withStateLease(site, 'verify content sources', now, async (db) => {
        identity = verifyIdentity(db, site.id, read, now).state;
      });
    }
    const manifest = await readManifest(site, source.id, selection.snapshot);
    const notReread = await notRereadItems(source.id, snapshotDir(site, source.id, selection.snapshot), manifest, selection);
    const mapper = pageMapperOf([{ prefix: '', source: source.id, rules: manifest.mappings ?? [], pageIds: documentPageIds(manifest) }]);
    const pages = new Map(manifest.items.map((i) => [i.page_id, i.path]));
    return { root: snapshotFilesDir(site, source.id, selection.snapshot), sourceRoots: null, layout: 'snapshot', pinWithLinks: path.join(site.stateDir, 'tmp'), stale, notReread, identity, provisional: false, pages, mapper, dispose: noDispose };
  }
  return null;
}

/** One order-independent identity decision for every pinned folder page; substitutes the bound IDs, returns the new rows. */
async function bindPinnedPages(
  site: SourceSite,
  sources: SourceSite['sources'],
  pinned: Array<{ source: SourceConfig; files: Array<{ absolute: string; bytes: Buffer; nativeId: string }> }>,
  { state, verified, persistIdentity, now }: { state: IdentityState; verified: boolean; persistIdentity: boolean; now: () => Date },
): Promise<BindingRow[]> {
  // One order-independent identity decision for every pinned folder page.
  const requests = pinned.flatMap((p) => p.files.map((f) => ({ source: p.source.id, nativeId: f.nativeId })));
  const outcome = bindPageIds({ sources, requests, state });
  if (outcome.conflicts.length) throw new SourceError(outcome.conflicts[0].code, `${outcome.conflicts.map((c) => `${c.source}: ${c.message}`).join('; ')}. Nothing was changed.`);
  const rows = newBindingRows(site.id, outcome, now);
  if (rows.length && persistIdentity && !verified) {
    throw new SourceError('SOURCE_IDENTITY_UNVERIFIED', `site "${site.id}": ${rows.length} new page id(s) (${rows.slice(0, 5).map((r) => r.page_id).join(', ')}${rows.length > 5 ? ', …' : ''}) cannot be reserved: the published releases could not be read completely from the store (or only an older copy). Make the store reachable and run again; nothing is bound from a remembered list. Nothing was changed.`);
  }
  for (const p of pinned) {
    for (const f of p.files) {
      const pageId = outcome.assigned.get(bindKey(p.source.id, f.nativeId))?.pageId ?? f.nativeId;
      if (pageId !== f.nativeId) await writeFile(f.absolute, substituteFrontMatterId(f.bytes, pageId));
    }
  }
  return rows;
}
