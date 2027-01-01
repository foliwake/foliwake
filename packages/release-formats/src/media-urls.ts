// Image URLs when a CDN resizes the images (site setting `media.resize: "cdn"`,
// docs/quickstart.md §2). One module, shared by the publisher that writes them
// and the origin's preview listener that undoes them, with one URL parser for
// both (cdnOrigin):
//
//   <cdnBase>/cdn-cgi/image/width=<w>,format=auto,quality=80,metadata=none/media/<sha256>.<ext>
//
// (Cloudflare Images on the media host). Such an entry's body holds these URLs
// in the `srcset` of its generated <img> elements and records `cdnBase` as
// `metadata.image_cdn`; `src` stays the engine's own `/media/<sha256>.<ext>`.
// Preview cannot use them: the media host serves live images only, and a
// preview image may not be live yet. The preview listener therefore serves
// exactly those candidates as `/media/…` (previewMediaUrls); the stored body is
// the same on both channels, so the reviewed preview is what goes live.

const OPTIONS = 'format=auto,quality=80,metadata=none';
const TRANSFORM_PATH =
  /^\/cdn-cgi\/image\/width=([1-9]\d{0,4}),format=auto,quality=80,metadata=none(\/media\/[0-9a-f]{64}\.(?:png|jpe?g|webp|avif|gif))$/;
const IP_LITERAL = /^(\[.*\]|\d+\.\d+\.\d+\.\d+)$/;
// A DNS name after URL parsing (lower case, punycode): no wildcard or other character a CSP source would read.
const DNS_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/**
 * The origin of an https media host (a DNS name, no port, path, query,
 * fragment or credentials), or the reason it is not one.
 */
