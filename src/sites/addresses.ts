// Managed site addresses:
// the installation configures its hosting domains once (top-level `addresses`
// of foliwake.config.json) and every site's live, author-preview and branch
// preview addresses are derived from its site ID:
//
//   live     <scheme>://<id>--<org>.<liveDomain>         (alias: <id>.<liveDomain>)
//   preview  <scheme>://<id>.<previewDomain>
//   branch   <scheme>://<name>--<id>--<org>.<previewDomain>   (alias: <name>--<id>; src/branches/names.ts rules)
//
// `<org>` is the site's organisation (src/sites/org.ts; `default` when it names none), added so
// that sites of different organisations cannot collide. The old forms stay
// served as aliases.
//
// Precedence is per field: a key present in the site entry is an explicit
// override and always wins; an absent key is derived when `addresses` is set.
// Without `addresses` nothing is derived and the site keys stay required, so
// every existing configuration resolves exactly as before. Loading never
// writes the file back.
//
// This is the only module that builds managed hosts and URLs: the loader
// (src/sites/config.ts), the admin API and the setup wizard all call
// resolveSiteAddresses(). Cross-site rules (duplicates, overlaps, branch-host
// form) stay in the loader and run on the resolved values.
import { branchLabel, readableHostName, siteBranchHostLabel, siteBranchHostSiteProblem } from '@foliwake/release-formats/branches';
import { orgHostLabelOf } from './org.js';
import { isLocalhostName } from './urls.js';

/** Lowercase DNS names (letters, digits, hyphens) or an IPv4 literal; no ports (the loader's HOST rule). */
export const HOST_PATTERN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** Longest host name (RFC 1035) and one DNS label. */
const HOST_MAX = 253;
const LABEL_MAX = 63;

export type AddressScheme = 'https' | 'http';

/** Top-level `addresses` of the project file, validated. */
export interface AddressDefaults {
  liveDomain: string;
  previewDomain: string;
  scheme: AddressScheme;
  /**
   * Optional website-history domain (workstream D): release URLs
   * `<scheme>://r-<release>--<id>.<historyDomain>`. Absent: no history URLs.
   */
  historyDomain?: string;
}

export type AddressMode = 'managed' | 'custom';

/** The address keys of a raw site entry (other keys are ignored). */
export interface SiteAddressInput {
  id: string;
  org?: string;
  liveHosts?: string[];
  liveAliases?: string[];
  liveUrl?: string;
  previewBaseHost?: string;
  previewUrl?: string;
  branchHostDomain?: string | null;
}

/** One site's effective addresses and where each came from. */
export interface ResolvedSiteAddresses {
  liveHosts: string[];
  previewBaseHost: string;
  liveUrl: string | null;
  previewUrl: string | null;
  branchHostDomain: string | null;
  /** The `<org>` of `<site>--<org>` hosts; null when the organisation id cannot be one (then no org hosts). */
  orgLabel: string | null;
  /** The `<org>` printed in branch URLs: `orgLabel` on managed branch hosts, null on an explicit branchHostDomain. */
  branchOrgLabel: string | null;
  mode: { live: AddressMode; preview: AddressMode; branch: 'managed' | 'custom' | 'off' };
  /** `https://<branch>--shop.preview.example.com`; null when the site has no site-qualified branch hosts. */
  branchUrlPattern: string | null;
  /**
   * `https://r-<release>--shop.history.example.com`; null without
   * `addresses.historyDomain` or when the site id cannot form a
   * `<name>--<site>` label (at most 12 characters). Never truncated.
   */
  historyUrlPattern: string | null;
}

export const ADDRESS_KEYS = ['liveDomain', 'previewDomain', 'scheme', 'historyDomain'] as const;
/** A history release label: `r-` + 32 hex (with `--<site>` at most 48 characters, one DNS label). */
export const HISTORY_RELEASE_PATTERN = /^[0-9a-f]{32}$/;
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const under = (host: string, base: string): boolean => host === base || host.endsWith(`.${base}`);

