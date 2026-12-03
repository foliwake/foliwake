// Multi-site routing. One listener per channel
// routes among configured sites by the Host authority only: the port selects
// the channel, the host the site, a preview label the branch within that site.
// X-Forwarded-Host and client site headers are never consulted. Unknown hosts
// get 404 no-store and malformed hosts 400 no-store, without any site fallback.
import { isIP } from 'node:net';

import type { Channel } from '@foliwake/versioned-repository/foliwake-records';
import { siteBranchHostSiteProblem } from '@foliwake/release-formats/branches';
import { NO_BRANCH_HOST } from './branch-hosts.js';
import type { SiteHandler } from './handler.js';
import { type BranchHost, classifyBranchDomainHost, classifyPreviewHost } from './hosts.js';
import type { OriginSite } from './options.js';
import { CHANNELS } from './release-reads.js';

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SITE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

// A validated route target: one site with its normalized hosts.
export interface RouteDraft {
  site: OriginSite;
  liveHosts: string[];
  previewBaseHost: string | null;
  branchHostDomain?: string | null;
}

// Binding gate state of one site (see verifyBinding in site-bindings.ts).
export interface BindingGate {
  state: 'pending' | 'verified' | 'refused';
  checking: Promise<boolean> | null;
}

// A route target with its handler and binding gate.
export interface RouteEntry extends RouteDraft {
  handler: SiteHandler;
  binding: BindingGate;
}

export interface RouteTable {
  /** Host -> site entry. */
  liveHosts: Map<string, RouteDraft>;
  /** [base host, site entry]. */
  previewBases: Array<[string, RouteDraft]>;
}

function parseBracketedAuthority(authority: string): { hostname: string; port?: string } | null {
  const match = /^\[([0-9a-f:.]+)\](?::(\d*))?$/.exec(authority);
  if (!match || isIP(match[1]) !== 6) return null;
  return { hostname: `[${match[1]}]`, port: match[2] };
}

function parseNamedAuthority(authority: string): { hostname: string; port?: string } | null {
  const match = /^([^:]*)(?::(\d*))?$/.exec(authority);
  if (!match) return null;
  const hostname = match[1].endsWith('.') ? match[1].slice(0, -1) : match[1];
  if (hostname.length === 0 || hostname.length > 253) return null;
  if (!hostname.split('.').every((label) => DNS_LABEL.test(label))) return null;
  return { hostname, port: match[2] };
}

/**
 * Host header → normalized host name (lowercase, port and one trailing dot
 * removed), or null when the authority is malformed. A bracketed IPv6 literal
 * is returned with its brackets (it can never match a configured host).
 */
export function normalizeHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const authority = value.toLowerCase();
  const isBracketed = authority.startsWith('[');
  const parsed = isBracketed ? parseBracketedAuthority(authority) : parseNamedAuthority(authority);
  if (!parsed) return null;
  const { hostname, port } = parsed;
  if (port !== undefined && port.length > 5) return null;
  if (port && Number(port) > 65535) return null;
  return hostname;
}

function normalizeConfiguredHost(value: unknown, what: string): string {
  const host = typeof value === 'string' && !value.includes(':') ? normalizeHost(value) : null;
  if (!host || host !== value) {
    throw new TypeError(`${what}: invalid host ${JSON.stringify(value)} (lowercase host name without port)`);
  }
  return host;
}

function hostIsUnder(host: string, base: string): boolean {
  return host === base || host.endsWith(`.${base}`);
}

function assertValidSite(site: OriginSite, seenIds: Set<string>): void {
  if (!SITE_ID_PATTERN.test(site?.id ?? '')) {
    throw new TypeError(`Invalid site id ${JSON.stringify(site?.id)}`);
  }
  if (seenIds.has(site.id)) throw new TypeError(`Duplicate site id ${site.id}`);
  seenIds.add(site.id);
  if (!site.store) throw new TypeError(`Site ${site.id}: \`store\` is required`);
}

function addSiteRoutes(table: RouteTable, site: OriginSite, channel: Channel): void {
  const entry: RouteDraft = { site, liveHosts: [], previewBaseHost: null };
  for (const host of site.liveHosts ?? []) {
    const normalized = normalizeConfiguredHost(host, `site ${site.id} live host`);
    const taken = table.liveHosts.get(normalized);
    if (taken) {
      throw new TypeError(`Live host ${normalized} is assigned to both ${taken.site.id} and ${site.id}`);
    }
    table.liveHosts.set(normalized, entry);
    entry.liveHosts.push(normalized);
  }
  if (site.previewBaseHost != null) {
    const base = normalizeConfiguredHost(site.previewBaseHost, `site ${site.id} preview base host`);
    entry.previewBaseHost = base;
    table.previewBases.push([base, entry]);
  }
  if (channel === 'live' && entry.liveHosts.length === 0) {
    throw new TypeError(`Site ${site.id} has no live hosts`);
  }
  if (channel === 'preview' && !entry.previewBaseHost) {
    throw new TypeError(`Site ${site.id} has no preview base host`);
  }
}

