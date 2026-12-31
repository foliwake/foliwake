// A site's pages as the Pages answers read them: every page with its status, the folders with their
// counts, and the releases they come from. Each request reads the two refs and the selection files;
// the rest is built once per preview, live and selected snapshots (view-cache.ts), so a request on a
// site of thousands of pages costs two store reads and work on the kept view. A preview that shows
// pictures of the media catalog costs more: the catalog's root, and for each page with such a picture
// the question whether its uses record is there. Its marks are told again when one of these changed.
import { siteAssets } from '../../catalog/index.js';
import { siteReading } from '../../collections/reading.js';
import { recordedPreview } from '../../operations/recorded-preview.js';
import type { SourceInputs } from '../../operations/source-inputs.js';
import type { CredentialedSite } from '../../sites/config.js';
import { siteLinks } from '../../sites/urls.js';
import { readIdentityFile } from '../../sources/identity.js';
import { openStore } from '../../store/index.js';
import type { Store } from '../../store/types.js';
import { refusal } from '../errors.js';
import type { CoreRuntime } from '../runtime.js';
import { credentialedSite } from '../sites/settings.js';
import { type DataUpdates, UNTOLD, bothUpdates, dataUpdatedPages, mediaUpdates, seeMedia } from './data-updated.js';
import { type ChannelSides, type Chrome, chromeOf, sidesOf } from './channel-sides.js';
import { type Selections, editedPages, readSelections } from './edited.js';
import { type FolderIndex, buildFolders } from './folders.js';
import { type PageRow, pageRows } from './page-rows.js';
import { type Refs, readRefs } from './release-sides.js';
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

/** Which source each page is from. Data, not a function: what is kept must show what it holds. */
interface PageSources {
  byPage: ReadonlyMap<string, string>;
  /** The source of every other page, on a site with one source. */
  single: string | null;
}

async function sourcesOf(site: CredentialedSite): Promise<PageSources> {
  const identity = await readIdentityFile(site.dbPath, site.id).catch(() => null);
  const byPage = new Map((identity?.bindings ?? []).map((binding) => [binding.page_id, binding.source]));
  const single = site.sources.length === 1 ? site.sources[0].id : null;
  return { byPage, single };
}

/** What a view is made of, except what the media catalog says now. */
interface ViewFacts extends ChannelSides {
  refs: Refs;
  /** The header and footer of the preview's code; undefined when they could not be read. */
  chrome: Chrome | undefined;
  edited: Awaited<ReturnType<typeof editedPages>>;
  collections: DataUpdates;
  sources: PageSources;
}

async function readFacts(
  runtime: CoreRuntime,
  site: CredentialedSite,
  store: Store,
  refs: Refs,
  selections: Selections | null,
): Promise<ViewFacts> {
  const reads = { runtime, site: site.id, store };
  const { preview, live } = await sidesOf(reads, refs);
  const chrome = await chromeOf(reads, preview).catch(() => undefined);
  const recorded = preview ? await recordedPreview(site.dbPath, preview.release).catch(() => null) : null;
  const edited = await editedPages(site, recorded?.inputs ?? null, selections);
  const pinned = selections === null ? null : pinnedOf(selections);
  const reading = site.collections === true ? siteReading(site) : null;
  const collections = await dataUpdatedPages(reading, store, preview, pinned);
  return { refs, preview, live, chrome, edited, collections, sources: await sourcesOf(site) };
}

function viewOf(facts: ViewFacts, media: DataUpdates): Omit<PagesView, 'links'> {
  const { refs, preview, live, chrome, edited, collections, sources } = facts;
  const data = bothUpdates(collections, media);
  const rows = pageRows({
    preview,
    live,
    chrome: chrome ?? null,
    sourceOf: (pageId) => sources.byPage.get(pageId) ?? sources.single,
    edited: edited.pages,
    dataUpdated: data.pages,
  });
  const previewPages = new Map(rows.filter((row) => row.status !== 'live-only').map((row) => [row.id, row]));
  const folders = buildFolders(rows);
  const known = { editsKnown: edited.known, dataKnown: data.known, dataKeep: data.keep };
  return { preview: refs.preview, live: refs.live, ...known, rows, previewPages, folders };
}

/** What a caller that has read the two releases brings for a view of its own. */
export interface ReleasesRead extends ChannelSides {
  chrome: Chrome | undefined;
  selections: Selections | null;
  /** The snapshots the preview was built from; null: not recorded. */
  inputs: SourceInputs | null;
}

/**
 * A view of releases that were read already: the store is not asked. So its data marks are untold (`dataKnown` false):
 * telling them costs a read for every page with a binding, and may store an index.
 */
export async function viewOfReleases(site: CredentialedSite, read: ReleasesRead): Promise<PagesView> {
  const { preview, live, chrome, selections, inputs } = read;
  const refs = { preview: preview?.release ?? null, live: live?.release ?? null };
  const edited = await editedPages(site, inputs, selections);
  const facts = { refs, preview, live, chrome, edited, collections: UNTOLD, sources: await sourcesOf(site) };
  return { ...viewOf(facts, UNTOLD), links: linkBases(site) };
}

/** Whether a built view may be kept for its releases and selections; else the next request builds it again. */
export function keepsView(view: Pick<PagesView, 'dataKnown' | 'dataKeep'>): boolean {
  return view.dataKnown && view.dataKeep;
}

/** The selections a view is kept for, as the snapshots its tables are read from. */
export function pinnedOf(selections: Selections) {
  return Object.fromEntries(Object.entries(selections).map(([source, snapshot]) => [source, { snapshot }]));
}

export function linkBases(site: CredentialedSite): LinkBases {
  const links = siteLinks(site);
  return { preview: links.preview.base, live: links.live.base };
}

interface FactsNow {
  site: CredentialedSite;
  store: Store;
  /** What `facts` are kept for. */
  key: string;
  facts: ViewFacts;
}

/** The view with what the media catalog says now; kept while what that was told from is the same. */
async function markedView(runtime: CoreRuntime, { site, store, key, facts }: FactsNow) {
  const seen = await seeMedia(store, facts.preview).catch(() => undefined);
  if (seen === undefined) return viewOf(facts, UNTOLD);
  const viewKey = JSON.stringify([key, seen]);
  const { catalog } = siteAssets(site, store);
  const build = async () => viewOf(facts, await mediaUpdates({ catalog, store }, facts.preview, seen));
  const view = await keptOr(runtime, site.id, viewKey, build);
  // A view whose data marks could not be told, or were told with a collection that failed, is answered, never kept;
  // nor is one whose header and footer could not be read.
  if (!keepsView(view) || facts.chrome === undefined) forgetKept(runtime, site.id, viewKey);
  return view;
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
  const key = JSON.stringify([refs.preview, refs.live, selections]);
  const facts = await keptOr(runtime, siteId, key, () => readFacts(runtime, site, store, refs, selections));
  const view = await markedView(runtime, { site, store, key, facts });
  const { known, keep } = facts.collections;
  if (!known || !keep || facts.chrome === undefined) forgetKept(runtime, siteId, key);
  return { ...view, links: linkBases(site) };
}
