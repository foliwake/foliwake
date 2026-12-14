// How a live page is delivered on its host, decided by data only: the site settings of its code
// release (site.yaml `delivery`) and the site's public address (`liveUrl`). The stored body and its
// digests never change; only the response does. Preview pages are delivered as they always were.
import { digestBytes } from '@foliwake/versioned-repository/canonical';
import type { ContentEntry } from '@foliwake/versioned-repository/foliwake-records';
import { cdnOrigin, prefixedMediaUrls } from '@foliwake/release-formats/media-urls';
import { isEmbedFrameOrigin } from '@foliwake/release-formats/embeds';
import { livePageCsp } from '@foliwake/release-formats/page-csp';
import {
  type CspMode,
  DEFAULT_SITE_CONFIG,
  SITE_FILE,
  type SiteConfig,
  parseSiteConfig,
} from '@foliwake/release-formats/site-config';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { readObject } from './release-reads.js';

/** What a page response is composed with besides its release. */
export interface PageDelivery {
  /** Code and media URLs are under this path; '' for the host root. */
  assetPrefix: string;
  csp: CspMode;
  /** The page's public address, or null: no canonical link. */
  canonicalUrl: string | null;
}

/** Preview, branch hosts, and live without settings: the host root, no policy, no canonical link. */
export const ROOT_DELIVERY: PageDelivery = Object.freeze({ assetPrefix: '', csp: 'off', canonicalUrl: null });

/**
 * The origin of a site's public live address (`liveUrl`): http or https, no credentials. Null for
 * none; anything else is refused when the handler is created, so a bad value fails the start.
 */
export function liveUrlOrigin(value: string | null | undefined): string | null {
  if (value == null) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`liveUrl ${JSON.stringify(value)} is not an address`);
  }
  const isHttp = url.protocol === 'https:' || url.protocol === 'http:';
  if (!isHttp || url.username || url.password) {
    throw new TypeError(`liveUrl ${JSON.stringify(value)} must be an http(s) address without credentials`);
  }
  return url.origin;
}

async function readSiteFile(state: HandlerState, codeReleaseId: string, digest: string): Promise<SiteConfig> {
  const result = await readObject(state, `code/${codeReleaseId}/${SITE_FILE}`);
  if (result.status !== 'ok') throw new Unavailable(`${SITE_FILE} of ${codeReleaseId} is missing`);
  if (digestBytes(result.body) !== digest) {
    throw new Unavailable(`${SITE_FILE} of ${codeReleaseId} failed its digest check`);
  }
  const { config } = parseSiteConfig(result.body);
  if (!config) throw new Unavailable(`${SITE_FILE} of ${codeReleaseId} is invalid`);
  return config;
}

/**
 * The site settings of a code release, read once per handler. A release without site.yaml has the
 * defaults; a damaged or invalid file is a 503, never a page delivered under the wrong settings.
 */
export async function siteSettingsOf(
  state: HandlerState,
  codeReleaseId: string,
  codeRelease: { files: Record<string, string> },
): Promise<SiteConfig> {
  const known = state.siteConfigs.get(codeReleaseId);
  if (known) return known;
  const digest = Object.hasOwn(codeRelease.files, SITE_FILE) ? codeRelease.files[SITE_FILE] : null;
  const config = digest === null ? DEFAULT_SITE_CONFIG : await readSiteFile(state, codeReleaseId, digest);
  state.siteConfigs.set(codeReleaseId, config);
  return config;
}

/** How the live page at `pathname` is delivered with the code release's settings. */
export function livePageDelivery(state: HandlerState, settings: SiteConfig, pathname: string): PageDelivery {
  return {
    assetPrefix: settings.delivery.assetPrefix ?? '',
    csp: settings.delivery.csp,
    canonicalUrl: state.liveUrl === null ? null : `${state.liveUrl}${pathname}`,
  };
}

/** The code base of a page: `<prefix>/code/<cd>/`. */
export function codeBaseOf(delivery: PageDelivery, codeReleaseId: string): string {
  return `${delivery.assetPrefix}/code/${codeReleaseId}/`;
}

/** The body with its engine media URLs under the asset prefix; the stored body without one. */
export function deliveredBody(delivery: PageDelivery, body: Buffer): Buffer {
  return delivery.assetPrefix === '' ? body : prefixedMediaUrls(body, delivery.assetPrefix);
}

// The image CDN an entry's srcset names (`metadata.image_cdn`), as a CSP source; none when absent.
function imageOriginsOf(entry: ContentEntry): string[] {
  const cdn = entry.metadata?.image_cdn;
  const parsed = cdn === undefined ? null : cdnOrigin(cdn);
  return parsed?.ok ? [parsed.origin] : [];
}

// The player origins of an entry's `embed` components (`metadata.embed_origins`): listed services only;
// anything else in a stored entry is ignored, so the policy never grows beyond the list.
function frameOriginsOf(entry: ContentEntry): string[] {
  const origins: unknown = entry.metadata?.embed_origins;
  return Array.isArray(origins) ? origins.filter(isEmbedFrameOrigin) : [];
}

/**
 * The policy header of a page delivered with `csp: strict`; none otherwise. `entries`: the page and its
 * chrome fragments, whose images and players are on the page too.
 */
export function pageCspHeader(
  delivery: PageDelivery,
  codeBase: string,
  entries: readonly ContentEntry[],
): Record<string, string> {
  if (delivery.csp !== 'strict') return {};
  const images = [...new Set(entries.flatMap(imageOriginsOf))];
  const frames = entries.flatMap(frameOriginsOf);
  return { 'Content-Security-Policy': livePageCsp(codeBase, images, frames) };
}
