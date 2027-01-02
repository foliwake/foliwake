// Constants and pure helpers of `foliwake dev --remote` (remote-dev.ts): route classification, the
// remote URL, the local-request check and the request/response header sets.

import { BRAND } from '@foliwake/release-formats/brand';
import { BLOCK_CATALOG_PATH } from '@foliwake/release-formats/block-catalog';
import { DATA_FILE_FORMATS } from '@foliwake/release-formats/data-files';
import { unprefixedAssetPath } from '@foliwake/release-formats/delivery-paths';
import { DOWNLOAD_ONLY_EXTENSION } from '@foliwake/release-formats/download-only';
import { isLoopbackHost, MISDIRECTED_TEXT } from '@foliwake/release-formats/hosts';
import { CODE_PREFIXES, decodeSegments, isEngineFile } from './local-code.js';
import type { RemoteTarget } from './remote-config.js';
import { isTemplateAssetPath } from './site-code-routes.js';

export const TAG = `[${BRAND.command}]`;
export const LISTEN_HOST = '127.0.0.1';

/** Content-addressed images of the deployed origin. With REMOTE_FILE_PATTERN the only /media paths fetched. */
export const REMOTE_MEDIA_PATTERN = /^\/media\/[0-9a-f]{64}\.(?:jpg|jpeg|png|gif|webp|avif|svg)$/;
const FILE_EXTENSIONS = [...Object.keys(DATA_FILE_FORMATS), DOWNLOAD_ONLY_EXTENSION].map((ext) => ext.slice(1));
/** Its data files and the files that are only downloaded, passed through as they come (remote-dev-files.ts). */
export const REMOTE_FILE_PATTERN = new RegExp(`^/media/[0-9a-f]{64}\\.(?:${FILE_EXTENSIONS.join('|')})$`);
export const MEDIA_TYPES: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
};
/** Browser cache of proxied media: short, private, not immutable. */
export const REMOTE_MEDIA_CACHE = 'private, max-age=300';
const MAX_PATH_LENGTH = 2048;
const MAX_QUERY_LENGTH = 2048;
export const MAX_PAGE_BYTES = 8 * 1024 * 1024;
export const MAX_MEDIA_BYTES = 32 * 1024 * 1024;
export const DEFAULT_REMOTE_TIMEOUT_MS = 15000;
export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const RELEASE_HEADER_VALUE = /^[a-z]{2}_[0-9a-f]{8,64}$/;

export const DEPLOYED_CODE_TEXT =
  'Deployed code is never loaded in local development: ' +
  'foliwake dev --remote serves local code roots (including editor/) from this checkout.\n';

// ---------- pure helpers (exported for tests) ----------

/** What one request path is served from. */
export type RemoteRoute =
  | { kind: 'code'; prefix: string; rest: string[] }
  | { kind: 'media'; path: string }
  | { kind: 'file'; path: string }
  | { kind: 'deployed-code' }
  | { kind: 'dev'; path: string }
  | { kind: 'page'; path: string }
  | { kind: 'not-found' };

/**
 * An image or another file of the deployed site by its hash; under an asset prefix (`/news/_fw/media/…`) by its default
 * form. Null for any other path.
 */
function assetRoute(rawPath: string): RemoteRoute | null {
  const assetPath = unprefixedAssetPath(rawPath);
  if (REMOTE_MEDIA_PATTERN.test(assetPath)) return { kind: 'media', path: assetPath };
  return REMOTE_FILE_PATTERN.test(assetPath) ? { kind: 'file', path: assetPath } : null;
}

/** Classifies a raw request path (without the query). Unsafe paths are `not-found` and never reach the remote site. */
export function classifyRemoteRoute(rawPath: string): RemoteRoute {
  if (!rawPath.startsWith('/') || rawPath.length > MAX_PATH_LENGTH) return { kind: 'not-found' };
  let segments: string[];
  try {
    segments = decodeSegments(rawPath);
  } catch {
    return { kind: 'not-found' };
  }
  const [first, ...rest] = segments;
  if (CODE_PREFIXES.includes(first) || isEngineFile(segments)) return { kind: 'code', prefix: first, rest };
  if (first === 'media') return assetRoute(rawPath) ?? { kind: 'not-found' };
  if (first === 'code') return { kind: 'deployed-code' };
  if (first === '_dev' || rawPath === BLOCK_CATALOG_PATH || rawPath.startsWith(`${BLOCK_CATALOG_PATH}/`))
    return { kind: 'dev', path: rawPath };
  // `//host` (an empty first segment) and empty inner segments are never forwarded.
  if (segments.slice(0, -1).some((s) => s === '')) return { kind: 'not-found' };
  if (segments.some((s) => s.startsWith('.'))) return { kind: 'not-found' };
  if (/[\u0000-\u0020\u007f]/.test(rawPath)) return { kind: 'not-found' };
  // A template's file is served from the working directory (serveSiteCode), whatever its folders are called.
  const page: RemoteRoute = { kind: 'page', path: rawPath };
  return isTemplateAssetPath(segments) ? page : (assetRoute(rawPath) ?? page);
}

