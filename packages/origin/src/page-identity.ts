// The identity of a page, sent on its full HTML page and on its plain body alike: `X-Page-Id` names the
// page, `Content-Language` its authored language when it has one. An app that passes a page through can
// check, on the same response, that it received exactly the page it asked for. Both are functions of the
// entry, which every page ETag already covers, so they add nothing to a validator or a cache key.
import { isNoindex } from '@foliwake/release-formats/advertised';
import type { ContentEntry } from '@foliwake/versioned-repository/foliwake-records';

/** The entry's authored `lang`, or null when it has none. */
export function authoredLanguage(entry: ContentEntry): string | null {
  const authored = entry.metadata?.lang;
  return typeof authored === 'string' && authored !== '' ? authored : null;
}

/** `X-Page-Id`, and `Content-Language` only when the entry has an authored language. */
export function pageIdentityHeaders(entry: ContentEntry): Record<string, string> {
  const lang = authoredLanguage(entry);
  return {
    'X-Page-Id': entry.page_id,
    ...(lang !== null ? { 'Content-Language': lang } : {}),
  };
}

/**
 * `X-Robots-Tag: noindex` for a page whose `robots` field asks for it: the rule that keeps the page out of the sitemap
 * (`isNoindex`), so the two never disagree.
 */
export function pageRobotsHeaders(entry: ContentEntry): Record<string, string> {
  return isNoindex(entry.metadata?.fields) ? { 'X-Robots-Tag': 'noindex' } : {};
}

/**
 * The part of a page's validator for what the engine adds to its answer on top of the entry and the code: here the
 * header above, later whatever else is worked out for a page when it is answered. The validator says what the answer
 * says. So a copy from an engine that did not add it yet is not confirmed with 304, though the entry is the same;
 * and a page with nothing added has no such part, and keeps its ETag.
 */
export function addedValidator(added: Readonly<Record<string, unknown>>): {
  added?: Readonly<Record<string, unknown>>;
} {
  return Object.keys(added).length === 0 ? {} : { added };
}
