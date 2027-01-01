// The engine render of a sync (coordinator.ts acquire): the materialized source compiled the way
// preview and publication will compile it, only to report what they would; the HTML is discarded.
import path from 'node:path';
import type { PageAssets } from '../content/page-assets.js';
import type { ProcessPageOptions } from '../content/page.js';
import type { PageMapper } from '../content/page-mapping.js';
import { buildSite } from '../content/site.js';
import { type PageCache, pageCacheIn } from '../content/page-cache.js';
import { createLocalMediaProvider } from '../media/index.js';
import { type DataSettings, dataCacheContext, dataSettingsOfExtensions } from '../files/kinds.js';
import { type BlobLookup, NO_STORE_AT_SYNC } from '../files/pointed.js';
import { createLocalDataProvider } from '../files/provider.js';
import { checkPagePointers, oncePerBlob } from './pointer-check.js';
import { type KindLimit, imageLimitsOf } from '../files/size-limits.js';

/** What pages are compiled with in a sync: the live code's block definitions, default dialect and reference tables. */
export type LiveCompilation = ProcessPageOptions['siteBlocks'] & {
  redirects?: import('@foliwake/release-formats/site-config').RedirectSource[];
  authoringDefault?: string;
  /** The `links.external` globs of its site.yaml: links to those pages are not reported. */
  externalLinks?: string[];
  references?: ProcessPageOptions['references'];
  /** The `readers` of its site.yaml: the right of closed blocks. */
  readers?: ProcessPageOptions['readers'];
  /** The code release all of this was read from (the page cache's context); absent: pages are not cached. */
  codeRelease?: string;
};

export interface MaterializedRender {
  /** the folder the source was materialized into (content root and page paths) */
  filesDir: string;
  /** the job's temporary folder */
  tmp: string;
  siteBlocks: LiveCompilation | undefined;
  authoringDefault: string | null;
  mapper: PageMapper | null;
  /** The site's state directory (its page cache); absent: no page cache. */
  stateDir?: string | undefined;
  /** The digest of a materialized file (`files/`-relative), when known: a cached page's images are checked by it. */
  digestOf?: ((file: string) => string | undefined) | undefined;
  /** The site's data extensions (sync option `dataExtensions`): data links are checked; absent: none. */
  dataExtensions?: readonly string[] | undefined;
  /** Each data kind's limit on the site (sync option `dataLimits`); absent: the defaults. */
  dataLimits?: Readonly<Record<string, KindLimit>> | undefined;
  /** The site's store, asked about each pointer's blob (sync option `pointerBlobs`); absent: pointers fail. */
  pointerBlobs?: BlobLookup | undefined;
  /** The sync's own: aborted when it is cancelled or out of time; a check of a data file then stops. */
  signal?: AbortSignal | undefined;
  /** The collection inputs of the source (its table files): a page may not link them as data files. */
  reserved?: readonly string[] | undefined;
  /** How `asset:` references are resolved (sync-assets.ts); null or absent: a page that has one is an error. */
  assets?: PageAssets | null | undefined;
}

type RenderData = Pick<MaterializedRender, 'dataExtensions' | 'dataLimits' | 'pointerBlobs' | 'signal' | 'reserved'>;

/** The data options of a sync's render, from the job's sync options; none without data files. */
export function renderDataOf(job: {
  options: Omit<RenderData, 'signal' | 'reserved'>;
  controller: AbortController;
  tables?: { requests: readonly { path: string }[] } | null;
}): RenderData {
  const { dataExtensions, dataLimits, pointerBlobs } = job.options;
  if (!dataExtensions) return {};
  const blobs = pointerBlobs ? { pointerBlobs: oncePerBlob(pointerBlobs) } : {}; // once per blob in this sync
  const reserved = job.tables?.requests.map((request) => request.path) ?? [];
  const inputs = reserved.length > 0 ? { reserved } : {};
  return { dataExtensions, ...(dataLimits ? { dataLimits } : {}), ...blobs, signal: job.controller.signal, ...inputs };
}

export async function renderMaterialized(render: MaterializedRender) {
  const { filesDir, tmp, siteBlocks, authoringDefault, mapper } = render;
  // Images are read, inspected and decoded (the codes preview/publish report), never encoded into variants: the
  // HTML is discarded here. describe() never writes, so the cache folder stays unused. An encoding failure is
  // reported by preview/publish.
  const cacheDir = path.join(tmp, 'scratch', 'media-unused');
  const limits = imageLimitsOf(syncDataSettings(render));
  const media = createLocalMediaProvider({ contentRoot: filesDir, cacheDir, limits });
  const references = siteBlocks?.references;
  const externalLinks = siteBlocks?.externalLinks;
  const readers = siteBlocks?.readers;
  const built = await buildSite({
    cwd: filesDir,
    contentRoot: filesDir,
    media,
    siteBlocks,
    authoringDefault,
    mapper,
    references,
    externalLinks,
    readers,
    pageCache: syncPageCache(render),
    assets: render.assets ?? null,
    ...dataOption(render),
  });
  // Pages the page cache gave back did not ask the store: every pointer is checked again here (pointer-check.ts).
  const blobs = render.pointerBlobs ?? NO_STORE_AT_SYNC;
  if (syncDataSettings(render)) await checkPagePointers(built.pages, filesDir, blobs, render.signal);
  return built;
}

// The data setting a sync renders with: the extensions and the site's limits; none without data files.
function syncDataSettings({ dataExtensions, dataLimits, reserved }: RenderData): DataSettings | null {
  if (!dataExtensions) return null;
  const inputs = reserved ? { reserved } : {};
  return { ...dataSettingsOfExtensions(dataExtensions), ...(dataLimits ? { limits: dataLimits } : {}), ...inputs };
}

// A sync selects nothing whose pointer names a blob the store does not hold (file-layer §4): its data provider asks
// the store, or, without one, refuses every pointer.
function dataOption(render: RenderData & { filesDir: string }) {
  const data = syncDataSettings(render);
  if (!data) return {};
  const blobs = render.pointerBlobs ?? NO_STORE_AT_SYNC;
  const provider = createLocalDataProvider({
    contentRoot: render.filesDir,
    settings: data,
    blobs,
    signal: render.signal,
  });
  return { data, dataProvider: provider };
}

// Unchanged pages (their bytes, mapping and images) compiled with the same code are not compiled again.
function syncPageCache(render: MaterializedRender): PageCache | null {
  const { stateDir, digestOf, siteBlocks, authoringDefault } = render;
  if (stateDir === undefined || digestOf === undefined) return null;
  if (siteBlocks?.pack && siteBlocks.codeRelease === undefined) return null; // which code is unknown
  const code = siteBlocks
    ? {
        codeRelease: siteBlocks.codeRelease ?? null,
        problem: siteBlocks.problem ?? null,
        soft: siteBlocks.soft ?? false,
      }
    : null;
  const data = dataCacheContext(syncDataSettings(render));
  const names = siteBlocks?.references?.entities
    ? { collections: [...siteBlocks.references.entities.collections.keys()] }
    : {};
  const compile = { code, references: siteBlocks?.references !== undefined, authoringDefault, ...data, ...names };
  return pageCacheIn(stateDir, 'sync', compile, { digestOf, assets: render.assets });
}
