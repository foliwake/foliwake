// Pieces of the content root (snapshots.ts resolveContentRoot): its result, folder pins and path checks.
import { readdir } from 'node:fs/promises';

import path from 'node:path';

import type { KnownFiles } from '../content/known-files.js';
import type { DocumentRoots } from '../collections/document-roots.js';
import type { PageMapper } from '../content/page-mapping.js';
import { buildSite } from '../content/site.js';
import type { Digest } from '../shared/canonical.js';
import { createPublishMediaProvider } from '../media/index.js';
import { pageCacheIn } from '../content/page-cache.js';
import { phase } from '../observability/timings.js';
import { type SourceConfig, SourceError, ownsPath } from './config.js';
import {
  type IdentityState,
  type PublishedPages,
  type PublishedPagesReader,
  readIdentityFile,
  readStopAt,
} from './identity.js';
import type { PluginRegistry } from './registry.js';
import { type SourceSite, compare } from './snapshot-records.js';
import type { StaleSource } from './snapshot-status.js';
import type { NotReread } from './scoped.js';

/** The content root a command reads, with how image paths map to source roots. */
export interface ResolvedContentRoot {
  root: string;
  /**
   * null: one source whose root is `root` itself (digests unchanged).
   * Otherwise the source IDs whose directories `root` contains: a page's
   * source_digest uses image paths relative to `<root>/<source-id>/`.
   */
  sourceRoots: string[] | null;
  layout: 'folder' | 'snapshot' | 'combined';
  /**
   * F2: the folder of pins where a publication mounts this root (a snapshot: nobody writes into it, so it is read
   * where it is). A combined root lies in it: that is a pin already, read where it is until dispose(). Absent: copied.
   */
  pinWithLinks?: string | null;
  /**
   * What the manifests of the root's snapshots say of its files (content/known-files.ts): a publication that is given
   * it lists no folder and opens no page that did not change. Null or absent: the folders are listed.
   */
  known?: KnownFiles | null;
  /** Snapshot-mode sources whose latest sync was not accepted (refuseStalePages()). */
  stale: StaleSource[];
  /**
   * Pages of the pinned snapshots that the selecting sync did not read (kept from the base by a
   * scoped update): refused for live publication by refuseStalePages() (SOURCE_PAGE_NOT_REREAD).
   */
  notReread: NotReread[];
  /** The identity state the page IDs were computed from (bindings after this pin). */
  identity: IdentityState;
  /**
   * True when new page IDs could not be verified against the store's
   * published releases (read-only commands without store access): they are
   * shown, never persisted.
   */
  provisional: boolean;
  /** Page ID → path of every page in this content root (null for the no-ledger layouts, which need no path check). */
  pages: Map<string, string> | null;
  /**
   * The path mappings of the root's sources (buildSite `mapper`): a working folder's from the configuration,
   * a snapshot's from its manifest (the rules it was synced with). null: no source has any.
   */
  mapper: PageMapper | null;
  dispose(): Promise<void>;
}

export interface ContentRootOptions {
  /** Trusted site-code roots excluded before pages are validated or assigned an identity. */
  documentRoots?: DocumentRoots | undefined;
  /** Plugins (preservesLayout of a single remote source); null: not loaded. */
  registry: PluginRegistry | null;
  /** Bind and reserve new identities (preview/publish); read-only commands do not. */
  persistIdentity: boolean;
  /**
   * Reads the site's live and preview chains from the store (every
   * rollback-reachable release on the first read); null when the store
   * cannot be read. Needed outside the single-folder layout.
   */
  publishedPages?: PublishedPagesReader | undefined;
  /**
   * Selected snapshots are read where they are (shared/mounts.ts) and not linked file by file. Default: as
   * `persistIdentity`, so for a preview or a publication. The read-only commands walk the folders of the root in
   * ways of their own (the checks, the watcher of `dev`), and such a walk passes a link over: they still get links.
   */
  readInPlace?: boolean | undefined;
  now?: () => Date;
}

