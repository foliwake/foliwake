// The live and preview origins of `foliwake server`: request listeners (no sockets of their own) for
// every site of the configuration. In server mode (`siteStore`, sites in the database) they follow
// the store: a site created or changed is served at once, without a restart (src/server/origin-sites.ts).
// Each site gets its own derived preview token when it names one in its namespace (preview-tokens.ts).
import type { IncomingMessage, ServerResponse } from 'node:http';

import { type SitesOrigin, type SliceSize, createSitesOrigin } from '@foliwake/origin/server';

import type { Channel } from '../../publish/records.js';
import { type ProjectConfig, assertCredentials, loadProjectConfig } from '../../sites/config.js';
import { DEFAULT_ORG } from '../../sites/org.js';
import { openStore } from '../../store/index.js';
import {
  type ServedSite,
  type SiteReading,
  followStoredSites,
  forChannel,
  servedSite,
  storeCache,
} from '../origin-sites.js';
import { assertStrongPreviewTokens, supplyPreviewTokens } from './preview-tokens.js';
import { readReaderKeys, warnUnknownSites } from './reader-keys.js';
import { loadReaders } from './readers.js';

/** What the preview gate needs of a site. */
export interface PreviewSite {
  id: string;
  /** The organisation (the default one when the site names none). */
  org: string;
  previewToken: string | null;
  /** The Host is one of the site's branch hosts (branch-selected code runs there), not its plain preview host. */
  branchHost: boolean;
}

type ConfiguredPreviewSite = Omit<PreviewSite, 'branchHost'>;

export interface OriginSet {
  live(req: IncomingMessage, res: ServerResponse): void;
  preview(req: IncomingMessage, res: ServerResponse): void;
  /** The site a preview Host header is routed to, by the preview listener's own rules; null when none. */
  previewSite(hostHeader: string | undefined): PreviewSite | null;
  close(): void;
}

const previewSitesOf = (project: ProjectConfig): Map<string, ConfiguredPreviewSite> =>
  new Map(
    [...project.sites.values()].map((s) => [
      s.id,
      { id: s.id, org: s.org ?? DEFAULT_ORG, previewToken: s.previewToken },
    ]),
  );

/** The site a preview Host header is routed to, by the preview listener's own rules (branch hosts included). */
export function routedPreviewSite(
  preview: Pick<SitesOrigin, 'siteOf' | 'branchHostOf'>,
  sites: ReadonlyMap<string, ConfiguredPreviewSite>,
  hostHeader: string | undefined,
): PreviewSite | null {
  const id = preview.siteOf(hostHeader);
  const site = id === null ? undefined : sites.get(id);
  return site ? { ...site, branchHost: preview.branchHostOf(hostHeader) } : null;
}

/** The configuration with every derived preview token in place (loaded again when one was added), all strong. */
async function withPreviewTokens(project: ProjectConfig): Promise<ProjectConfig> {
  const loaded = supplyPreviewTokens(project) ? await loadProjectConfig({ file: project.file }) : project;
  assertStrongPreviewTokens(loaded);
  return loaded;
}

const openPreviewWarning = (siteId: string): string =>
  `Sites: the preview of ${siteId} needs no credential (it names no preview token); ` +
  'anyone who can reach it can read it.';

/** The origins for the configuration file; in server mode they follow its site store. */
export async function startOriginSet({
  configFile,
  log,
  onProject = () => {},
  slices = null,
  readersFile = null,
  readerKeys = null,
}: {
  configFile: string;
  log: (line: string) => void;
  /** The configuration served, at start and after every change of the sites (./varnish-vcl.ts). */
  onProject?: (project: ProjectConfig) => void;
  /** The server's FOLIWAKE_SLICES (./settings.ts). */
  slices?: SliceSize | null;
  /** The server's FOLIWAKE_READERS (./readers.ts). */
  readersFile?: string | null;
  /** The server's FOLIWAKE_READER_KEYS (./reader-keys.ts). */
  readerKeys?: string | null;
}): Promise<OriginSet> {
  const keys = readReaderKeys(readerKeys);
  const readersOf = await loadReaders(readersFile);
  const readingOf = (id: string): SiteReading => ({ readers: readersOf(id), readerGrants: keys.grantsOf(id) });
  const project = await withPreviewTokens(await loadProjectConfig({ file: configFile }));
  warnUnknownSites(keys, project.sites, log);
  const storeOf = storeCache(openStore);
  const served: ServedSite[] = [];
  for (const site of project.sites.values()) {
    assertCredentials(project, site);
    served.push(servedSite(site, storeOf(site), slices, readingOf(site.id)));
  }
  const allowNoSites = project.siteStore !== null;
  const quiet = (line: string) => log(line.trimEnd());
  const servers: Array<{ channel: Channel; server: SitesOrigin }> = (['live', 'preview'] as const).map((channel) => ({
    channel,
    server: createSitesOrigin({ channel, sites: forChannel(served, channel), allowNoSites, log: quiet }),
  }));
  for (const { server } of servers) await server.verifyBindings();
  const warnOpen = (next: ProjectConfig) => {
    for (const site of next.sites.values()) if (!site.previewToken) log(openPreviewWarning(site.id));
    return previewSitesOf(next);
  };
  let sites = warnOpen(project);
  onProject(project);
  const onServed = (next: ProjectConfig) => {
    sites = warnOpen(next);
    onProject(next);
  };
  const logs = { info: log, error: log };
  const follow = { project, servers, storeOf, log: logs, slices, readingOf, prepare: withPreviewTokens, onServed };
  const stop = project.siteStore ? await followStoredSites(follow) : () => {};
  const [live, preview] = servers.map(({ server }) => server);
  return {
    live: (req, res) => void live.emit('request', req, res),
    preview: (req, res) => void preview.emit('request', req, res),
    previewSite: (hostHeader) => routedPreviewSite(preview, sites, hostHeader),
    close: stop,
  };
}
