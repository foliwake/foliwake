// The address of an S3 bucket, built once for the transport and for the name of the place its objects are at
// (store-place.ts), so the two can never disagree. An endpoint is taken only in a form with one spelling: an http(s)
// origin and, at most, a path of plain segments (s3EndpointProblem, which site settings use too); a bucket that is a
// dot segment is refused. A request URL is the bucket's URL, then the key with each segment
// percent-encoded (encodeKey): a `/` encoded inside a segment is not a segment break.

/** The characters of a path segment that every URL parser and S3 service reads as themselves. */
const PLAIN_SEGMENT = /^[A-Za-z0-9\-._~!$&'()*+,;=:@]+$/;

/** A path of store keys as a request URL carries it: each segment percent-encoded. */
export const encodeSegments = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/** A store key as the path of its object's URL: each segment encoded. */
export function encodeKey(key: string): string {
  if (typeof key !== 'string' || key === '' || key.startsWith('/')) {
    throw new TypeError(`Invalid store key: ${JSON.stringify(key)}`);
  }
  return encodeSegments(key);
}

/** Why a path has another reading: a segment that is empty, a dot segment, or not plain; null when it has none. */
function pathProblem(path: string): string | null {
  if (path === '') return null;
  const plain = (segment: string) => PLAIN_SEGMENT.test(segment) && segment !== '.' && segment !== '..';
  if (path.split('/').slice(1).every(plain)) return null;
  return 'has a path segment that is empty, a dot segment or not plain';
}

/** The path of an endpoint as written, after its authority, without trailing slashes. */
const writtenPath = (text: string): string =>
  text.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/, '').replace(/\/+$/, '');

/** The endpoint parsed, or null when it is no URL. */
function parsed(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/** Why the parsed endpoint is no plain http(s) URL: its scheme, credentials, a query or a fragment. */
function urlProblem(text: string, url: URL): string | null {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'is not http(s)';
  if (url.username || url.password) return 'carries credentials';
  if (/[?#]/.test(text)) return 'has a query or a fragment';
  const path = url.pathname.replace(/\/+$/, '');
  if (writtenPath(text) !== path) return 'has a path that a URL parser rewrites (dot segments, say)';
  return pathProblem(path);
}

/**
 * The one rule of S3 endpoints, for the adapter and for a site's storage settings alike: why `endpoint` has more than
 * one reading, or null when it has one. Refused: anything but http(s), credentials, a query, a fragment, a character
 * a parser would drop or rewrite (spaces, controls, non-ASCII), a percent escape anywhere, and a path that is not
 * plain or that a parser rewrites.
 */
export function s3EndpointProblem(endpoint: string): string | null {
  const text = String(endpoint);
  if (/[^\x21-\x7e]/.test(text)) return 'has a space, a control or a non-ASCII character';
  if (text.includes('%')) return 'has a percent escape';
  const url = parsed(text);
  return url === null ? 'is no URL' : urlProblem(text, url);
}

/**
 * The base every request URL of `endpoint` is built on: its origin (scheme and host in lower case, a default port
 * dropped) and its path without trailing slashes. An endpoint with more than one reading is refused.
 */
export function s3EndpointBase(endpoint: string): string {
  const problem = s3EndpointProblem(endpoint);
  if (problem !== null) throw new TypeError(`createS3Store: endpoint ${JSON.stringify(endpoint)} ${problem}`);
  const url = new URL(String(endpoint));
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** Refuses a bucket name a URL parser would read as a dot segment: its objects would be another bucket's. */
function requireBucketSegment(bucket: string): void {
  if (bucket === '' || bucket === '.' || bucket === '..') {
    throw new TypeError(`createS3Store: bucket ${JSON.stringify(bucket)} is no path segment of its own`);
  }
}

/** The URL of `bucket` at an endpoint base (one `s3EndpointBase` gave): what each object URL starts with. */
export function s3BucketUrl(base: string, bucket: string): string {
  requireBucketSegment(bucket);
  return `${base}/${encodeURIComponent(bucket)}`;
}

/** The addresses of a bucket: the base of its endpoint, its own URL, and the URL of each of its objects. */
export function s3Address(endpoint: string, bucket: string) {
  const base = s3EndpointBase(endpoint);
  const bucketUrl = s3BucketUrl(base, bucket);
  return { base, bucketUrl, objectUrl: (key: string): string => `${bucketUrl}/${encodeKey(key)}` };
}