export const noDispose = async (): Promise<void> => {};

// Copies a folder like the publication pin (src/shared/copy-tree.ts); links a selected snapshot's (F2).
export { copyTree, linkTree } from '../shared/copy-tree.js';

/** Every `.md` file below `root` (relative, `/`-separated, sorted), skipping names that start with `.`. */
export async function markdownFiles(root: string, relative: string[] = []): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(root, ...relative), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) out.push(...(await markdownFiles(root, [...relative, entry.name])));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push([...relative, entry.name].join('/'));
  }
  return out.sort(compare);
}

// Ownership of every page path of a single local folder (read lexically).
export async function checkFolderOwnership(
  source: SourceConfig,
  root: string,
  mapper: PageMapper | null,
): Promise<void> {
  const site = await buildSite({
    cwd: root,
    contentRoot: root,
    media: createPublishMediaProvider({ contentRoot: root }),
    renderPages: () => false,
    mapper,
  });
  const problems = site.pages
    .filter((p) => p.path !== null && !ownsPath(source.ownership, p.path))
    .map((p) => `${p.source}: path ${p.path} is not owned by source "${source.id}" (owns ${source.owns.join(', ')})`);
  if (problems.length) throw new SourceError('SOURCE_PATH_NOT_OWNED', `${problems.join('; ')}. Nothing was changed.`);
}

export function notSynced(source: SourceConfig): SourceError {
  return new SourceError(
    'SOURCE_NOT_SYNCED',
    `source "${source.id}" (${source.plugin}) has no selected snapshot; run \`foliwake source sync --source ${source.id}\` first. Nothing was changed.`,
  );
}

/** Reads the store for an identity decision, tolerating a failing reader (null = unverified). */
export async function readPublishedPages(
  site: Pick<SourceSite, 'dbPath' | 'id'>,
  reader: PublishedPagesReader | undefined,
): Promise<PublishedPages | null> {
  if (!reader) return null;
  const before = await readIdentityFile(site.dbPath, site.id);
  return reader(readStopAt(before)).catch(() => null);
}

/** The Markdown files of a combined root (absolute), and the digests of those that are pages of a snapshot. */
interface ScannedFiles {
  files: readonly string[];
  digests?: ReadonlyMap<string, Digest> | undefined;
}

/**
 * Scans the combined pages (front matter and image references, lexically; nothing rendered) and checks them
 * (checkCombinedPages). Unchanged pages come from the state directory's page cache; one with a digest is not opened
 * for that.
 */
export async function scanCombinedPages(
  site: Pick<SourceSite, 'stateDir'>,
  dir: string,
  mapper: PageMapper | null,
  { included, files, digests }: { included: readonly SourceConfig[] } & ScannedFiles,
): Promise<Map<string, string>> {
  const contentRoot = path.join(dir, 'content');
  const media = createPublishMediaProvider({ contentRoot });
  const pageCache = pageCacheIn(site.stateDir, 'source-scan', {});
  const digestOf = (file: string): Digest | undefined => digests?.get(file);
  const options = { cwd: dir, contentRoot, media, renderPages: () => false, mapper, pageCache, files, digestOf };
  const scanned = await phase('content.scan', () => buildSite(options));
  return checkCombinedPages(scanned, included);
}