function assertPreviewHostsDoNotOverlap({ liveHosts, previewBases }: RouteTable): void {
  for (const [base, entry] of previewBases) {
    for (const [other, otherEntry] of previewBases) {
      if (entry !== otherEntry && hostIsUnder(base, other)) {
        throw new TypeError(`Preview host ${base} (${entry.site.id}) overlaps ${other} (${otherEntry.site.id})`);
      }
    }
    for (const [host, hostEntry] of liveHosts) {
      if (hostIsUnder(host, base)) {
        throw new TypeError(`Live host ${host} (${hostEntry.site.id}) falls under preview host ${base} (${entry.site.id})`);
      }
    }
  }
}

// Branch host domains (`<name>--<site>.<domain>`): the site must be able to use the form.
function applyBranchHostDomains({ previewBases }: RouteTable): void {
  for (const [, entry] of previewBases) {
    const raw = entry.site.branchHostDomain;
    if (raw == null) continue;
    const domain = normalizeConfiguredHost(raw, `site ${entry.site.id} branch host domain`);
    const problem = siteBranchHostSiteProblem(entry.site.id);
    if (problem) throw new TypeError(`Site ${entry.site.id}: ${problem}`);
    for (const [base, other] of previewBases) {
      if (base === domain || hostIsUnder(domain, base)) {
        throw new TypeError(`Branch host domain ${domain} (${entry.site.id}) falls under preview host ${base} (${other.site.id})`);
      }
    }
    entry.branchHostDomain = domain;
  }
}

// No explicit host may look like one of the branch hosts.
function assertNoHostLooksLikeBranchHost({ liveHosts, previewBases }: RouteTable): void {
  const configured = previewBases
    .map(([, entry]) => entry.branchHostDomain)
    .filter((domain): domain is string => typeof domain === 'string');
  const domains = [...new Set(configured)];
  for (const host of [...liveHosts.keys(), ...previewBases.map(([base]) => base)]) {
    const routed = classifyBranchDomainHost(host, domains);
    if (routed) {
      throw new TypeError(`Host ${host} has the form of a branch host <branch>--<site>.${routed.domain}; choose another host name`);
    }
  }
}

// Resolve the route table and fail before listening on any ambiguity.
export function buildRoutes(channel: Channel, sites: readonly OriginSite[]): RouteTable {
  if (!CHANNELS[channel]) throw new TypeError(`Unknown channel ${channel}`);
  if (!Array.isArray(sites) || sites.length === 0) {
    throw new TypeError('startSitesOrigin: `sites` must be a non-empty list');
  }
  const table: RouteTable = { liveHosts: new Map(), previewBases: [] };
  const seenIds = new Set<string>();
  for (const site of sites) {
    assertValidSite(site, seenIds);
    addSiteRoutes(table, site, channel);
  }
  assertPreviewHostsDoNotOverlap(table);
  applyBranchHostDomains(table);
  assertNoHostLooksLikeBranchHost(table);
  return table;
}

export type PreviewRouter = (host: string) => { entry: RouteEntry; branchHost: BranchHost } | null;

// Preview: `<base>` → default branch; `<label>.<base>` → that branch (one
// DNS label; invalid labels are the site's protected unknown-branch 404).
// The rule is classifyPreviewHost (src/origin/hosts.ts), shared with the
// validation of configured author preview addresses.
// `<name>--<site>.<domain>`: an explicit mapping (domain, site id) → the
// site; the name is resolved by that site's handler in its own store only.
export function createPreviewRouter(previewBases: Array<[string, RouteEntry]>): PreviewRouter {
  const previewBaseHosts = previewBases.map(([base]) => base);
  const branchSites = new Map<string, RouteEntry>(); // `${domain} ${site id}` -> entry
  for (const [, entry] of previewBases) {
    if (entry.branchHostDomain) branchSites.set(`${entry.branchHostDomain} ${entry.site.id}`, entry);
  }
  const domains = [...branchSites.values()].map((entry) => entry.branchHostDomain as string);
  const branchDomains = [...new Set(domains)];

  return (host) => {
    const routed = classifyPreviewHost(host, previewBaseHosts);
    if (routed) {
      const entry = previewBases.find(([base]) => base === routed.base)?.[1];
      if (!entry) return null;
      return { entry, branchHost: routed.branchHost.explicit ? routed.branchHost : NO_BRANCH_HOST };
    }
    const branch = branchDomains.length ? classifyBranchDomainHost(host, branchDomains) : null;
    const entry = branch ? branchSites.get(`${branch.domain} ${branch.site}`) : undefined;
    // `--<org>` must be the site's own organisation; without it, the two-part form (an alias).
    if (branch?.org != null && (entry?.site.org ?? null) !== branch.org) return null;
    return branch && entry ? { entry, branchHost: branch.branchHost } : null;
  };
}
