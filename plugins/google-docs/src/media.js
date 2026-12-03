// Image bytes of a Google document: fetched from the image's short-lived
// `contentUri` through the approved fetch, typed by their leading bytes (the
// engine's raster types only), retained in the scan, never re-encoded. The
// contentUri is a capability URL ("tagged with the account of the requester"):
// it is fetched without the Authorization header, only from Google's image hosts,
// and never written to a result, diagnostic, log line, handle or Markdown.
import { createHash } from 'node:crypto';

import { SourceFailure, approvedFetch, reportThrottling } from './http.js';

/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */

// The hosts an image `contentUri` may be fetched from. Google's reference documents the URI as a short-lived
// capability ("tagged with the account of the requester") but not its host:
// https://developers.google.com/workspace/docs/api/reference/rest/v1/documents#imageproperties
// Observed hosts:
// - lh3.googleusercontent.com, lh7-rt.googleusercontent.com (Google's user-content domain): any subdomain,
//   matched as a dot-anchored suffix, so `googleusercontent.com.evil.example` and `evilgoogleusercontent.com`
//   are refused;
// - docs.google.com (every image of the lessons uploaded by `foliwake drive to-docs`, read
//   by a service account): this exact host only, never its subdomains. Its answer must be an image
//   (Content-Type image/*), and its only accepted redirect is one to the user-content domain above.
// A refused URL names its host and first path segment (never the rest of the path or the query) in the failure,
// so a new Google host shows up in the sync result and is added here deliberately.
const USER_CONTENT_SUFFIXES = Object.freeze(['.googleusercontent.com']);
const DOCS_HOST = 'docs.google.com';
// Where Google sends a reader who has no access to a docs.google.com image.
const SIGN_IN_HOST = 'accounts.google.com';
// A refused hostname is shown at most this long (a hostname is not a capability; its path and query are).
const SHOWN_HOST_MAX = 100;
// A first path segment is shown only when it is a folder (more of the path follows) with a short, plain name
// (`docs-images-rt`): never a file name or a long token, which may be the capability itself.
const SHOWN_SEGMENT = /^[A-Za-z0-9_-]{1,32}$/;
const REDIRECT_STATUSES = Object.freeze([301, 302, 303, 307, 308]);
const REINSERT_FIX = 'Re-insert the image (Insert → Image → Upload from computer).';
const NO_ACCESS_FIX = "Share the document (or its Drive folder) with this source's Google account — for a service " +
  'account its e-mail address, as Viewer — then sync again.';

/**
 * Media type and file extension from the image's leading bytes, or null.
 * @param {Uint8Array} bytes
 * @returns {{ mediaType: string, extension: string } | null}
 */
export function sniffImage(bytes) {
  const b = (/** @type {number} */ i) => bytes[i] ?? -1;
  const ascii = (/** @type {number} */ from, /** @type {number} */ to) => String.fromCharCode(...bytes.subarray(from, to));
  if (bytes.length >= 8 && b(0) === 0x89 && ascii(1, 4) === 'PNG' && b(4) === 0x0d && b(5) === 0x0a && b(6) === 0x1a && b(7) === 0x0a) return { mediaType: 'image/png', extension: 'png' };
  if (bytes.length >= 3 && b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return { mediaType: 'image/jpeg', extension: 'jpg' };
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return { mediaType: 'image/gif', extension: 'gif' };
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mediaType: 'image/webp', extension: 'webp' };
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp' && ['avif', 'avis'].includes(ascii(8, 12))) return { mediaType: 'image/avif', extension: 'avif' };
  return null;
}

/** Whether `hostname` is on Google's user-content image domain. @param {string} hostname */
const isUserContentHost = (hostname) => USER_CONTENT_SUFFIXES.some((suffix) => hostname.endsWith(suffix));

/** Whether `hostname` may serve a document image. @param {string} hostname */
const isImageHost = (hostname) => hostname === DOCS_HOST || isUserContentHost(hostname);

/**
 * The host and first path segment of a refused URL: `host X` or `host X, path /segment/`.
 * @param {URL} url
 */
function shownLocation(url) {
  const host = `host ${url.hostname.slice(0, SHOWN_HOST_MAX)}`;
  const [, segment = '', ...rest] = url.pathname.split('/');
  if (rest.length === 0) return host;
  return SHOWN_SEGMENT.test(segment) ? `${host}, path /${segment}/` : `${host}, path /…`;
}

/**
 * Why `uri` is not fetched, or null when it is: an https URL without credentials or port on a host that
 * `isHost` accepts. The reason names the scheme, the port, or the host and first path segment at most, never
 * the rest of the path or the query (where the capability lives).
 * @param {string} uri
 * @param {(hostname: string) => boolean} isHost
 * @returns {string | null}
 */
function locationProblem(uri, isHost) {
  let url;
  try {
    url = new URL(uri);
  } catch {
    return 'its address is not a URL';
  }
  if (url.protocol !== 'https:') return `its address uses ${url.protocol.slice(0, 20)} (only https is fetched)`;
  if (url.username !== '' || url.password !== '') return 'its address carries credentials';
  if (url.port !== '') return `its address names port ${url.port}`;
  if (!isHost(url.hostname)) return `it is on ${shownLocation(url)}`;
  return null;
}

/**
 * Why an image `contentUri` is not fetched, or null when it is (see the host list above).
 * @param {string} uri
 * @returns {string | null}
 */
export function imageUriProblem(uri) {
  return locationProblem(uri, isImageHost);
}