export function cdnOrigin(value: unknown): { ok: true; origin: string } | { ok: false; problem: string } {
  const must = 'must be an https:// address with a host name only, such as https://media.example.com';
  let url: URL;
  try {
    if (typeof value !== 'string' || /\s/.test(value)) throw new TypeError();
    url = new URL(value);
  } catch {
    return { ok: false, problem: must };
  }
  if (url.protocol !== 'https:') return { ok: false, problem: must };
  if (url.username || url.password)
    return { ok: false, problem: `${must}: credentials are never allowed in an address` };
  if (url.port) return { ok: false, problem: `${must}: no port` };
  if (IP_LITERAL.test(url.hostname)) return { ok: false, problem: `${must}: a host name, not an IP address` };
  if (!DNS_NAME.test(url.hostname))
    return { ok: false, problem: `${must}: a host name (letters, digits, hyphens and dots; no wildcard)` };
  if (url.pathname !== '/' || url.search || url.hash || /[?#]/.test(value))
    return { ok: false, problem: `${must}: no path, query or fragment` };
  return { ok: true, origin: url.origin };
}

/** The Cloudflare Images URL of one published image (`/media/<sha256>.<ext>`) at `width`. */
export function cdnImageUrl(cdnBase: string, width: number, mediaPath: string): string {
  return `${cdnBase}/cdn-cgi/image/width=${width},${OPTIONS}${mediaPath}`;
}

/** The candidates of an image as the text of a `srcset`: "<url> <width>w, …", in the given order. */
export function srcsetText(candidates: ReadonlyArray<{ width: number; url: string }>): string {
  return candidates.map(({ width, url }) => `${url} ${width}w`).join(', ');
}

// The `/media/…` path a srcset URL names when it is exactly cdnImageUrl(cdnBase, w, path), else null.
function ownPathOf(candidateUrl: string, cdnBase: string): string | null {
  let url: URL;
  try {
    url = new URL(candidateUrl);
  } catch {
    return null;
  }
  if (url.origin !== cdnBase || url.search || url.hash || url.username || url.password) return null;
  return TRANSFORM_PATH.exec(url.pathname)?.[2] ?? null;
}

// Rewrites one srcset value ("<url> <w>w, …"); unknown candidates stay as they are.
function previewSrcset(value: string, cdnBase: string, listed: ReadonlySet<string>): string {
  return value
    .split(', ')
    .map((candidate) => {
      const [url, descriptor, ...rest] = candidate.split(' ');
      const own = rest.length === 0 && url !== undefined ? ownPathOf(url, cdnBase) : null;
      return own !== null && listed.has(own.slice(1)) ? `${own} ${descriptor ?? ''}`.trimEnd() : candidate;
    })
    .join(', ');
}

/**
 * The double-quoted attribute values of the start tags in an HTML body that `accepts` (tag name, the
 * attribute name), as [name, valueStart, valueEnd]. The body is the generator's serialization
 * (hast-util-to-html): text never holds a literal `<`, every attribute value is double-quoted and never
 * holds a literal `"`. Tags end at the first `>` outside a value.
 */
function attributeRanges(
  html: string,
  accepts: (tag: string, attribute: string) => boolean,
): Array<[string, number, number]> {
  const ranges: Array<[string, number, number]> = [];
  let at = html.indexOf('<');
  while (at !== -1) {
    const tag = /^<([A-Za-z][A-Za-z0-9-]*)/.exec(html.slice(at, at + 40))?.[1]?.toLowerCase() ?? '';
    let i = at + 1;
    for (; i < html.length && html[i] !== '>'; i++) {
      if (html[i] !== '"') continue;
      const close = html.indexOf('"', i + 1);
      if (close === -1) return ranges; // not a serialization this module knows: nothing more is touched
      const attribute = /\s([a-z-]+)=$/.exec(html.slice(Math.max(at, i - 16), i))?.[1] ?? '';
      if (tag && accepts(tag, attribute)) ranges.push([attribute, i + 1, close]);
      i = close;
    }
    at = html.indexOf('<', i);
  }
  return ranges;
}

/** High priority on generated images, including the space before the attribute and its closing quote. */
export function imagePriorityRanges(html: string): Array<[number, number]> {
  const prefix = ' fetchpriority="';
  if (!html.includes(prefix)) return [];
  const priority = (tag: string, name: string) => tag === 'img' && name === 'fetchpriority';
  const ranges: Array<[number, number]> = [];
  for (const [, start, end] of attributeRanges(html, priority)) {
    if (html.slice(start, end) === 'high') ranges.push([start - prefix.length, end + 1]);
  }
  return ranges;
}

/** Rewrites the given attribute values of a body; null when no value was found. */
function rewriteAttributes(
  html: string,
  accepts: (tag: string, attribute: string) => boolean,
  rewrite: (attribute: string, value: string) => string,
): string | null {
  let out = '';
  let from = 0;
  for (const [attribute, start, end] of attributeRanges(html, accepts)) {
    out += html.slice(from, start) + rewrite(attribute, html.slice(start, end));
    from = end;
  }
  return from === 0 ? null : out + html.slice(from);
}

/**
 * A page body as the preview channel serves it: in the `srcset` of generated
 * <img> elements, every candidate that is exactly a CDN URL on `cdnBase` (the
 * entry's `metadata.image_cdn`) of a media key the entry lists becomes that
 * file's `/media/…` path. Every other byte is unchanged.
 */
export function previewMediaUrls(body: Buffer, cdnBase: string, mediaKeys: readonly string[]): Buffer {
  const listed = new Set(mediaKeys.map((key) => key.replace(/^preview\//, '')));
  const isImgSrcset = (tag: string, attribute: string): boolean => tag === 'img' && attribute === 'srcset';
  const rewrite = (_: string, value: string): string => previewSrcset(value, cdnBase, listed);
  const out = rewriteAttributes(body.toString('utf8'), isImgSrcset, rewrite);
  return out === null ? body : Buffer.from(out, 'utf8');
}

// The engine's own media URL (`/media/<sha256>.<ext>`), the shape the SDK's media rewrite also takes.
const ENGINE_MEDIA_URL = /^\/media\/[0-9a-f]{64}\.[a-z0-9]+$/;
const MEDIA_ATTRIBUTES: ReadonlySet<string> = new Set(['src', 'srcset', 'href', 'poster']);

/** An engine media URL under the asset prefix; any other URL as it is. */
export function prefixedMediaUrl(url: string, prefix: string): string {
  return ENGINE_MEDIA_URL.test(url) ? `${prefix}${url}` : url;
}

// One srcset value ("<url> <w>w, …"): each candidate that is an engine media URL gets the prefix.
function prefixedSrcset(value: string, prefix: string): string {
  return value
    .split(', ')
    .map((candidate) => {
      const space = candidate.indexOf(' ');
      const url = space === -1 ? candidate : candidate.slice(0, space);
      return prefixedMediaUrl(url, prefix) + (space === -1 ? '' : candidate.slice(space));
    })
    .join(', ');
}

/**
 * A page body as live serves it under an asset prefix (`site.yaml` `delivery.assetPrefix`): every
 * `src`, `srcset`, `href` and `poster` value that is exactly an engine media URL `/media/<sha256>.<ext>`
 * (each srcset candidate on its own) gets the prefix, as the SDK's media rewrite does for an app's
 * proxy. Every other byte is unchanged; the stored body is not.
 */
export function prefixedMediaUrls(body: Buffer, prefix: string): Buffer {
  const isMediaAttribute = (_: string, attribute: string): boolean => MEDIA_ATTRIBUTES.has(attribute);
  const rewrite = (attribute: string, value: string): string =>
    attribute === 'srcset' ? prefixedSrcset(value, prefix) : prefixedMediaUrl(value, prefix);
  const out = rewriteAttributes(body.toString('utf8'), isMediaAttribute, rewrite);
  return out === null ? body : Buffer.from(out, 'utf8');
}
