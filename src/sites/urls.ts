// Review links of the dashboard:
// the public base addresses `previewUrl` / `liveUrl` of a site, the rules
// they follow (§4.2: validated when the configuration is saved or loaded and
// again whenever a link is built), joining a base with a page path, and the
// "confirmed local mode" in which a link may be derived from the hosts and
// listener ports instead.
//
// The author preview address is never a branch preview host: checked when the configuration is loaded or saved and
// again whenever a link is built.
//
// A link never carries a credential: a base address with userinfo is
// refused, and nothing else (preview token, admin login token) is ever added.

import { authorPreviewHostProblem } from '@foliwake/origin/hosts';

/** Why `value` is not a valid base address (§4.2), or null when it is. `label` names the field in the message. */
export function baseUrlProblem(value: unknown, label: string): string | null {
  const must = `"${label}" must be an http:// or https:// address with a host only (no user name or password, path, query or fragment)`;
  if (typeof value !== 'string' || value === '' || value !== value.trim() || /\s/.test(value)) return `${must}.`;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(value);
  if (!scheme || !['http', 'https'].includes(scheme[1].toLowerCase())) return `${must}: only http and https are accepted.`;
  // The raw text is checked as well as the parsed URL: the URL parser drops an empty `?` or `#` and
  // keeps an empty user name silently.
  const rest = value.slice(scheme[0].length);
  const authority = rest.split(/[/?#\\]/, 1)[0] ?? '';
  if (authority.includes('@')) return `${must}: credentials are never allowed in an address.`;
  if (value.includes('?')) return `${must}: a query is not allowed.`;
  if (value.includes('#')) return `${must}: a fragment is not allowed.`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${must}.`;
  }
  if (!url.hostname) return `${must}.`;
  if (url.username || url.password) return `${must}: credentials are never allowed in an address.`;
  const pathPart = rest.slice(authority.length);
  if (pathPart !== '' && pathPart !== '/') return `${must}: a path prefix is not supported (use the origin only, e.g. https://preview.example.com).`;
  return null;
}

/**
 * Why `value` cannot be this site's author preview address (`previewUrl`), or
 * null: the base-address rules above, and its host must not be one the preview
 * origin routes to branch-selected code or to another site
 * (authorPreviewHostProblem, the origin's own routing rule). A public alias or
 * CDN is accepted; Foliwake cannot verify what it forwards to — it must
 * forward to the plain preview host.
 */
export function previewUrlProblem(value: unknown, label: string, hosts: { ownBase: string; bases?: readonly string[] }): string | null {
  const problem = baseUrlProblem(value, label);
  if (problem) return problem;
  const host = authorPreviewHostProblem(new URL(value as string).hostname, { ownBase: hosts.ownBase, bases: hosts.bases ?? [hosts.ownBase] });
  return host ? `"${label}" must not be a branch preview address: ${host}` : null;
}

/** The origin of a valid base address (`https://host[:port]`, no trailing slash), or null. */
export function baseOrigin(value: unknown): string | null {
  if (baseUrlProblem(value, 'address') !== null) return null;
  return new URL(value as string).origin;
}

/**
 * A page link: the base address joined with the page path (which starts with
 * `/`). Each path segment is percent-encoded on its own; empty segments
 * (double slashes) are dropped except a trailing slash; `.` and `..` segments
 * make the path invalid (null). The base is validated again here.
 */
export function joinPageUrl(base: unknown, pagePath: unknown): string | null {
  const origin = baseOrigin(base);
  if (origin === null || typeof pagePath !== 'string' || !pagePath.startsWith('/')) return null;
  const parts = pagePath.split('/').slice(1);
  const out: string[] = [];
  for (const [index, part] of parts.entries()) {
    if (part === '.' || part === '..') return null;
    if (part === '') {
      if (index === parts.length - 1 && out.length > 0) out.push(''); // keep a trailing slash
      continue;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(part); // a path written already encoded is not encoded twice
    } catch {
      decoded = part;
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/')) return null;
    out.push(encodeURIComponent(decoded));
  }
  return `${origin}/${out.join('/')}`;
}

/** A host name that always resolves to the local machine (RFC 6761 `localhost` names). */
export const isLocalhostName = (host: string): boolean => host === 'localhost' || host.endsWith('.localhost');

/**
 * How the preview links of a site may be presented (§4.3). `signed-in`: the server that answers also serves the
 * preview, and lets in whoever is signed in to it (the dashboard of `foliwake server`).
 */
export type LinkMode = 'signed-in' | 'local-no-password' | 'local-password-configured' | 'public-not-verified' | 'none';

export interface ChannelLinks {
  /** Base the page links are built from (an origin), or null: no links. */
  base: string | null;
  /** `explicit`: from previewUrl/liveUrl; `derived`: confirmed local mode; null: none. */
  origin: 'explicit' | 'derived' | null;
  /** Why there are no links (what to configure), or a problem with the configured address. */
  missing: string | null;
}

export interface SiteLinks {
  preview: ChannelLinks;
  live: ChannelLinks;
  mode: LinkMode;
}

export interface LinkSite {
  previewUrl?: string | null;
  liveUrl?: string | null;
  previewBaseHost: string;
  liveHosts: readonly string[];
  previewTokenEnv?: string | null;
  /** Every preview base host of the project (the shared preview listener routes among them); default: this site's. */
  previewBaseHosts?: readonly string[];
  /**
   * Ports browsers reach preview and live on: the listener ports of the project (`listeners.previewPort` /
   * `livePort`), or the one public port of `foliwake server` (FOLIWAKE_PUBLIC_SITE_PORT).
   */
  previewPort: number;
  originPort: number;
}

function channel(explicit: string | null | undefined, host: string | undefined, port: number, field: string, what: string, authorHosts: { ownBase: string; bases?: readonly string[] } | null = null): ChannelLinks {
  if (explicit !== undefined && explicit !== null) {
    const problem = authorHosts ? previewUrlProblem(explicit, field, authorHosts) : baseUrlProblem(explicit, field);
    if (problem) return { base: null, origin: null, missing: `${problem} Fix it in Addresses & access.` };
    return { base: baseOrigin(explicit), origin: 'explicit', missing: null };
  }
  // Confirmed local mode (§4.1): a `localhost` name always reaches this machine, and the listener of
  // `foliwake serve` binds to loopback (live always; preview unless it is started with --preview-host,
  // which needs HTTPS — then set the public address explicitly). `foliwake server` serves both on its one
  // public port, which the site carries instead. The port is appended only here, never to a public or CDN host.
  if (host && isLocalhostName(host) && Number.isInteger(port) && port > 0 && port <= 65535) {
    return { base: `http://${host}:${port}`, origin: 'derived', missing: null };
  }
  return { base: null, origin: null, missing: `Set the public ${what} address in Addresses & access.` };
}

/** The review links of a site, decided from its configuration only (never guessed by the UI). */
export function siteLinks(site: LinkSite): SiteLinks {
  const preview = channel(site.previewUrl, site.previewBaseHost, site.previewPort, 'previewUrl', 'preview', { ownBase: site.previewBaseHost, ...(site.previewBaseHosts ? { bases: site.previewBaseHosts } : {}) });
  const live = channel(site.liveUrl, site.liveHosts[0], site.originPort, 'liveUrl', 'live');
  const mode: LinkMode =
    preview.origin === 'explicit' ? 'public-not-verified' : preview.origin === 'derived' ? (site.previewTokenEnv ? 'local-password-configured' : 'local-no-password') : 'none';
  return { preview, live, mode };
}

/** Whether the preview links lead to the preview host of this installation, not to an address in front of it. */
export function isOwnPreview(site: Pick<LinkSite, 'previewBaseHost'>, base: string | null): boolean {
  return base !== null && new URL(base).hostname === site.previewBaseHost;
}