/** Problems of a raw top-level `addresses` value; [] when it is valid or absent. */
export function addressDefaultsProblems(value: unknown): string[] {
  if (value === undefined) return [];
  if (!isObject(value)) return ['"addresses" must be an object {"liveDomain", "previewDomain", "scheme"?}'];
  const problems: string[] = [];
  for (const key of Object.keys(value)) if (!(ADDRESS_KEYS as readonly string[]).includes(key)) problems.push(`unknown key "addresses.${key}"`);
  for (const key of ['liveDomain', 'previewDomain'] as const) {
    const v = value[key];
    if (typeof v !== 'string' || !HOST_PATTERN.test(v)) problems.push(`"addresses.${key}" must be a lowercase host name without scheme or port (e.g. ${key === 'liveDomain' ? 'live' : 'preview'}.example.com)`);
  }
  if (value.scheme !== undefined && value.scheme !== 'https' && value.scheme !== 'http') problems.push('"addresses.scheme" must be "https" or "http"');
  const { liveDomain, previewDomain } = value;
  if (typeof liveDomain === 'string' && typeof previewDomain === 'string' && HOST_PATTERN.test(liveDomain) && HOST_PATTERN.test(previewDomain)) {
    if (under(liveDomain, previewDomain) || under(previewDomain, liveDomain)) {
      problems.push('"addresses.liveDomain" and "addresses.previewDomain" must differ, and neither may be under the other');
    }
    if (previewDomain.length + 1 + LABEL_MAX > HOST_MAX) {
      problems.push(`"addresses.previewDomain" is too long for branch hosts (<label of up to ${LABEL_MAX}>.<domain> must fit ${HOST_MAX} characters)`);
    }
  }
  const history = value.historyDomain;
  if (history !== undefined) {
    if (typeof history !== 'string' || !HOST_PATTERN.test(history)) problems.push('"addresses.historyDomain" must be a lowercase host name without scheme or port (e.g. history.example.com)');
    else {
      for (const [key, other] of [['liveDomain', liveDomain], ['previewDomain', previewDomain]] as const) {
        if (typeof other === 'string' && HOST_PATTERN.test(other) && (under(history, other) || under(other, history))) {
          problems.push(`"addresses.historyDomain" and "addresses.${key}" must differ, and neither may be under the other`);
        }
      }
      if (history.length + 1 + LABEL_MAX > HOST_MAX) problems.push(`"addresses.historyDomain" is too long for release hosts (<label of up to ${LABEL_MAX}>.<domain> must fit ${HOST_MAX} characters)`);
    }
  }
  return problems;
}

/** The validated defaults, or null when absent. Call addressDefaultsProblems() first. */
export function parseAddressDefaults(value: unknown): AddressDefaults | null {
  if (value === undefined || value === null) return null;
  const problems = addressDefaultsProblems(value);
  if (problems.length || !isObject(value)) throw new TypeError(`invalid "addresses": ${problems.join('; ')}`);
  return {
    liveDomain: value.liveDomain as string,
    previewDomain: value.previewDomain as string,
    scheme: (value.scheme as AddressScheme | undefined) ?? 'https',
    ...(typeof value.historyDomain === 'string' ? { historyDomain: value.historyDomain } : {}),
  };
}

const has = (site: object, key: string): boolean => Object.hasOwn(site, key) && (site as Record<string, unknown>)[key] !== undefined;

// A derived public URL; none for a localhost domain (the listener port is added by the local link mode, src/sites/urls.ts).
const derivedUrl = (scheme: AddressScheme, host: string, domain: string): string | null => (isLocalhostName(domain) ? null : `${scheme}://${host}`);

/**
 * Resolves one site's addresses against the installation defaults. Per-site
 * problems only (shape of the address keys, derived host validity, branch host
 * limits); the loader adds the cross-site rules on the result.
 */
