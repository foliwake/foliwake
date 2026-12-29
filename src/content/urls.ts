// Link URL safety (§5.1).

import { normalizeUri } from 'micromark-util-sanitize-uri';
import { ALLOWED_LINK_SCHEMES } from '@foliwake/release-formats/constants';
import { linkPathname } from './paths.js';

// eslint-disable-next-line no-control-regex
const ASCII_WHITESPACE_AND_CONTROL = /[\u0000- \u007f]/g;
// The lookbehind: a long run of blanks inside the URL is not retried from each of its characters.
// eslint-disable-next-line no-control-regex
const EDGE_C0_AND_SPACE = /^[\u0000- ]+|(?<![\u0000- ])[\u0000- ]+$/g;

/** Result of checkLinkUrl. `pathname` is set for path-absolute links. */
export type LinkCheck =
  { ok: true; href: string; pathname: string | null } | { ok: false; message: string; fix: string };

/** A name of the media catalog where none is read: lesson text, or a scheme in other letters (media-catalog.md §6). */
function assetLink(url: string): LinkCheck {
  return {
    ok: false,
    message: `The link ${JSON.stringify(url)} names an item of the media catalog, and a link cannot do that here.`,
    fix: 'Write `[text](asset:<path>)`, in lower case, in the text of the page or in a text or list field of a block.',
  };
}

// What decides the scheme: every ASCII whitespace/control character removed;
// backslashes count as slashes, as browsers treat them in http(s) URLs.
const probeOf = (url: string): string => url.replace(ASCII_WHITESPACE_AND_CONTROL, '').replace(/\\/g, '/');

const schemeIn = (probe: string): string | null => /^([^:/?#]*):/.exec(probe)?.[1] ?? null;

/** Whether an address has the scheme of the media catalog, in letters of any case. */
const hasAssetScheme = (url: string): boolean => schemeIn(probeOf(url))?.toLowerCase() === 'asset';

/**
 * What a diagnostic about an address is given (DiagnosticInput `asset`): nothing when it names no item. Trimmed as
 * `isAssetReference` (page-assets.ts) does, so that an address whose item is looked up is always told with its name.
 */
export function aboutAsset(url: string): { asset?: string } {
  const address = url.trim();
  return hasAssetScheme(address) ? { asset: address } : {};
}

/**
 * Checks a Markdown link destination. `url` is the destination after the
 * parser decoded character references and escapes.
 *
 * @returns {{ok: true, href: string, pathname: string|null} | {ok: false, message: string, fix: string}}
 *   `pathname` is set for path-absolute links (used for CONTENT_LINK_UNKNOWN_PATH).
 */
export function checkLinkUrl(url: string): LinkCheck {
  // What a browser would use: tab/LF/CR removed anywhere, C0 and space trimmed.
  const emitted = url.replace(/[\t\n\r]/g, '').replace(EDGE_C0_AND_SPACE, '');
  const probe = probeOf(url);

  if (probe.startsWith('//')) {
    return {
      ok: false,
      message: `Protocol-relative link ${JSON.stringify(url)} is not allowed.`,
      fix: `Write the scheme explicitly: \`https:${probe}\`.`,
    };
  }

  const written = schemeIn(probe);
  if (written === null) {
    return { ok: true, href: normalizeUri(emitted), pathname: probe.startsWith('/') ? linkPathname(emitted) : null };
  }

  const scheme = written.toLowerCase();
  if (scheme === 'asset') return assetLink(url);
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme) || !ALLOWED_LINK_SCHEMES.includes(scheme)) {
    return {
      ok: false,
      message: `Link scheme "${written}:" is not allowed.`,
      fix: `Use a relative path or one of: ${ALLOWED_LINK_SCHEMES.map((s) => `${s}:`).join(', ')}.`,
    };
  }
  if (emitted.slice(0, scheme.length + 1).toLowerCase() !== `${scheme}:`) {
    return {
      ok: false,
      message: `Link scheme in ${JSON.stringify(url)} contains whitespace or control characters.`,
      fix: `Write the scheme without spaces: \`${scheme}:\`.`,
    };
  }
  return { ok: true, href: normalizeUri(`${scheme}:${emitted.slice(scheme.length + 1)}`), pathname: null };
}
