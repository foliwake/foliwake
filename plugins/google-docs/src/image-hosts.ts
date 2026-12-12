// The hosts an image `contentUri` may be fetched from, and why a URL is refused: an https URL without
// credentials or port on Google's user-content domain or docs.google.com. A refused URL is named by its host
// and first path segment at most, never the rest of the path or the query (where the capability lives).

/**
 * The hosts an image `contentUri` may be fetched from. Google's reference documents the URI as a short-lived
 * capability ("tagged with the account of the requester") but not its host:
 * https://developers.google.com/workspace/docs/api/reference/rest/v1/documents#imageproperties
 * Observed hosts:
 * - lh3.googleusercontent.com, lh7-rt.googleusercontent.com (Google's user-content domain): any subdomain,
 *   matched as a dot-anchored suffix, so `googleusercontent.com.evil.example` and `evilgoogleusercontent.com`
 *   are refused;
 * - docs.google.com (every image of the lessons uploaded by `foliwake drive to-docs`, read
 *   by a service account): this exact host only, never its subdomains. Its answer must be an image
 *   (Content-Type image/*), and its only accepted redirect is one to the user-content domain above.
 * A refused URL names its host and first path segment (never the rest of the path or the query) in the failure,
 * so a new Google host shows up in the sync result and is added here deliberately.
 */
const USER_CONTENT_SUFFIXES = Object.freeze(['.googleusercontent.com']);
export const DOCS_HOST = 'docs.google.com';
// A refused hostname is shown at most this long (a hostname is not a capability; its path and query are).
const SHOWN_HOST_MAX = 100;
// A first path segment is shown only when it is a folder (more of the path follows) with a short, plain name
// (`docs-images-rt`): never a file name or a long token, which may be the capability itself.
const SHOWN_SEGMENT = /^[A-Za-z0-9_-]{1,32}$/;

/** Whether `hostname` is on Google's user-content image domain. */
export const isUserContentHost = (hostname: string): boolean =>
  USER_CONTENT_SUFFIXES.some((suffix) => hostname.endsWith(suffix));

/** Whether `hostname` may serve a document image. */
export const isImageHost = (hostname: string): boolean => hostname === DOCS_HOST || isUserContentHost(hostname);

/** The host and first path segment of a refused URL: `host X` or `host X, path /segment/`. */
function shownLocation(url: URL): string {
  const host = `host ${url.hostname.slice(0, SHOWN_HOST_MAX)}`;
  const [, segment = '', ...rest] = url.pathname.split('/');
  if (rest.length === 0) return host;
  return SHOWN_SEGMENT.test(segment) ? `${host}, path /${segment}/` : `${host}, path /…`;
}

/**
 * Why `uri` is not fetched, or null when it is: an https URL without credentials or port on a host that
 * `isHost` accepts. The reason names the scheme, the port, or the host and first path segment at most, never
 * the rest of the path or the query (where the capability lives).
 */
export function locationProblem(uri: string, isHost: (hostname: string) => boolean): string | null {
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
