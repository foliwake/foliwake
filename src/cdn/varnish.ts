// Local Varnish cache in front of the live origin: VCL
// rendering and a purger implementing the publisher's purger interface
// ({ purge({ site, urls, allHtml, phase }) }). Purges are BAN requests with a
// shared token; any non-200 answer throws so the publisher retries durably.
//
// Multi-site: renderSitesVcl() renders
// config/varnish/sites.vcl.template. Each site has its own purge token; the
// token alone selects the site whose objects a BAN may evict, so
// createVarnishPurger({ endpoint, token: <site token> }) is that site's purger.
import { CACHE_PROBE_PATH } from '@foliwake/release-formats/delivery-paths';

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PurgeRequest, Purger } from '../publish/index.js';
import { ASSET_ADDRESS_VCL } from './varnish-assets.js';
import { SITEMAP_PASS_VCL } from './varnish-sitemaps.js';
import { withSliceRules } from './varnish-slices.js';

const CONFIG_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../config/varnish');
const TEMPLATE = path.join(CONFIG_DIR, 'default.vcl.template');
const SITES_TEMPLATE = path.join(CONFIG_DIR, 'sites.vcl.template');
const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{16,}$/;
const SITE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const HOST_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
// Reserved origin route answered by every site handler (src/origin/server.js).
export { CACHE_PROBE_PATH };

/** renderVcl() input (single site); every value is checked at run time. */
export interface VclOptions {
  backendHost?: string;
  backendPort: number;
  purgeToken: string;
  /** The name of a storage of Varnish for slices alone (varnish-slices.ts); absent: no rules for slices. */
  sliceStorage?: string | null;
}

/** One site of the multi-site VCL: its live host names and its own purge token. */
export interface VclSite {
  id: string;
  hosts: string[];
  purgeToken: string;
}

/** renderSitesVcl() input. */
export interface SitesVclOptions {
  backendHost?: string;
  backendPort: number;
  sites: VclSite[];
  /** A server with no site yet (`foliwake server`): every host is passed until one is created. */
  allowNoSites?: boolean;
  /** The name of a storage of Varnish for slices alone (varnish-slices.ts); absent: no rules for slices. */
  sliceStorage?: string | null;
}

export async function renderVcl({
  backendHost = 'host.docker.internal',
  backendPort,
  purgeToken,
  sliceStorage = null,
}: VclOptions): Promise<string> {
  if (!Number.isInteger(backendPort)) throw new TypeError('backendPort must be an integer');
  if (!TOKEN_PATTERN.test(purgeToken ?? '')) {
    throw new TypeError('purgeToken must be at least 16 URL-safe characters');
  }
  if (!/^[A-Za-z0-9.-]+$/.test(backendHost)) throw new TypeError('invalid backendHost');
  const template = await readFile(TEMPLATE, 'utf8');
  return withSliceRules(template, sliceStorage)
    .replaceAll('@BACKEND_HOST@', backendHost)
    .replaceAll('@BACKEND_PORT@', String(backendPort))
    .replaceAll('@PURGE_TOKEN@', purgeToken)
    .replace('@ASSET_ADDRESS@', () => ASSET_ADDRESS_VCL)
    .replace('@SITEMAP_PASS@', () => SITEMAP_PASS_VCL);
}

/**
 * Multi-site VCL. `sites`: [{ id, hosts: [live host names], purgeToken }].
 * Hosts are matched lowercased with the port and one trailing dot removed.
 * Each site's backend probe requests CACHE_PROBE_PATH with Host = its first host.
 */