/** Whether `uri` is an https URL on one of Google's image hosts. @param {string} uri */
export function isGoogleImageUri(uri) {
  return imageUriProblem(uri) === null;
}

/** A stable short name for an inline object of a page. @param {string} nativeId @param {string} objectId */
export function mediaBaseName(nativeId, objectId) {
  return createHash('sha256').update(`${nativeId}\u0000${objectId}`).digest('hex').slice(0, 20);
}

/**
 * Fetches one image. Failures carry no URL.
 * @param {OperationContext} op
 * @param {string} contentUri
 * @returns {Promise<{ bytes: Uint8Array, mediaType: string, extension: string }>}
 */
export async function fetchImage(op, contentUri) {
  const problem = imageUriProblem(contentUri);
  if (problem !== null) {
    const message = `an image is served from an unexpected location (${problem}); only Google image URLs are fetched`;
    throw new SourceFailure('SOURCE_UNSUPPORTED', message, { retryable: false, fix: REINSERT_FIX });
  }
  const { response, fromDocsHost } = await download(op, contentUri);
  if (response.status === 404 || response.status === 403 || response.status === 410) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', `an image of the document could not be downloaded (HTTP ${response.status}); its link may have expired or the document's sharing changed`, { retryable: true, fix: 'Sync again; if it persists, re-insert the image.' });
  }
  // Throttling of the image host (no credential: the engine accounts it as anonymous, google-content family).
  if (response.status === 429) throw new SourceFailure('SOURCE_RATE_LIMITED', 'Google rate-limited an image download (HTTP 429)', { retryable: true, retryAfterMs: reportThrottling(op, response) });
  if (response.status !== 200) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', `an image of the document could not be downloaded (HTTP ${response.status})`, { retryable: response.status >= 500 });
  }
  if (fromDocsHost) await requireImageType(response);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > op.limits.maxMediaBytes) {
    await response.body?.cancel().catch(() => {});
    throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `an image has ${declared} bytes (limit ${op.limits.maxMediaBytes})`, { retryable: false, fix: 'Insert a smaller image.' });
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > op.limits.maxMediaBytes) throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', `an image has ${bytes.byteLength} bytes (limit ${op.limits.maxMediaBytes})`, { retryable: false, fix: 'Insert a smaller image.' });
  if (bytes.byteLength === 0) throw new SourceFailure('SOURCE_UNAVAILABLE', 'an image download returned no bytes', { retryable: true });
  const type = sniffImage(bytes);
  if (!type) throw new SourceFailure('CONTENT_IMAGE_TYPE', 'an image is not a JPEG, PNG, GIF, WebP or AVIF file', { retryable: false, fix: 'Insert the image as JPEG or PNG.' });
  return { bytes, ...type };
}

/**
 * The response for an image URL, and whether docs.google.com itself gave it. A docs.google.com URL is
 * requested without following redirects: its only accepted redirect is one to the user-content domain, which
 * is then requested on its own (every engine check applies to it again).
 * @param {OperationContext} op
 * @param {string} contentUri
 * @returns {Promise<{ response: Response, fromDocsHost: boolean }>}
 */
async function download(op, contentUri) {
  const init = { method: /** @type {const} */ ('GET'), headers: { accept: 'image/*' } };
  if (new URL(contentUri).hostname !== DOCS_HOST) {
    return { response: await approvedFetch(op, contentUri, init, 'image download'), fromDocsHost: false };
  }
  const manual = { ...init, redirect: /** @type {const} */ ('manual') };
  const first = await approvedFetch(op, contentUri, manual, 'image download');
  const location = first.headers.get('location');
  if (!REDIRECT_STATUSES.includes(first.status) || location === null) return { response: first, fromDocsHost: true };
  await first.body?.cancel().catch(() => {});
  const target = redirectTarget(location, contentUri);
  return { response: await approvedFetch(op, target, init, 'image download'), fromDocsHost: false };
}

/**
 * The checked target of a docs.google.com image redirect: an https URL on the user-content domain.
 * @param {string} location
 * @param {string} from
 * @returns {string}
 */
function redirectTarget(location, from) {
  let target;
  try {
    target = new URL(location, from).href;
  } catch {
    target = location;
  }
  const problem = locationProblem(target, isUserContentHost);
  if (problem === null) return target;
  if (URL.canParse(target) && new URL(target).hostname === SIGN_IN_HOST) throw noAccess('a Google sign-in page');
  const message = `an image on ${DOCS_HOST} redirects to an unexpected location (${problem}); ` +
    'only Google image URLs are fetched';
  throw new SourceFailure('SOURCE_UNSUPPORTED', message, { retryable: false, fix: REINSERT_FIX });
}

/**
 * Refuses a docs.google.com answer that is not an image (a sign-in or error page instead of the image).
 * @param {Response} response
 */
async function requireImageType(response) {
  const [type = ''] = (response.headers.get('content-type') ?? '').split(';');
  const mediaType = type.trim().toLowerCase();
  if (mediaType.startsWith('image/')) return;
  await response.body?.cancel().catch(() => {});
  throw noAccess(mediaType === '' ? 'a page without a content type' : `a ${mediaType.slice(0, 40)} page`);
}

/** The failure for an image Google did not give this source's account. @param {string} answer */
function noAccess(answer) {
  const message = "an image of the document could not be read as this source's Google account: " +
    `${DOCS_HOST} answered with ${answer} instead of the image`;
  return new SourceFailure('SOURCE_FORBIDDEN', message, { retryable: false, fix: NO_ACCESS_FIX });
}