/** The remote URL of a page or media path: always on `origin`, or null. */
export function remoteUrl(origin: string, rawPath: string, query: string): URL | null {
  if (query.length > MAX_QUERY_LENGTH || /[\u0000-\u0020\u007f#]/.test(query)) return null;
  let url: URL;
  try {
    url = new URL(rawPath + (query ? `?${query}` : ''), origin);
  } catch {
    return null;
  }
  return url.origin === origin ? url : null;
}

// Host header: a loopback name with an explicit port.
function hostPort(hostHeader: string): number | null {
  const match = /^(?:\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(hostHeader.trim());
  return match ? Number(match[1]) : null;
}

export type LocalRequestCheck = { ok: true } | { ok: false; status: 403 | 421; message: string };

/**
 * The browser request may reach this listener only from itself: Host must be a
 * loopback name with the listening port (DNS rebinding), and an Origin header,
 * when present, must be this listener's own origin.
 */
export function checkLocalRequest(
  headers: { host?: string | undefined; origin?: string | undefined },
  port: number,
): LocalRequestCheck {
  const host = headers.host;
  if (!isLoopbackHost(host) || hostPort(host ?? '') !== port) {
    return { ok: false, status: 421, message: `${MISDIRECTED_TEXT.trimEnd()} Use http://127.0.0.1:${port}/.\n` };
  }
  const origin = headers.origin;
  if (origin !== undefined && origin.toLowerCase() !== `http://${(host ?? '').trim().toLowerCase()}`) {
    return { ok: false, status: 403, message: 'Requests from other origins are refused by foliwake dev --remote.\n' };
  }
  return { ok: true };
}

const ACCEPT_LANGUAGE = /^[A-Za-z0-9*,;=. -]{1,256}$/;

/** What is asked of the remote site. */
export type RemoteKind = 'page' | 'media' | 'file';

const ACCEPT: Readonly<Record<RemoteKind, string>> = {
  page: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
  media: 'image/avif,image/webp,image/*;q=0.8',
  file: '*/*',
};

/**
 * The complete set of headers sent to the remote site: fixed values, a
 * validated Accept-Language and the configured Authorization. Nothing else
 * from the browser request is forwarded (no cookies, no browser credentials),
 * but for the range of a file (remote-dev-files.ts).
 */
export function remoteRequestHeaders({
  kind,
  acceptLanguage,
  authorization,
}: {
  kind: RemoteKind;
  acceptLanguage?: string | string[] | undefined;
  authorization: string | null;
}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: ACCEPT[kind],
    'User-Agent': 'foliwake-dev',
  };
  if (kind === 'page') headers['Cache-Control'] = 'no-cache';
  if (typeof acceptLanguage === 'string' && ACCEPT_LANGUAGE.test(acceptLanguage))
    headers['Accept-Language'] = acceptLanguage;
  if (authorization) headers.Authorization = authorization;
  return headers;
}

/**
 * The only remote response headers passed to the browser: the release IDs of
 * the deployed site (validated). Set-Cookie, WWW-Authenticate, caching,
 * hop-by-hop and every other header are dropped.
 */
export function pickRemoteHeaders(headers: Headers): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of ['X-Preview-Release', 'X-Code-Release'] as const) {
    const value = headers.get(name);
    if (value && RELEASE_HEADER_VALUE.test(value)) picked[name] = value;
  }
  return picked;
}

/** What to check when the remote site refuses the credentials (or needs some): the hint of every 401/403. */
export function authHintOf(target: RemoteTarget): string {
  return target.auth
    ? `check ${target.auth.passwordEnv} (the password of user "${target.auth.username}"; set in the environment, never in a file in Git)`
    : target.from === '--remote-url'
      ? 'the site needs credentials, but none are configured: add --remote-auth-user <name> --remote-auth-env <NAME>'
      : `the site needs credentials, but ${target.from} configures none: add "auth": {"type": "basic", "username": …, "passwordEnv": …}`;
}
