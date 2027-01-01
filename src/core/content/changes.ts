// The work of `content.changes`: the working pages compared with live by page id,
// including referenced images.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { BRAND } from '@foliwake/release-formats/brand';
import { buildSite } from '../../content/index.js';
import { checkedAssets, imageLimitOf, siteAssetCatalog } from '../../catalog/index.js';
import type { PageAssets } from '../../content/page-assets.js';
import type { PageMapper } from '../../content/page-mapping.js';
import { readSiteCode } from '../../content/site-code.js';
import { channelEntries } from '../../operations/channel-entries.js';
import { type LiveSiteCode, readLiveSiteBlocks } from '../../operations/site-content.js';
import type { SiteRefRecord } from '../../publish/records.js';
import { readPageDataInputs } from '../../content/page-data-inputs.js';
import type { DataSettings } from '../../files/kinds.js';
import { pageInputDigest } from '../../shared/page-inputs.js';
import { sourceRelativeImage } from '../../sources/snapshots.js';
import { openStore, ensureBucket } from '../../store/index.js';
import type { Store } from '../../store/types.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { scrubberFor } from '../scrub.js';
import { credentialedSite } from '../sites/settings.js';
import type { PageChange } from './schemas.js';
import { pageFileNames } from './page-files.js';
import { openWorkspaceContent } from './workspace.js';

const C = BRAND.command;

// With no live release nothing else says what pages will be compiled against.
async function workingSiteCode(codeRoot: string): Promise<LiveSiteCode> {
  const { pack, authoringDefault, externalLinks, settings } = await readSiteCode(codeRoot);
  const { readers } = settings;
  const code = { pack, externalLinks, ...(readers ? { readers } : {}) };
  return authoringDefault === null ? code : { ...code, authoringDefault };
}

export interface ComparePagesOptions {
  cwd: string;
  codeRoot?: string;
  contentRoot: string;
  store: Pick<Store, 'get'> | null;
  sourceRoots?: readonly string[] | null;
  mapper?: PageMapper | null;
  /** The site's data setting: data links are checked and their files are inputs of the page; absent: none. */
  data?: DataSettings | null;
  /** How `asset:` references resolve: which items a page names is part of its input digest. */
  assets?: PageAssets | null;
}

// `sourceRoots`: a combined multi-source root (image paths relative to each page's source, as publication does).
// `mapper`: the path mappings of its sources (buildSite `mapper`).
type Compared = { live: SiteRefRecord | null; rows: PageChange[] };

export async function comparePages(options: ComparePagesOptions): Promise<Compared> {
  const { cwd, codeRoot = cwd, contentRoot, store, sourceRoots = null, mapper = null, data = null } = options;
  const { assets = null } = options;
  const live = store ? await channelEntries(store, 'live') : null;
  const code = store && live ? await readLiveSiteBlocks(store) : await workingSiteCode(codeRoot);
  const authoringDefault = code.authoringDefault ?? null;
  const { externalLinks, readers } = code;
  const compile = { siteBlocks: code, authoringDefault, externalLinks, readers };
  const site = await buildSite({ cwd, contentRoot, ...compile, mapper, sourceRoots, data, assets });
  const remaining = new Map(live?.entries ?? []);
  const rows: PageChange[] = [];
  for (const page of site.pages) {
    const errors = page.diagnostics.filter((d) => d.severity === 'error');
    let state: PageChange['state'];
    let detail = '';
    if (!page.id) {
      rows.push({ id: null, path: null, file: page.file, state: 'invalid', detail: `${errors.length} error(s)` });
      continue;
    }
    const current = remaining.get(page.id);
    remaining.delete(page.id);
    if (errors.length) {
      state = 'invalid';
      detail = `${errors.length} error(s); \`${C} page check\` for details`;
    } else {
      const markdownBytes = await readFile(path.join(contentRoot, page.source));
      const images: Array<{ path: string; bytes: Buffer }> = [];
      for (const image of page.images ?? []) images.push({ path: sourceRelativeImage(sourceRoots, page.source, image), bytes: await readFile(path.join(contentRoot, image)) });
      const rename = (file: string) => sourceRelativeImage(sourceRoots, page.source, file);
      const data = await readPageDataInputs(contentRoot, page.data, rename);
      const digest = pageInputDigest({ markdownBytes, images, mapped: page.mapped, data, assets: page.assets?.items });
      if (!current) state = 'new';
      else if (current.path !== page.path) {
        state = 'path changed';
        detail = `${current.path} → ${page.path} (URL changes only when published)`;
      } else if (current.sourceDigest !== digest) state = 'changed';
      else state = 'unchanged';
    }
    rows.push({ id: page.id, path: page.path, file: page.file, state, detail });
  }
  for (const [id, entry] of remaining) {
    rows.push({ id, path: entry.path, file: null, state: 'live only', detail: `no local file; only \`${C} page unpublish ${id} --latest-live\` removes it` });
  }
  rows.sort((a, b) => String(a.id ?? a.file).localeCompare(String(b.id ?? b.file)));
  return { live: live ? live.ref : null, rows };
}

export async function readChanges(runtime: CoreRuntime, site: CoreSite, { changedOnly = false }: { changedOnly?: boolean | undefined }) {
  const config = await credentialedSite(runtime, site.id);
  const store = openStore(config.store);
  await ensureBucket(store, { create: false }); // only initialising a site creates its bucket
  const content = await openWorkspaceContent(runtime, config, { store: true });
  const filesFrom = content.sourceRoots ? content.root : config.codeRoot;
  let compared: Awaited<ReturnType<typeof comparePages>>;
  try {
    const where = { cwd: filesFrom, codeRoot: config.codeRoot, contentRoot: content.root, store };
    const layout = { sourceRoots: content.sourceRoots, mapper: content.mapper, data: config.data ?? null };
    const catalog = { catalog: siteAssetCatalog(config), maxBytes: imageLimitOf(config), suggest: false };
    compared = await comparePages({ ...where, ...layout, assets: checkedAssets(catalog) });
  } finally {
    await content.dispose();
  }
  const { live, rows } = compared;
  const count = (...states: Array<PageChange['state']>) => rows.filter((row) => states.includes(row.state)).length;
  const names = pageFileNames({ cwd: filesFrom, contentRoot: content.root, scrub: scrubberFor(site.privateValues) });
  return {
    live,
    pages: (changedOnly ? rows.filter((row) => row.state !== 'unchanged') : rows).map((row) => ({ ...row, file: row.file && names.file(row.file) })),
    counts: { changed: count('changed', 'path changed'), new: count('new'), invalid: count('invalid'), liveOnly: count('live only') },
    provisional: content.provisional,
  };
}
