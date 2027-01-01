// The pages of the preview that show older data than there is now and that «Update preview» would bring up to date: a
// version of a file in Media that was replaced, an alt text, or the data of a collection. The release view names them,
// so that the dashboard offers the update though no source has an edit. Telling them reads a record of each such page,
// so the answer is kept: for the same releases, snapshots and media catalog it costs one read, unless a record or a
// table was missing. The first one stops with the time of the request, and is then said to be unknown.
import { readCatalogWithin } from '../catalog/index.js';
import { siteReading } from '../collections/reading.js';
import { catalogRoot, dataUpdatedPages, mediaUpdates } from '../core/pages/data-updated.js';
import { editedPages, readSelections } from '../core/pages/edited.js';
import { pagesToRefresh } from '../core/pages/pages-to-refresh.js';
import { readSide } from '../core/pages/release-sides.js';
import { forgetKept, keptOr } from '../core/pages/view-cache.js';
import { pinnedOf } from '../core/pages/view.js';
import type { CoreRuntime } from '../core/runtime.js';
import { recordedPreview } from '../operations/recorded-preview.js';
import { type CredentialedSite, type Site, assertCredentials } from '../sites/config.js';
import { DEFAULT_ORG } from '../sites/org.js';
import { isOwnPreview } from '../sites/urls.js';
import { placeFields } from '../store/place-fields.js';
import type { Store } from '../store/types.js';
import { abortableStore } from './checks.js';
import type { Operations } from './operations.js';
import { siteRelease } from './release.js';

type Reads = Pick<Store, 'get' | 'head'>;

/** The time of one request. */
interface Time {
  /** Aborted when it is over. */
  signal: AbortSignal;
  /** When it is over, by `performance.now()`. */
  endsAt: number;
}

/** The releases the view shows. */
interface Releases {
  preview: string;
  live: string | null;
}

/** The reads of `store`, of which none begins once the time is over. The catalog knows its place by them too. */
export function readsWithin(store: Reads, signal: AbortSignal): Reads {
  const { head } = store;
  const get: Reads['get'] = async (key, options) => {
    signal.throwIfAborted();
    return store.get(key, options);
  };
  if (head === undefined) return { ...placeFields(store), get };
  const headWithin: Reads['head'] = async (key) => {
    signal.throwIfAborted();
    return head.call(store, key);
  };
  return { ...placeFields(store), get, head: headWithin };
}

type Selections = Awaited<ReturnType<typeof readSelections>>;

interface Updated {
  pages: string[];
  /** False when a record or a table was missing: the answer changes when it is back, with nothing else changed. */
  keep: boolean;
}

/** Read from the records of the pages. Rejects when it cannot be told. */
async function readUpdated(
  site: CredentialedSite,
  store: Reads,
  { preview, live }: Releases,
  { selections, root, time }: { selections: Selections; root: string | null; time: Time },
): Promise<Updated> {
  const recorded = await recordedPreview(site.dbPath, preview);
  const edited = await editedPages(site, recorded?.inputs ?? null, selections);
  if (recorded === null || selections === null || !edited.known) throw new Error('the preview is not recorded here');
  const [shown, onLive] = await Promise.all([
    readSide(store, 'preview', preview),
    live === null ? null : readSide(store, 'live', live),
  ]);
  const reading = site.collections === true ? siteReading(site) : null;
  const collections = await dataUpdatedPages(reading, store, shown, pinnedOf(selections));
  const scope = { org: site.org ?? DEFAULT_ORG, site: site.id };
  const catalog = { read: () => readCatalogWithin(scope, store, time.endsAt - performance.now()) };
  const media = await mediaUpdates({ catalog, store }, shown, { root, missing: [] });
  time.signal.throwIfAborted(); // a read that was stopped may have been taken for a record that is gone
  if (!collections.known || !media.known) throw new Error('the marks of the pages cannot be told');
  const marked = { collections, media: media.pages };
  const pages = pagesToRefresh({ preview: shown, live: onLive, recorded, edited: edited.pages, ...marked });
  // A page whose uses record is missing is named, but the record can come back.
  const isWhole = collections.unread.size === 0;
  return { pages, keep: isWhole && collections.keep && media.keep };
}

/** The pages an update would refresh, for the time of one request; null: not known. */
export async function updatedPages(
  { runtime, site, store }: { runtime: CoreRuntime; site: CredentialedSite; store: Reads },
  releases: Releases,
  time: Time,
): Promise<string[] | null> {
  const reads = readsWithin(store, time.signal);
  try {
    const [selections, root] = await Promise.all([readSelections(site), catalogRoot(reads)]);
    const key = JSON.stringify(['to refresh', releases, selections, root]);
    const read = () => readUpdated(site, reads, releases, { selections, root, time });
    const { pages, keep } = await keptOr(runtime, site.id, key, read);
    if (!keep) forgetKept(runtime, site.id, key);
    return pages;
  } catch {
    return null;
  }
}

interface Asked {
  runtime: CoreRuntime;
  /** For the whole answer: the reads of the bucket stop at it. */
  timeoutMs: number;
  operations: Pick<Operations, 'list'>;
  /** The previews are behind this server's own sign-in (server-options.ts). */
  previewSignIn: boolean;
}

/** The release view, with what it says of the preview's password where this server lets its own readers in. */
async function signedInRelease(site: Site, previewSignIn: boolean, options: Parameters<typeof siteRelease>[1]) {
  const view = await siteRelease(site, options);
  const isOpen = previewSignIn && isOwnPreview(site, view.links.preview.base);
  return isOpen ? { ...view, links: { ...view.links, mode: 'signed-in' as const } } : view;
}

/** `GET /api/sites/:id/release`: the release view (release.ts) with `dataUpdated`, which never fails it. */
export async function releaseView(site: Site, { runtime, timeoutMs, operations, previewSignIn }: Asked) {
  const time = { signal: AbortSignal.timeout(timeoutMs), endsAt: performance.now() + timeoutMs };
  const options = { signal: time.signal, timeoutMs, jobs: operations.list(site.id) };
  const view = await signedInRelease(site, previewSignIn, options);
  if (!view.available || view.preview === null) return view;
  assertCredentials({ file: '' }, site);
  const store = abortableStore(site.store, time.signal, timeoutMs);
  const releases = { preview: view.preview.release, live: view.live?.release ?? null };
  return { ...view, dataUpdated: await updatedPages({ runtime, site, store }, releases, time) };
}
