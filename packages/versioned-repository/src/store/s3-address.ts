// The address of an S3 bucket, built once for the transport and for the name of the place its objects are at
// (store-place.ts), so the two can never disagree. An endpoint is taken only in a form with one spelling: an http(s)
// origin and, at most, a path of plain segments. A request URL is the bucket's URL, then the key with each segment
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

/** Refuses an endpoint whose request URLs a URL parser or a service could read another way. */
function refuse(endpoint: string, why: string): never {
  throw new TypeError(`createS3Store: endpoint ${JSON.stringify(endpoint)} ${why}`);
}

/** The segments of an endpoint's path, each plain: no empty, `.` or `..` segment, no escape, no space. */
function requirePlainPath(endpoint: string, path: string): void {
  if (path === '') return;
  for (const segment of path.split('/').slice(1)) {
    if (!PLAIN_SEGMENT.test(segment) || segment === '.' || segment === '..') {
      refuse(endpoint, 'has a path segment that is empty, a dot segment, escaped or not plain');
    }
  }
}

/** The path of an endpoint as written, after its authority, without trailing slashes. */
const writtenPath = (text: string): string =>
  text.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/, '').replace(/\/+$/, '');

/**
 * The base every request URL of `endpoint` is built on: its origin (scheme and host in lower case, a default port
 * dropped) and its path without trailing slashes. Refused: anything but http(s), credentials, a query, a fragment,
 * a character a parser would drop or rewrite (spaces, controls, non-ASCII), and a path that is not plain.
 */
export function s3EndpointBase(endpoint: string): string {
  const text = String(endpoint);
  if (/[^\x21-\x7e]/.test(text)) refuse(text, 'has a space, a control or a non-ASCII character');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    refuse(text, 'is no URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') refuse(text, 'is not http(s)');
  if (url.username || url.password) refuse(text, 'carries credentials');
  if (/[?#]/.test(text)) refuse(text, 'has a query or a fragment');
  const path = url.pathname.replace(/\/+$/, '');
  if (writtenPath(text) !== path) refuse(text, 'has a path that a URL parser rewrites (dot segments, say)');
  requirePlainPath(text, path);
  return `${url.origin}${path}`;
}

/** The URL of `bucket` at an endpoint base (one `s3EndpointBase` gave): what each object URL starts with. */
export const s3BucketUrl = (base: string, bucket: string): string => `${base}/${encodeURIComponent(bucket)}`;

/** The addresses of a bucket: the base of its endpoint, its own URL, and the URL of each of its objects. */
export function s3Address(endpoint: string, bucket: string) {
  const base = s3EndpointBase(endpoint);
  const bucketUrl = s3BucketUrl(base, bucket);
  return { base, bucketUrl, objectUrl: (key: string): string => `${bucketUrl}/${encodeKey(key)}` };
}