export function resolveSiteAddresses(site: SiteAddressInput, defaults: AddressDefaults | null): { ok: true; addresses: ResolvedSiteAddresses } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const id = site.id;
  const customLive = has(site, 'liveHosts');
  const customPreview = has(site, 'previewBaseHost');
  if (has(site, 'liveAliases')) {
    if (!Array.isArray(site.liveAliases) || site.liveAliases.some((h) => typeof h !== 'string' || !HOST_PATTERN.test(h))) problems.push('"liveAliases" must be a list of lowercase host names (no scheme or port)');
    if (customLive || !defaults) problems.push('"liveAliases" is only used with a managed live address; list every host in "liveHosts" instead');
  }
  if (!defaults) {
    // Manual addressing exactly as before: both keys required (the loader checks their shape).
    if (!customLive) problems.push('"liveHosts" must be a non-empty list of host names (or configure installation "addresses")');
    if (!customPreview) problems.push('"previewBaseHost" must be a lowercase host name (or configure installation "addresses")');
    if (site.branchHostDomain === null) problems.push('"branchHostDomain" must be a lowercase host name (e.g. example.com)');
  }
  if (problems.length) return { ok: false, problems };

  let liveHosts: string[];
  let liveUrl: string | null = site.liveUrl ?? null;
  if (customLive || !defaults) liveHosts = [...(site.liveHosts ?? [])];
  else {
    const plain = `${id}.${defaults.liveDomain}`;
    const org = orgHostLabelOf(site);
    const host = org && `${id}--${org}`.length <= LABEL_MAX ? `${id}--${org}.${defaults.liveDomain}` : plain;
    if (!HOST_PATTERN.test(host)) problems.push(`managed live host ${host} is not a valid host name (site id "${id}" + "${defaults.liveDomain}", at most ${HOST_MAX} characters)`);
    liveHosts = [...new Set([host, plain, ...(site.liveAliases ?? [])])];
    if (!has(site, 'liveUrl')) liveUrl = derivedUrl(defaults.scheme, host, defaults.liveDomain);
  }

  let previewBaseHost: string;
  let previewUrl: string | null = site.previewUrl ?? null;
  if (customPreview || !defaults) previewBaseHost = site.previewBaseHost as string;
  else {
    previewBaseHost = `${id}.${defaults.previewDomain}`;
    if (!HOST_PATTERN.test(previewBaseHost)) problems.push(`managed preview host ${previewBaseHost} is not a valid host name (site id "${id}" + "${defaults.previewDomain}", at most ${HOST_MAX} characters)`);
    if (!has(site, 'previewUrl')) previewUrl = derivedUrl(defaults.scheme, previewBaseHost, defaults.previewDomain);
  }

  let branchHostDomain: string | null;
  let branchMode: ResolvedSiteAddresses['mode']['branch'];
  if (site.branchHostDomain === null) {
    branchHostDomain = null;
    branchMode = 'off';
  } else if (typeof site.branchHostDomain === 'string') {
    branchHostDomain = site.branchHostDomain;
    branchMode = 'custom';
  } else if (defaults && !customPreview) {
    branchHostDomain = defaults.previewDomain;
    branchMode = 'managed';
    const problem = siteBranchHostSiteProblem(id);
    if (problem) problems.push(`"branchHostDomain": ${problem}; set "branchHostDomain": null to manage this site without branch hosts`);
  } else {
    branchHostDomain = null;
    branchMode = 'off';
  }
  if (problems.length) return { ok: false, problems };

  // Scheme of branch links: the preview URL's when known, else the installation's, else https.
  let scheme: string = defaults?.scheme ?? 'https';
  if (previewUrl) {
    try {
      scheme = new URL(previewUrl).protocol.replace(/:$/, '');
    } catch {
      /* the loader reports an invalid previewUrl */
    }
  }
  // Printed branch URLs take the org form on managed hosts (the gateway passes every name under the
  // preview domain); an explicit branchHostDomain keeps `<name>--<site>`, and the origin serves both.
  const orgLabel = orgHostLabelOf(site);
  const printedOrg = branchMode === 'managed' ? orgLabel : null;
  const branchUrlPattern = branchHostDomain ? `${scheme}://<branch>--${id}${printedOrg ? `--${printedOrg}` : ''}.${branchHostDomain}` : null;
  // Release history hosts follow the same <name>--<site> label rule; a site id that cannot form one gets none.
  const historyUrlPattern = defaults?.historyDomain && siteBranchHostSiteProblem(id) === null ? `${defaults.scheme}://r-<release>--${id}.${defaults.historyDomain}` : null;
  return {
    ok: true,
    addresses: {
      liveHosts,
      previewBaseHost,
      liveUrl,
      previewUrl,
      branchHostDomain,
      orgLabel,
      branchOrgLabel: printedOrg,
      mode: { live: customLive || !defaults ? 'custom' : 'managed', preview: customPreview || !defaults ? 'custom' : 'managed', branch: branchMode },
      branchUrlPattern,
      historyUrlPattern,
    },
  };
}

