// The work of `authors.locate` (router.ts checks the grant first): over every site the grant covers, the pages a
// source document feeds (by its native ID in the selected snapshots, the `file-id` identity of Drive sources) or
// the page a preview or live address shows (by host and path in the channel's head). Read-only.
//
// A site whose state or store cannot be read is left out (logged): one broken site does not hide the others.
// A Drive document is also asked of its source now (locate-now.ts), while the heads are read.
import type { Site } from '../../sites/config.js';
import { isWorkingFolder, readManifest, readSelection } from '../../sources/snapshots.js';
import { type Grant, mayAccess, membershipFor, organizationOf } from '../grants.js';
import { roleAllows } from '../permissions.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import type { UpstreamSeams } from '../sources/probe-run.js';
import { credentialedSite } from '../sites/settings.js';
import { type SiteHeads, readHeads } from './heads.js';
import { type FeedingItem, originOf, pageLocation } from './locate-page.js';
import { sourceNow } from './locate-now.js';
import type { LocateInput, PageLocation } from './locate-schema.js';

/** What the grant may do on the site, read now. */
function accessOf(grant: Grant, site: CoreSite): PageLocation['access'] {
  if (grant.installation) return { role: 'admin', preview: true, publish: true };
  const membership = membershipFor(grant, site)!;
  const may = (action: 'preview' | 'publish.live') => roleAllows(membership.role, membership.live, action);
  return { role: membership.role, preview: may('preview'), publish: may('publish.live') };
}

/** Every item of the site's selected snapshots that `matches`, with its source. */
export async function feedingItems(
  settings: Site,
  matches: (item: FeedingItem['item']) => boolean,
): Promise<FeedingItem[]> {
  const found: FeedingItem[] = [];
  for (const source of settings.sources) {
    if (!source.enabled || isWorkingFolder(source)) continue;
    const selection = await readSelection(settings, source.id);
    if (!selection) continue;
    const manifest = await readManifest(settings, source.id, selection.snapshot);
    for (const item of manifest.items)
      if (matches(item)) found.push({ source: { id: source.id, plugin: source.plugin }, item });
  }
  return found;
}

/** The channel an address of the site is on, or null when the host is not one of the site's. */
function channelOfHost(settings: Site, host: string): 'preview' | 'live' | null {
  const hostOf = (address: string | null | undefined) => {
    const origin = originOf(address);
    return origin ? new URL(origin).hostname : null;
  };
  if (host === settings.previewBaseHost || host === hostOf(settings.previewUrl)) return 'preview';
  if (settings.liveHosts.includes(host) || host === hostOf(settings.liveUrl)) return 'live';
  return null;
}

/** The page at `path` of a channel's head (a trailing slash is ignored). */
function pageAtPath(entries: Record<string, { page_id: string }> | undefined, path: string): string | null {
  const plain = path.length > 1 ? path.replace(/\/+$/, '') : path;
  return entries?.[path]?.page_id ?? entries?.[plain]?.page_id ?? null;
}

interface SiteReading {
  settings: Site;
  /** The site's heads, read once on first use. */
  heads: () => Promise<SiteHeads>;
}

type Locator = (site: SiteReading) => Promise<Array<{ pageId: string; feeding: FeedingItem | null }>>;

function byDocument(document: string): Locator {
  return async ({ settings }) =>
    (await feedingItems(settings, (item) => item.native_id === document)).map((feeding) => ({
      pageId: feeding.item.page_id,
      feeding,
    }));
}

function byAddress(host: string, path: string): Locator {
  return async ({ settings, heads }) => {
    const channel = channelOfHost(settings, host);
    if (channel === null) return [];
    const pageId = pageAtPath((await heads())[channel]?.content.entries, path);
    if (pageId === null) return [];
    const [feeding = null] = await feedingItems(settings, (item) => item.page_id === pageId);
    return [{ pageId, feeding }];
  };
}

interface LocateRun {
  runtime: CoreRuntime;
  grant: Grant;
  /** How a source plugin reaches its upstream (tests: a local fake); empty: the public network. */
  upstream: UpstreamSeams;
}

async function locateInSite({ runtime, grant, upstream }: LocateRun, site: CoreSite, locator: Locator) {
  const settings = await runtime.siteSettings(site.id);
  let read: Promise<SiteHeads> | null = null;
  const heads = () => (read ??= credentialedSite(runtime, site.id).then(readHeads));
  const found = await locator({ settings, heads });
  if (found.length === 0) return [];
  const asked = Promise.all(found.map(({ feeding }) => sourceNow(runtime, settings, feeding, upstream)));
  const facts = { settings, org: organizationOf(site), heads: await heads(), access: accessOf(grant, site) };
  const nows = await asked;
  return found.map((one, index) => pageLocation({ ...facts, ...one, now: nows[index] ?? null }));
}

export async function locatePages(
  runtime: CoreRuntime,
  grant: Grant,
  input: LocateInput,
  upstream: UpstreamSeams = {},
): Promise<{ matches: PageLocation[] }> {
  const locator = 'document' in input ? byDocument(input.document) : byAddress(input.host, input.path);
  const matches: PageLocation[] = [];
  for (const site of (await runtime.sites()).filter((one) => mayAccess(grant, one))) {
    try {
      matches.push(...(await locateInSite({ runtime, grant, upstream }, site, locator)));
    } catch (error) {
      runtime.logDetail(
        `authors.locate: site ${site.id} skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { matches };
}
