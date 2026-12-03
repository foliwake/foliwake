// Checks approvedFetch (approved-fetch.ts) applies to a plugin's request before it is sent: the redirect mode
// it asked for, and whether the request carries a credential (then it never follows a redirect).
import type { FetchInit } from './plugin-api.js';

/** A request approvedFetch will not send; its message never carries the URL, headers or body. */
export class FetchRefused extends Error {}

const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie'];
const SHORTEST_SECRET = 3;

/** How a 3xx answer is handled: followed under approvedFetch's rules (default) or returned as is ('manual'). */
export function redirectModeOf(init: FetchInit): 'follow' | 'manual' {
  const mode = init.redirect ?? 'follow';
  if (mode !== 'follow' && mode !== 'manual') throw new FetchRefused("fetch refused: redirect must be 'follow' or 'manual'");
  return mode;
}

/**
 * Whether the request carries a credential: an Authorization, Proxy-Authorization or Cookie header, or one of
 * the operation's secret values in its URL, a header value or its body.
 */
export function carriesCredentials(
  headers: Record<string, string>,
  body: Uint8Array | null,
  href: string,
  secrets: readonly string[],
): boolean {
  if (CREDENTIAL_HEADERS.some((name) => name in headers)) return true;
  const bodyText = body ? Buffer.from(body).toString('utf8') : '';
  const values = Object.values(headers);
  return secrets.some(
    (secret) =>
      secret.length >= SHORTEST_SECRET &&
      (bodyText.includes(secret) || href.includes(secret) || values.some((value) => value.includes(secret))),
  );
}
