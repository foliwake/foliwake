// `foliwake serve live|preview|all`: the live and preview listeners of every configured site.
// A server process; it reads the stores and changes nothing. On a server that keeps its sites in a
// database the listeners follow the store: a new or changed site is served without a restart, an unchanged one keeps its handler and caches.
import { readFile } from 'node:fs/promises';

import type { SitesOrigin } from '@foliwake/origin/server';
import { BRAND } from '@foliwake/release-formats/brand';
import { type Channel, propertyOf } from '../../publish/records.js';
import type { StoreBindingRecord } from '../../sites/binding.js';
import { type ServedSite, followStoredSites, forChannel, servedSite, storeCache } from '../../server/origin-sites.js';
import { loadProject } from '../config-file.js';
import { UsageError } from '../describe-error.js';
import { type OnStop, closed } from '../signal-stop.js';

const C = BRAND.command;
const LOOPBACK = '127.0.0.1';

export interface ServeOptions {
  target: 'live' | 'preview' | 'all';
  config?: string | undefined;
  port?: number | undefined;
  livePort?: number | undefined;
  previewPort?: number | undefined;
  previewHost?: string | undefined;
  tlsCert?: string | undefined;
  tlsKey?: string | undefined;
}

interface Output {
  log(line: string): void;
  warn(line: string): void;
  onStop: OnStop;
}

/** What the command line may not combine; the message, or null. */
export function serveProblem({ target, port, livePort, previewPort, previewHost, tlsCert, tlsKey }: ServeOptions): string | null {
  const previewOnly = [previewHost && '--preview-host', tlsCert && '--tls-cert', tlsKey && '--tls-key'].filter(Boolean);
  if (target === 'live' && previewOnly.length) return `${previewOnly[0]} applies to preview; use \`${C} serve preview\` or \`${C} serve all\`.`;
  if (target === 'all' && port !== undefined) return 'With `serve all`, use --live-port and --preview-port instead of --port.';
  if (target !== 'all' && (livePort !== undefined || previewPort !== undefined)) return `--live-port and --preview-port apply to \`serve all\`; use --port with \`serve ${target}\`.`;
  if ((tlsCert === undefined) !== (tlsKey === undefined)) return '--tls-cert and --tls-key must be given together.';
  return null;
}

async function readTlsFile(file: string, label: string): Promise<Buffer> {
  try {
    return await readFile(file);
  } catch (error) {
    throw new UsageError(`Cannot read the TLS ${label} ${file} (${propertyOf(error, 'code') ?? propertyOf(error, 'message')}).`);
  }
}

export { replaceOnEveryListener } from '../../server/origin-sites.js';

export async function startServe(options: ServeOptions, out: Output): Promise<void> {
  const problem = serveProblem(options);
  if (problem) throw new UsageError(problem);
  const project = await loadProject(options.config);
  const { openStore } = await import('../../store/index.js');
  const { readSiteBinding } = await import('../../sites/binding.js');
  const { startSitesOrigin } = await import('@foliwake/origin/server');
  const { target } = options;
  // Read before connecting or listening, so a bad path cannot leave a half-started set of listeners behind.
  const tls = options.tlsCert && options.tlsKey ? { cert: await readTlsFile(options.tlsCert, 'certificate'), key: await readTlsFile(options.tlsKey, 'key') } : null;
  // Bindings are verified by the origin: a mismatch refuses the start; a store that cannot be read
  // only keeps that site gated until it can be verified.
  // Annotated: an assertion function must be called through declared names.
  const siteConfig: typeof import('../../sites/config.js') = await import('../../sites/config.js');
  const storeOf = storeCache(openStore);
  const sites: Array<ServedSite & { binding: StoreBindingRecord | null | undefined }> = [];
  for (const site of project.sites.values()) {
    siteConfig.assertCredentials(project, site);
    const store = storeOf(site);
    sites.push({ ...servedSite(site, store), binding: await readSiteBinding(store).catch(() => undefined) });
  }
  const allowNoSites = project.siteStore !== null;
  const servers: Array<{ channel: Channel; server: SitesOrigin }> = [];
  const start = async (label: string, channel: Channel, port: number, host: string): Promise<unknown> => {
    try {
      const server = await startSitesOrigin({ channel, port, host, tls: channel === 'preview' ? tls : null, sites: forChannel(sites, channel), allowNoSites });
      servers.push({ channel, server });
      return propertyOf(server.address(), 'port');
    } catch (error) {
      for (const { server } of servers) server.close();
      if (propertyOf(error, 'code') === 'EADDRINUSE') throw new UsageError(`Port ${port} (${label.toLowerCase()}) is already in use.`);
      throw new UsageError(String(propertyOf(error, 'message') ?? error));
    }
  };
  if (target === 'live' || target === 'all') {
    const port = await start('Live', 'live', target === 'all' ? (options.livePort ?? project.livePort) : (options.port ?? project.livePort), LOOPBACK);
    for (const site of project.sites.values()) out.log(`Live     ${site.id.padEnd(12)}${site.liveHosts.map((h) => `http://${h}:${port}/`).join('  ')}`);
  }
  if (target === 'preview' || target === 'all') {
    const port = await start('Preview', 'preview', target === 'all' ? (options.previewPort ?? project.previewPort) : (options.port ?? project.previewPort), options.previewHost ?? LOOPBACK);
    for (const site of project.sites.values()) {
      const siteBranches = site.branchHostDomain ? `http://<branch>--${site.id}.${site.branchHostDomain}:${port}/ or ` : '';
      out.log(`Preview  ${site.id.padEnd(12)}http://${site.previewBaseHost}:${port}/  (author view: preview content + its pinned code; branch code: ${siteBranches}http://<branch-label>.${site.previewBaseHost}:${port}/)`);
    }
  }
  for (const { id, binding } of sites) {
    if (binding === undefined) out.log(`Note: ${id}: its store cannot be read right now; it answers 503 until its binding can be verified.`);
    else if (!binding) out.log(`Note: ${id} has no site binding yet (\`${C} code prepare --site ${id}\` makes release 1; \`${C} site adopt --site ${id}\` binds an existing bucket).`);
  }
  const stopWatching = project.siteStore ? await followStoredSites({ project, servers, storeOf, log: { info: (line) => out.log(line), error: (line) => out.warn(line) } }) : () => {};
  // After the registration: a change from now on reaches this process right away.
  if (project.siteStore) out.log(`Sites: from the database (revision ${project.sitesRevision}); changes are served without a restart.`);
  out.log('Press Ctrl+C to stop.');
  out.onStop(async () => {
    stopWatching();
    await Promise.all(servers.map(({ server }) => closed(server)));
  });
}