export async function renderSitesVcl(options: SitesVclOptions): Promise<string> {
  const {
    backendHost = 'host.docker.internal',
    backendPort,
    sites,
    allowNoSites = false,
    sliceStorage = null,
  } = options;
  if (!Number.isInteger(backendPort)) throw new TypeError('backendPort must be an integer');
  if (!/^[A-Za-z0-9.-]+$/.test(backendHost)) throw new TypeError('invalid backendHost');
  const empty = !Array.isArray(sites) || (sites.length === 0 && !allowNoSites);
  if (empty) throw new TypeError('sites must be a non-empty list');
  const ids = new Set<string>();
  const hosts = new Map<string, string>();
  const tokens = new Map<string, string>();
  for (const site of sites) {
    if (!SITE_ID_PATTERN.test(site?.id ?? '')) throw new TypeError(`invalid site id ${JSON.stringify(site?.id)}`);
    if (ids.has(site.id)) throw new TypeError(`duplicate site id ${site.id}`);
    ids.add(site.id);
    if (!Array.isArray(site.hosts) || site.hosts.length === 0)
      throw new TypeError(`site ${site.id} needs at least one host`);
    for (const host of site.hosts) {
      if (typeof host !== 'string' || !HOST_PATTERN.test(host))
        throw new TypeError(`site ${site.id}: invalid host ${JSON.stringify(host)} (lowercase, no port)`);
      if (hosts.has(host)) throw new TypeError(`host ${host} is assigned to both ${hosts.get(host)} and ${site.id}`);
      hosts.set(host, site.id);
    }
    if (!TOKEN_PATTERN.test(site.purgeToken ?? ''))
      throw new TypeError(`site ${site.id}: purgeToken must be at least 16 URL-safe characters`);
    if (tokens.has(site.purgeToken))
      throw new TypeError(`sites ${tokens.get(site.purgeToken)} and ${site.id} share a purge token`);
    tokens.set(site.purgeToken, site.id);
  }
  const backends = sites
    .map(
      (site, index) => `probe site_${index}_probe {
  # Site "${site.id}": the reserved probe route on its first live host.
  .request = "GET ${CACHE_PROBE_PATH} HTTP/1.1" "Host: ${site.hosts[0]}" "Connection: close";
  .expected_response = 404;
  .interval = 1s;
  .timeout = 2s;
  .window = 3;
  .threshold = 2;
}

backend site_${index} {
  .host = "${backendHost}";
  .port = "${backendPort}";
  .probe = site_${index}_probe;
  .connect_timeout = 2s;
  .first_byte_timeout = 10s;
}`,
    )
    .join('\n\n');
  const banTokens = sites
    .map((site, index) => {
      const test = `${index === 0 ? 'if' : 'elsif'} (req.http.X-Purge-Token == "${site.purgeToken}")`;
      return `    ${test} {\n      set req.http.X-Ban-Site = "${site.id}";\n    }`;
    })
    .join('\n');
  const hostMap = sites
    .map((site, index) => {
      const condition = site.hosts.map((host) => `req.http.X-Site-Host == "${host}"`).join(' || ');
      return `  ${index === 0 ? 'if' : 'elsif'} (${condition}) {\n    set req.http.X-Site = "${site.id}";\n    set req.backend_hint = site_${index};\n  }`;
    })
    .join('\n');
  const template = await readFile(SITES_TEMPLATE, 'utf8');
  const ofSite = 'obj.http.X-Cache-Site == " + req.http.X-Ban-Site + " && ';
  return withSliceRules(template, sliceStorage, ofSite)
    .replace('@SITE_BACKENDS@', backends)
    .replace('@BAN_TOKENS@', banTokens)
    .replace('@HOST_MAP@', hostMap)
    .replace('@ASSET_ADDRESS@', () => ASSET_ADDRESS_VCL)
    .replace('@SITEMAP_PASS@', () => SITEMAP_PASS_VCL)
    .replaceAll('@BACKEND_HOST@', backendHost)
    .replaceAll('@BACKEND_PORT@', String(backendPort));
}

/** createVarnishPurger() input: one site's purge token and the cache's URL. */
export interface VarnishPurgerOptions {
  endpoint: string;
  token: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

/** The publisher's Purger, sending BAN requests to the local Varnish. */
export interface VarnishPurger extends Purger {
  readonly kind: 'varnish';
  /** `varnish <endpoint>` (never the token): recorded with each refresh row and purge audit entry. */
  readonly target: string;
  purge(request: Partial<Pick<PurgeRequest, 'urls' | 'allHtml' | 'allMutable'>>): Promise<void>;
}

export function createVarnishPurger({
  endpoint,
  token,
  fetch: fetchImpl = fetch,
  timeoutMs = 5000,
}: VarnishPurgerOptions): VarnishPurger {
  const base = endpoint.replace(/\/+$/, '');

  async function ban(headers: Record<string, string>): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}/`, {
        method: 'BAN',
        headers: { 'X-Purge-Token': token, ...headers },
        signal: controller.signal,
      });
      await res.arrayBuffer();
      if (res.status !== 200) throw new Error(`cache BAN answered ${res.status}`);
    } finally {
      clearTimeout(timer);
    }
  }

  const scoped: VarnishPurger = {
    kind: 'varnish',
    target: `varnish ${base}`,
    // Both scopes of a request are purged: the all-HTML ban covers only HTML
    // objects, so a request with allHtml and urls also bans each path (any
    // non-HTML response cached there). Paths are validated before any BAN is
    // sent; bans run in order (all HTML first, then each path) and the first
    // failure throws, so the refresh row stays pending and the whole request
    // is retried (bans are idempotent).
    async purge({ urls = [], allHtml = false }) {
      for (const url of urls) {
        if (!url.startsWith('/') || /[\r\n]/.test(url)) throw new Error(`invalid purge path ${JSON.stringify(url)}`);
      }
      if (allHtml) await ban({ 'X-Ban-All-Html': '1' });
      for (const url of urls) await ban({ 'X-Ban-Path': url });
    },
  };

  // ---- query index all-mutable scope ----
  // Every non-immutable response of the site (X-Cache-Mutable, both VCL
  // templates): HTML, index JSON, sitemaps and cached 404s, also of targets
  // that no longer exist. Sent first; the request's other scopes follow.
  return {
    ...scoped,
    async purge(request) {
      if (request.allMutable) await ban({ 'X-Ban-All-Mutable': '1' });
      return scoped.purge(request);
    },
  };
}
