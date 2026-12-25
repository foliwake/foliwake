// A site's pages as the Pages answers read them: every page with its status, the folders with their
// counts, and the releases they come from. Each request reads the two refs, the root of the media
// catalog and the selection files; the rest is built once per preview, live, state of the catalog and
// selected snapshots (view-cache.ts), so a request on a site of thousands of pages costs three store
// reads and work on the kept view.
import { EPOCH_KEY, siteAssets } from '../../catalog/index.js';
import { siteReading } from '../../collections/reading.js';
import { readChrome } from '../../operations/shell-chrome.js';
import { recordedPreview } from '../../operations/recorded-preview.js';
import type { CredentialedSite } from '../../sites/config.js';
import { siteLinks } from '../../sites/urls.js';
import { readIdentityFile } from '../../sources/identity.js';
import { openStore } from '../../store/index.js';
import type { Store } from '../../store/types.js';
import { digestBytes } from '../../shared/canonical.js';
import { refusal } from '../errors.js';
import type { CoreRuntime } from '../runtime.js';
import { credentialedSite } from '../sites/settings.js';
import { bothUpdates, dataUpdatedPages, mediaUpdates } from './data-updated.js';
import { type Selections, editedPages, readSelections } from './edited.js';
import { type FolderIndex, buildFolders } from './folders.js';
import { type PageRow, pageRows } from './page-rows.js';
import { type Refs, type Side, readRefs, readSide } from './release-sides.js';
import { forgetKept, keptOr } from './view-cache.js';

/** The bases the review links of pages are built from (src/sites/urls.ts); never with a credential. */
export interface LinkBases {
  preview: string | null;
  live: string | null;
}

export interface PagesView {
  preview: string | null;
  live: string | null;
  /** Whether `edited` could be told (the preview's snapshots are recorded). */
  editsKnown: boolean;
  /** Whether `dataUpdated` could be told (the preview's code, tables and records were read). */
  dataKnown: boolean;
  /** Whether the view may be kept: its marks were told with every collection derived (data-updated.ts). */
  dataKeep: boolean;
  /** Every page, sorted by path. */
  rows: readonly PageRow[];
  /** The preview's pages by ID. */
  previewPages: ReadonlyMap<string, PageRow>;
  folders: FolderIndex;
  /** Read from the site's settings on each request: they change without a release. */
  links: LinkBases;
}

const PREVIEW_CHANGED = 'The preview changed since you read it; read the pages again.';

async function sourcesOf(site: CredentialedSite): Promise<(pageId: string) => string | null> {
  const identity = await readIdentityFile(site.dbPath, site.id).catch(() => null);
  const byPage = new Map((identity?.bindings ?? []).map((binding) => [binding.page_id, binding.source]));
  const single = site.sources.length === 1 ? site.sources[0].id : null;
  return (pageId) => byPage.get(pageId) ?? single;
}

async function sidesOf(store: Store, refs: Refs): Promise<{ preview: Side | null; live: Side | null }> {
  const [preview, live] = await Promise.all([
    refs.preview ? readSide(store, 'preview', refs.preview) : null,
    refs.live ? readSide(store, 'live', refs.live) : null,
  ]);
  return { preview, live };
}

async function buildView(
  site: CredentialedSite,
  store: Store,
  refs: Refs,
  selections: Selections | null,
): Promise<Omit<PagesView, 'links'>> {
  const { preview, live } = await sidesOf(store, refs);
  const chrome = preview ? await readChrome(store, preview.code).catch(() => null) : null;
  const recorded = preview ? await recordedPreview(site.dbPath, preview.release).catch(() => null) : null;
  const edited = await editedPages(site, recorded?.inputs ?? null, selections);
  const pinned = selections === null ? null : pinnedOf(selections);
  const reading = site.collections === true ? siteReading(site) : null;
  const collections = await dataUpdatedPages(reading, store, preview, pinned);
  const data = bothUpdates(collections, await mediaUpdates(siteAssets(site, store).catalog, store, preview));
  const sourceOf = await sourcesOf(site);
  const rows = pageRows({ preview, live, chrome, sourceOf, edited: edited.pages, dataUpdated: data.pages });
  const previewPages = new Map(rows.filter((row) => row.status !== 'live-only').map((row) => [row.id, row]));
  const folders = buildFolders(rows);
  const known = { editsKnown: edited.known, dataKnown: data.known, dataKeep: data.keep };
  return { preview: refs.preview, live: refs.live, ...known, rows, previewPages, folders };
}

/** What the media catalog's one mutable record holds now: it changes with every change of the catalog; null: none. */
async function catalogMark(store: Pick<Store, 'get'>): Promise<string | null> {
  const root = await store.get(EPOCH_KEY);
  return root.status === 'ok' ? digestBytes(root.body) : null;
}

/** Whether a built view may be kept for its releases and selections; else the next request builds it again. */
export function keepsView(view: Pick<PagesView, 'dataKnown' | 'dataKeep'>): boolean {
  return view.dataKnown && view.dataKeep;
}

/** The selections a view is kept for, as the snapshots its tables are read from. */
function pinnedOf(selections: Selections) {
  return Object.fromEntries(Object.entries(selections).map(([source, snapshot]) => [source, { snapshot }]));
}

function linkBases(site: CredentialedSite): LinkBases {
  const links = siteLinks(site);
  return { preview: links.preview.base, live: links.live.base };
}

/**
 * The site's pages now. `expectPreview`: the preview release the caller read; refused (PREVIEW_CHANGED)
 * when the preview is another one now. Undefined: whatever the preview is.
 */
export async function readView(
  runtime: CoreRuntime,
  siteId: string,
  expectPreview?: string | null,
): Promise<PagesView> {
  const site = await credentialedSite(runtime, siteId);
  const store = openStore(site.store);
  const refs = await readRefs(store);
  if (expectPreview !== undefined && refs.preview !== expectPreview) {
    throw refusal('PREVIEW_CHANGED', 'conflict', PREVIEW_CHANGED);
  }
  const selections = await readSelections(site);
  const key = JSON.stringify([refs.preview, refs.live, selections, await catalogMark(store)]);
  const view = await keptOr(runtime, siteId, key, () => buildView(site, store, refs, selections));
  // A view whose data marks could not be told, or were told with a collection that failed, is answered, never kept.
  if (!keepsView(view)) forgetKept(runtime, siteId, key);
  return { ...view, links: linkBases(site) };
}
