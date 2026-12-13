// The engine render of a sync (coordinator.ts acquire): the materialized source compiled the way
// preview and publication will compile it, only to report what they would; the HTML is discarded.
import path from 'node:path';
import type { ProcessPageOptions } from '../content/page.js';
import type { PageMapper } from '../content/page-mapping.js';
import { buildSite } from '../content/site.js';
import { type PageCache, pageCacheIn } from '../content/page-cache.js';
import { createLocalMediaProvider } from '../media/index.js';
import { type DataSettings, dataCacheContext, dataSettingsOfExtensions } from '../files/kinds.js';
import { type KindLimit, imageLimitsOf } from '../files/size-limits.js';

/** What pages are compiled with in a sync: the live code's block definitions, default dialect and reference tables. */
export type LiveCompilation = ProcessPageOptions['siteBlocks'] & {
  authoringDefault?: string;
  /** The `links.external` globs of its site.yaml: links to those pages are not reported. */
  externalLinks?: string[];
  references?: ProcessPageOptions['references'];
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
}

type RenderData = Pick<MaterializedRender, 'dataExtensions' | 'dataLimits'>;

/** The data options of a sync's render, from the job's sync options; none without data files. */
export function renderDataOf(job: { options: RenderData }): RenderData {
  const { dataExtensions, dataLimits } = job.options;
  if (!dataExtensions) return {};
  return { dataExtensions, ...(dataLimits ? { dataLimits } : {}) };
}

export function renderMaterialized(render: MaterializedRender) {
  const { filesDir, tmp, siteBlocks, authoringDefault, mapper } = render;
  // Images are read, inspected and decoded (the codes preview/publish report), never encoded into variants: the
  // HTML is discarded here. describe() never writes, so the cache folder stays unused. An encoding failure is
  // reported by preview/publish.
  const cacheDir = path.join(tmp, 'scratch', 'media-unused');
  const limits = imageLimitsOf(syncDataSettings(render));
  const media = createLocalMediaProvider({ contentRoot: filesDir, cacheDir, limits });
  const references = siteBlocks?.references;
  const externalLinks = siteBlocks?.externalLinks;
  return buildSite({
    cwd: filesDir, contentRoot: filesDir, media, siteBlocks, authoringDefault, mapper, references, externalLinks,
    pageCache: syncPageCache(render),
    ...dataOption(render),
  });
}

// The data setting a sync renders with: the extensions and the site's limits; none without data files.
function syncDataSettings({ dataExtensions, dataLimits }: RenderData): DataSettings | null {
  if (!dataExtensions) return null;
  return { ...dataSettingsOfExtensions(dataExtensions), ...(dataLimits ? { limits: dataLimits } : {}) };
}

function dataOption(render: RenderData): { data?: DataSettings } {
  const data = syncDataSettings(render);
  return data ? { data } : {};
}

// Unchanged pages (their bytes, mapping and images) compiled with the same code are not compiled again.
function syncPageCache(render: MaterializedRender): PageCache | null {
  const { stateDir, digestOf, siteBlocks, authoringDefault } = render;
  if (stateDir === undefined || digestOf === undefined) return null;
  if (siteBlocks?.pack && siteBlocks.codeRelease === undefined) return null; // which code is unknown
  const code = siteBlocks
    ? { codeRelease: siteBlocks.codeRelease ?? null, problem: siteBlocks.problem ?? null, soft: siteBlocks.soft ?? false }
    : null;
  const data = dataCacheContext(syncDataSettings(render));
  const compile = { code, references: siteBlocks?.references !== undefined, authoringDefault, ...data };
  return pageCacheIn(stateDir, 'sync', compile, { digestOf });
}