/** Ownership, isolation and paths over the combined pages: page ID → path, or the first problem thrown. */
export function checkCombinedPages(
  scanned: Awaited<ReturnType<typeof buildSite>>,
  included: readonly SourceConfig[],
): Map<string, string> {
  const byId = new Map(included.map((s) => [s.id, s]));
  const problems: Array<{ code: 'SOURCE_PATH_NOT_OWNED' | 'SOURCE_PATH_CONFLICT'; message: string }> = [];
  const claimed = new Map<string, string>();
  const paths = new Map<string, string>();
  for (const page of scanned.pages) {
    const sourceId = page.source.split('/')[0];
    const source = byId.get(sourceId);
    if (!source) continue;
    const inSource = page.source.slice(sourceId.length + 1);
    if (page.path !== null) {
      if (!ownsPath(source.ownership, page.path))
        problems.push({
          code: 'SOURCE_PATH_NOT_OWNED',
          message: `${sourceId}: ${inSource}: path ${page.path} is not owned by source "${sourceId}" (owns ${source.owns.join(', ')})`,
        });
      const other = claimed.get(page.path);
      if (other !== undefined && other !== sourceId)
        problems.push({
          code: 'SOURCE_PATH_CONFLICT',
          message: `path ${page.path} is claimed by sources "${other}" and "${sourceId}"`,
        });
      claimed.set(page.path, sourceId);
      if (page.id !== null) paths.set(page.id, page.path);
    }
    for (const image of page.images) {
      if (!image.startsWith(`${sourceId}/`))
        problems.push({
          code: 'SOURCE_PATH_NOT_OWNED',
          message: `${sourceId}: ${inSource}: image ${image} lies outside source "${sourceId}"`,
        });
    }
  }
  if (problems.length)
    throw new SourceError(
      problems[0].code,
      `${problems.map((p) => `${p.code}: ${p.message}`).join('; ')}. Nothing was changed.`,
    );
  return paths;
}

/**
 * Published pages are never renamed: a page of this
 * preview/publication may not take a path where another page ID is now
 * (live for publish, preview for preview), unless that page leaves the path
 * in the same publication. Only the requested pages are checked
 * (`requested` null = every page of the content root), so a pending move
 * elsewhere never blocks an unrelated update. A path that only a retired
 * source has in the preview is free: the next preview has none of its pages.
 */
export function refusePublishedPathClashes(
  content: {
    pages: ReadonlyMap<string, string> | null;
    identity: Pick<IdentityState, 'ledger'> & Partial<Pick<IdentityState, 'retired'>>;
  },
  requested: readonly string[] | null,
  channel: 'live' | 'preview',
): void {
  if (!content.pages) return;
  const pages = content.pages;
  const ids = requested ?? [...pages.keys()];
  const chosen = new Set(ids);
  const holderAt = new Map<string, string>();
  const retired = new Set((content.identity.retired ?? []).map((row) => row.source));
  for (const row of content.identity.ledger) {
    const isLeft = channel === 'preview' && row.live_path === null && row.owner !== null && retired.has(row.owner);
    const now = channel === 'live' ? row.live_path : row.preview_path;
    if (now !== null && !isLeft) holderAt.set(now, row.page_id);
  }
  const problems: string[] = [];
  for (const id of ids) {
    const target = pages.get(id);
    if (target === undefined) continue;
    const holder = holderAt.get(target);
    if (holder === undefined || holder === id) continue;
    const leaving = chosen.has(holder) && pages.get(holder) !== target;
    if (leaving) continue;
    const next = pages.get(holder);
    problems.push(
      next !== undefined && next !== target
        ? `page ${id} would take ${target}, where ${holder} is ${channel} now; ${holder} moves to ${next}: publish ${holder} first (or both together), then ${id}. No content change is needed.`
        : `page ${id} would take ${target}, where ${holder} is ${channel} now; a published page is never renamed: give ${id} another path, or move/unpublish ${holder} first.`,
    );
  }
  if (problems.length)
    throw new SourceError('SOURCE_PUBLISHED_PATH_CONFLICT', `${problems.join(' ')} Nothing was changed.`);
}

/** A content-root-relative image path relative to its page's source root (combined layout). */
export function sourceRelativeImage(sourceRoots: readonly string[] | null, pageSource: string, image: string): string {
  if (!sourceRoots) return image;
  const owner = sourceRoots.find((id) => pageSource.startsWith(`${id}/`));
  return owner && image.startsWith(`${owner}/`) ? image.slice(owner.length + 1) : image;
}
