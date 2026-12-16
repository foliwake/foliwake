// `foliwake server` with a Varnish of its own (`foliwake docker install --cache varnish`): the server
// writes the multi-site VCL (config/varnish/sites.vcl.template) where the cache reads it, at start and
// whenever its sites change, with a purge token per site in that site's state (the purger reads it from
// there). The Varnish container reloads the file when it changes (config/docker/compose.varnish.yaml of
// @foliwake/cli). A new site is passed uncached until then, never cached for another site.
//
// FOLIWAKE_CACHE_VCL_OUTPUT names the file (unset: no Varnish, nothing written); FOLIWAKE_CACHE_BACKEND
// is how the cache reaches this server (default 127.0.0.1:<FOLIWAKE_PORT>). FOLIWAKE_CACHE_URL tells the
// engine where to send its BANs. FOLIWAKE_CACHE_SLICE_STORAGE names a storage that Varnish was started with for the
// slices of large indexed files; without it the configuration says nothing about slices.
import { setting, type Env } from '@foliwake/release-formats/brand';

import { type VclSite, renderSitesVcl } from '../../cdn/varnish.js';
import { checkedSliceStorage } from '../../cdn/varnish-slices.js';
import { purgeToken, writeVcl } from '../../cdn/vcl-files.js';
import type { ProjectConfig } from '../../sites/config.js';

export interface VclTarget {
  output: string;
  backendHost: string;
  backendPort: number;
  /** The storage of the cache that is for slices alone; absent: the configuration has no rules for slices. */
  sliceStorage?: string;
}

/** Where the VCL goes and how Varnish reaches this server; null without FOLIWAKE_CACHE_VCL_OUTPUT. */
export function vclTargetOf(env: Env, serverPort: number): VclTarget | null {
  const output = setting('CACHE_VCL_OUTPUT', env);
  if (!output) return null;
  const backend = setting('CACHE_BACKEND', env) ?? `127.0.0.1:${serverPort}`;
  const match = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(backend);
  if (!match) throw new TypeError(`FOLIWAKE_CACHE_BACKEND must be host:port; got ${JSON.stringify(backend)}.`);
  const target = { output, backendHost: match[1], backendPort: Number(match[2]) };
  const sliceStorage = setting('CACHE_SLICE_STORAGE', env);
  return sliceStorage ? { ...target, sliceStorage: checkedSliceStorage(sliceStorage) } : target;
}

async function vclSitesOf(project: ProjectConfig): Promise<VclSite[]> {
  const sites: VclSite[] = [];
  for (const site of project.sites.values()) {
    sites.push({ id: site.id, hosts: site.liveHosts, purgeToken: await purgeToken(site.cache) });
  }
  return sites;
}

/** Renders and writes the VCL of these sites (replaced whole; Varnish reloads it). */
export async function writeServerVcl(project: ProjectConfig, target: VclTarget): Promise<void> {
  const sites = await vclSitesOf(project);
  const { backendHost, backendPort, sliceStorage } = target;
  const vcl = await renderSitesVcl({ backendHost, backendPort, sites, allowNoSites: true, sliceStorage });
  await writeVcl(target.output, vcl, { protectDir: true });
}
