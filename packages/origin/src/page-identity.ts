// The identity of a page, sent on its full HTML page and on its plain body alike: `X-Page-Id` names the
// page, `Content-Language` its authored language when it has one. An app that passes a page through can
// check, on the same response, that it received exactly the page it asked for. Both are functions of the
// entry, which every page ETag already covers, so they add nothing to a validator or a cache key.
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