/** The history URL of one release (`release`: 32 lowercase hex), or null without a history pattern or for an invalid release id. */
export function historyUrlOf(addresses: Pick<ResolvedSiteAddresses, 'historyUrlPattern'>, release: string): string | null {
  if (!addresses.historyUrlPattern || !HISTORY_RELEASE_PATTERN.test(release)) return null;
  return `${addresses.historyUrlPattern.replace('<release>', release)}/`;
}

/**
 * The branch preview URL of one branch on a site's branch host domain:
 * `<scheme>://<name>--<site>--<org>.<domain>/` (without an org label: `<name>--<site>`). `host` is the readable host name the
 * branch owns (null: the hash-suffixed fallback). Scheme and port come from
 * the site's previewUrl when it has one, otherwise from `fallback`. Null when
 * branch hosts are off. Shared by the CLI branch output and the admin views.
 */
export function siteBranchUrlOf(
  addresses: Pick<ResolvedSiteAddresses, 'branchHostDomain' | 'previewUrl'> & { branchOrgLabel?: string | null },
  siteId: string,
  label: ReturnType<typeof branchLabel>,
  host: string | null | undefined,
  fallback: { scheme: string; port?: number } = { scheme: 'https' },
): string | null {
  if (!addresses.branchHostDomain) return null;
  const name = `${siteBranchHostLabel(siteId, label, host, addresses.branchOrgLabel ?? null)}.${addresses.branchHostDomain}`;
  if (addresses.previewUrl) {
    try {
      const url = new URL(addresses.previewUrl);
      return `${url.protocol}//${name}${url.port ? `:${url.port}` : ''}/`;
    } catch {
      /* validated at load */
    }
  }
  // Without a public preview address: the preview listener's scheme and port (local `serve`).
  return `${fallback.scheme}://${name}${fallback.port ? `:${fallback.port}` : ''}/`;
}

/** Example branch URL of a site (default branch `feature/hero`), for forms and docs. */
export function exampleBranchUrl(addresses: ResolvedSiteAddresses, siteId: string, branchName = 'feature/hero'): string | null {
  if (!addresses.branchHostDomain) return null;
  const scheme = addresses.branchUrlPattern?.split('://')[0] ?? 'https';
  return siteBranchUrlOf(addresses, siteId, branchLabel(branchName), readableHostName(branchName), { scheme });
}

/**
 * A `foliwake.remote.json` example (src/server/remote-config.ts) for a
 * frontend checkout of this site, from the same resolved addresses: the
 * public preview and live URLs, and HTTP Basic auth (user "preview", the
 * NAME of the preview token variable) when the preview listener asks for a
 * password. Null when the site has no public preview URL. Never a secret;
 * a gateway-level password (e.g. a Basic-Auth-protected live demo) is not
 * known here and must be added by hand.
 */
export function remoteConfigExample(addresses: Pick<ResolvedSiteAddresses, 'previewUrl' | 'liveUrl'>, previewTokenEnv: string | null | undefined, siteId: string): Record<string, unknown> | null {
  if (!addresses.previewUrl) return null;
  const origin = (url: string): string => new URL(url).origin;
  return {
    version: 2,
    site: siteId,
    preview: { url: origin(addresses.previewUrl), ...(previewTokenEnv ? { auth: { type: 'basic', username: 'preview', passwordEnv: previewTokenEnv } } : {}) },
    ...(addresses.liveUrl ? { live: { url: origin(addresses.liveUrl) } } : {}),
  };
}
