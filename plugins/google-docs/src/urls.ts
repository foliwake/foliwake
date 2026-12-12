// Temporary access URLs: capability URLs that grant access to whoever holds them, such as Google's image
// `contentUri` or any signed URL. Plugin rule: such a URL never reaches page Markdown, media names, handles,
// origins, LocationMaps, diagnostics, item titles, logs or exception messages (see isTemporaryAccessUrl).

const TEMPORARY_HOST = /(^|\.)googleusercontent\.com$/i;
// Query parameters that carry a credential or signature.
const SIGNING_PARAM_NAMES = [
  'access_token',
  'token',
  'key',
  'sig',
  'signature',
  'x-goog-signature',
  'x-goog-credential',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
];
const SIGNING_PARAMS = new RegExp(`^(${SIGNING_PARAM_NAMES.join('|')})$`, 'i');
const URL_IN_TEXT = /\b(?:https?:)?\/\/[^\s<>"'`)\]]+/gi;
// A run of URL characters that names Google's user-content host anywhere in it. The lookbehind starts a run
// only where it starts: without it the engine retries a long run (100 000 letters of a quoted table cell)
// from each of its characters, quadratic. Same matches.
const USER_CONTENT_RUN = /(?<![^\s<>"'`])[^\s<>"'`]*googleusercontent\.com[^\s<>"'`]*/gi;

/**
 * Whether `url` is a temporary access URL (capability or signed URL), such as Google's image `contentUri`
 * (lh*.googleusercontent.com, valid ~30 minutes, "tagged with the account of the requester"). Images are
 * downloaded and referred to by an opaque internal handle afterwards. Normal Google Docs/Drive links
 * (docs.google.com/document/d/<id>) are not temporary access URLs: opening them still requires the reader's
 * own access.
 */
export function isTemporaryAccessUrl(url: string): boolean {
  let parsed;
  try {
    parsed = new URL(url, 'https://invalid.invalid/');
  } catch {
    return /googleusercontent\.com/i.test(url);
  }
  if (TEMPORARY_HOST.test(parsed.hostname)) return true;
  for (const name of parsed.searchParams.keys()) {
    if (SIGNING_PARAMS.test(name)) return true;
  }
  return false;
}

/** Whether `text` contains a temporary access URL (or Google's user-content host at all). */
export function containsTemporaryAccessUrl(text: string): boolean {
  if (/googleusercontent\.com/i.test(text)) return true;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    if (isTemporaryAccessUrl(match[0])) return true;
  }
  return false;
}

/** `text` with every temporary access URL replaced by a placeholder. */
export function redactTemporaryUrls(text: string): string {
  return text
    .replace(URL_IN_TEXT, (url) => (isTemporaryAccessUrl(url) ? '[temporary URL removed]' : url))
    .replace(USER_CONTENT_RUN, '[temporary URL removed]');
}
