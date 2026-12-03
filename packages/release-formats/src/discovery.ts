// The site discovery document, `GET /.well-known/foliwake.json` on the live and preview hosts of a
// site (docs/contracts/discovery.md): the public facts an embedding app (`@foliwake/next`) needs besides
// the live address, so that address is its only setting. It holds no token, secret, hook address,
// engine version, organisation, page list or generation: it is public and cached.

/** Where the document is served on every host of a site. */
export const DISCOVERY_PATH = '/.well-known/foliwake.json';

/** The major of the document's own format (`foliwake.discovery`). */
export const DISCOVERY_VERSION = 1;
/** The major of `.plain.html` (plain/2, docs/contracts/plain-html-urls.md). */
export const PLAIN_MAJOR = 2;
/** The major of the block ↔ app contract (`foliwake-blocks/2`, docs/contracts/blocks-contract.md). */
export const BLOCKS_CONTRACT_MAJOR = 2;
/** The `version` of an app hook body (releases-delivery.md §8.7, src/cdn/app-hook.ts). */
export const HOOK_VERSION = 1;
/** The events an app hook receives, and the signature scheme (`t=…,v1=<HMAC-SHA256>`). */
export const HOOK_EVENTS = ['delivery.settled', 'ping'] as const;
export const HOOK_SIGNATURE = 'v1';

/** The public addresses of a site the document is built from: origins only, null when not configured. */
export interface DiscoverySite {
  site: string;
  liveUrl: string | null;
  previewUrl: string | null;
  /** The image CDN origin when the site's images are resized by a CDN (`media.resize: "cdn"`). */
  mediaCdn: string | null;
}

export interface DiscoveryDocument {
  foliwake: { discovery: number };
  site: string;
  live: { url: string | null };
  preview: { url: string; auth: { type: 'basic'; username: 'preview' } } | null;
  media: { cdn: string | null };
  contracts: { plain: number; html: number; blocks: number; hook: number };
  hooks: { events: string[]; signature: string };
}

/** The document of one site; `htmlContract` is the HTML contract the engine generates. */
export function discoveryDocument(site: DiscoverySite, htmlContract: number): DiscoveryDocument {
  const preview = site.previewUrl === null ? null : previewPart(site.previewUrl);
  return {
    foliwake: { discovery: DISCOVERY_VERSION },
    site: site.site,
    live: { url: site.liveUrl },
    preview,
    media: { cdn: site.mediaCdn },
    contracts: { plain: PLAIN_MAJOR, html: htmlContract, blocks: BLOCKS_CONTRACT_MAJOR, hook: HOOK_VERSION },
    hooks: { events: [...HOOK_EVENTS], signature: HOOK_SIGNATURE },
  };
}

// The preview host takes HTTP Basic with the fixed user `preview` and the site's preview token.
function previewPart(url: string): DiscoveryDocument['preview'] {
  return { url, auth: { type: 'basic', username: 'preview' } };
}

/**
 * An http(s) address reduced to its origin; null for none or for anything else (credentials,
 * another scheme, not an address). Discovery never names an address it could not parse.
 */
export function publicOrigin(value: string | null | undefined): string | null {
  if (value == null) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const isHttp = url.protocol === 'https:' || url.protocol === 'http:';
  if (!isHttp || url.username !== '' || url.password !== '') return null;
  return url.origin;
}
