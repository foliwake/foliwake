// Delivery-time link policy of a historical page body (design note §4). The
// stored body is parsed with parse5 (source locations on); only the attribute
// values that need a change are spliced into the ORIGINAL string, so every
// other byte of the stored body is delivered unchanged. Stored objects are
// never modified.
//
// - Absolute `http(s)://host/…` or `//host/…` URLs whose host is one of the
//   site's own live hosts become root-relative (`/path?query#fragment`), so
//   they stay on the history host (= in the same release). The element gets
//   `data-foliwake-history-rewritten="<attribute names>"`.
// - Other absolute links of <a>/<area> stay as they are and are marked
//   `data-foliwake-history-external` (visibly styled as leaving history).
// - Root-relative, relative, query-only and fragment URLs are untouched: the
//   browser resolves them on the history host.
// - Other absolute subresources are untouched; the history CSP blocks them.
import { type DefaultTreeAdapterMap, parseFragment } from 'parse5';

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];

/** Attributes holding one URL, per element (lowercase names, as parse5 reports them). */
const URL_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  a: ['href'],
  area: ['href'],
  link: ['href'],
  img: ['src'],
  source: ['src'],
  script: ['src'],
  iframe: ['src'],
  embed: ['src'],
  video: ['src', 'poster'],
  audio: ['src'],
  track: ['src'],
  input: ['src', 'formaction'],
  button: ['formaction'],
  form: ['action'],
  object: ['data'],
  blockquote: ['cite'],
  q: ['cite'],
  ins: ['cite'],
  del: ['cite'],
};
const SRCSET_ELEMENTS = new Set(['img', 'source']);
const LINK_ELEMENTS = new Set(['a', 'area']);

export const REWRITTEN_ATTRIBUTE = 'data-foliwake-history-rewritten';
export const EXTERNAL_ATTRIBUTE = 'data-foliwake-history-external';

export interface RewriteResult {
  html: string;
  /** Number of URLs rewritten to root-relative form. */
  rewritten: number;
  /** Number of external links marked. */
  external: number;
}

const escapeAttribute = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

// Absolute URL (scheme or protocol-relative) → URL object, else null.
function absolute(value: string): URL | null {
  const trimmed = value.trim();
  if (!/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(trimmed)) return null;
  try {
    return new URL(trimmed, 'https://relative.invalid/');
  } catch {
    return null;
  }
}

/** A same-site absolute URL → its root-relative form; null when it is not one. */
export function sameSitePath(value: string, hosts: ReadonlySet<string>): string | null {
  const url = absolute(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null;
  if (!hosts.has(url.hostname.toLowerCase().replace(/\.$/, ''))) return null;
  // A path starting with `//` would turn into a protocol-relative link to another host.
  if (url.pathname.startsWith('//')) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

function isExternal(value: string): boolean {
  const url = absolute(value);
  return url !== null;
}

// `srcset`: comma-separated candidates "<url> [descriptor]".
function rewriteSrcset(value: string, hosts: ReadonlySet<string>): { value: string; count: number } {
  let count = 0;
  const out = value.replace(/(^|,)(\s*)([^\s,]+)/g, (whole, comma: string, space: string, url: string) => {
    const local = sameSitePath(url, hosts);
    if (local === null) return whole;
    count += 1;
    return `${comma}${space}${local}`;
  });
  return { value: out, count };
}

interface Splice {
  start: number;
  end: number;
  text: string;
}

function children(node: Node): Node[] {
  const list: Node[] = 'childNodes' in node ? [...node.childNodes] : [];
  // <template> keeps its children in `content`.
  if ('content' in node && node.content && 'childNodes' in node.content) list.push(...node.content.childNodes);
  return list;
}

/**
 * Applies the link policy to a stored page body (an HTML fragment). `hosts`
 * are the site's own live host names (lowercase, no port).
 */
export function rewriteBody(body: string, hosts: Iterable<string>): RewriteResult {
  const own = new Set([...hosts].map((h) => h.toLowerCase()));
  const fragment = parseFragment(body, { sourceCodeLocationInfo: true });
  const splices: Splice[] = [];
  let rewritten = 0;
  let external = 0;
  const stack: Node[] = [...children(fragment)];
  while (stack.length) {
    const node = stack.pop() as Node;
    stack.push(...children(node));
    if (!('tagName' in node)) continue;
    const element = node as Element;
    const location = element.sourceCodeLocation;
    if (!location?.startTag) continue; // implied element: nothing in the source to change
    const names = new Set(element.attrs.map((a) => a.name));
    const changed: string[] = [];
    for (const attr of element.attrs) {
      const attrLocation = location.attrs?.[attr.name];
      if (!attrLocation) continue;
      let next: string | null = null;
      if ((URL_ATTRIBUTES[element.tagName] ?? []).includes(attr.name)) {
        next = sameSitePath(attr.value, own);
        if (next !== null) rewritten += 1;
      } else if (attr.name === 'srcset' && SRCSET_ELEMENTS.has(element.tagName)) {
        const result = rewriteSrcset(attr.value, own);
        if (result.count > 0) {
          next = result.value;
          rewritten += result.count;
        }
      }
      if (next !== null) {
        splices.push({ start: attrLocation.startOffset, end: attrLocation.endOffset, text: `${attr.name}="${escapeAttribute(next)}"` });
        changed.push(attr.name);
      }
    }
    const additions: string[] = [];
    if (changed.length && !names.has(REWRITTEN_ATTRIBUTE)) additions.push(`${REWRITTEN_ATTRIBUTE}="${changed.join(' ')}"`);
    if (LINK_ELEMENTS.has(element.tagName) && !changed.includes('href') && !names.has(EXTERNAL_ATTRIBUTE)) {
      const href = element.attrs.find((a) => a.name === 'href');
      if (href && isExternal(href.value)) {
        additions.push(EXTERNAL_ATTRIBUTE);
        external += 1;
      }
    }
    if (additions.length) {
      // After the tag name or the last attribute, i.e. still inside the start tag.
      const attrEnds = Object.values(location.attrs ?? {}).map((l) => l.endOffset);
      const at = attrEnds.length ? Math.max(...attrEnds) : location.startTag.startOffset + 1 + element.tagName.length;
      splices.push({ start: at, end: at, text: ` ${additions.join(' ')}` });
    }
  }
  if (splices.length === 0) return { html: body, rewritten, external };
  splices.sort((a, b) => b.start - a.start || b.end - a.end);
  let html = body;
  for (const s of splices) html = html.slice(0, s.start) + s.text + html.slice(s.end);
  return { html, rewritten, external };
}
