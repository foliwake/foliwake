// `sites[i].storage` rules: an S3-compatible endpoint, or a local folder (`file:///…`).
//
// A `file:` endpoint is the engine's filesystem store (packages/versioned-repository
// store/filesystem.ts): the "bucket" is a folder under the endpoint's path, created by
// `ensureBucket({create: true})` like an S3 bucket. It needs no credentials. It is the
// default storage of the one-command Docker image (/data/storage) and of a single-machine
// installation; it is not shared storage (no NFS/SMB) and proves nothing about S3.
import { fileURLToPath } from 'node:url';

import { isLoopbackHost } from '@foliwake/release-formats/hosts';
import { s3EndpointProblem } from '@foliwake/versioned-repository/store';

const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const STORAGE_KEYS = ['endpoint', 'bucket', 'region', 'accessKeyEnv', 'secretKeyEnv'];

/** Whether an endpoint names a local folder (the filesystem store) rather than an S3 service. */
export function isFileEndpoint(endpoint: string): boolean {
  return /^file:/i.test(endpoint);
}

/** The folder a `file:` endpoint and bucket name: `<endpoint path>/<bucket>`. */
export function fileBucketRoot(endpoint: string, bucket: string): string {
  return `${fileURLToPath(endpoint).replace(/\/+$/, '')}/${bucket}`;
}

// "http://127.0.0.1:8333/" and "HTTP://127.0.0.1:8333" are the same endpoint; a `file:` endpoint is its path.
export function normalizeEndpoint(endpoint: string): string {
  const url = new URL(endpoint);
  if (url.protocol === 'file:') return `file://${url.pathname.replace(/\/+$/, '')}`;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return `${url.protocol}//${url.hostname.toLowerCase()}:${port}`;
}

export function storageTarget(store: { endpoint: string; bucket: string }): string {
  return `${normalizeEndpoint(store.endpoint)}/${store.bucket}`;
}

/**
 * What an http(s) endpoint of a site may be: one the S3 adapter takes (s3EndpointProblem, the same rule), with no
 * path at all.
 */
const HTTP_ENDPOINT_RULE = 'an http(s) URL without credentials, path, query, escapes or spaces';

/** Whether an endpoint is its origin alone (a site's bucket is never in its path). */
const originOnly = (url: URL): boolean => url.pathname === '/' || url.pathname === '';

/** Problems of one `storage` object (already known to be an object), each prefixed with `where`. */
export function storageProblems(storage: Record<string, unknown>, where: string): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(storage)) if (!STORAGE_KEYS.includes(key)) problems.push(`${where}: unknown key "storage.${key}"`);
  const local = typeof storage.endpoint === 'string' && isFileEndpoint(storage.endpoint);
  try {
    // String(): the URL constructor converts its argument the same way.
    const url = new URL(String(storage.endpoint));
    if (local) {
      if (url.host || !url.pathname.startsWith('/') || url.pathname === '/' || url.search || url.hash) throw new Error();
    } else if (s3EndpointProblem(String(storage.endpoint)) !== null || !originOnly(url)) throw new Error();
  } catch {
    problems.push(
      local
        ? `${where}: a local "storage.endpoint" must be an absolute folder URL such as file:///data/storage`
        : `${where}: "storage.endpoint" must be ${HTTP_ENDPOINT_RULE}, or a local folder (file:///…)`,
    );
  }
  if (typeof storage.bucket !== 'string' || !BUCKET.test(storage.bucket)) problems.push(`${where}: "storage.bucket" is not a valid bucket name`);
  if (local && (storage.accessKeyEnv !== undefined || storage.secretKeyEnv !== undefined)) {
    problems.push(`${where}: a local folder (file:) needs no "storage.accessKeyEnv" or "storage.secretKeyEnv"`);
  }
  // Both or neither: a half-declared pair would mix this site's key with
  // global or default credentials.
  if ((storage.accessKeyEnv === undefined) !== (storage.secretKeyEnv === undefined)) {
    problems.push(`${where}: declare both "storage.accessKeyEnv" and "storage.secretKeyEnv", or neither`);
  }
  return [...problems, ...unnamedKeyProblems(storage, where)];
}

/** The `host[:port]` of an http(s) endpoint, or null for a local folder or a value that is no URL. */
function httpEndpointHost(endpoint: unknown): string | null {
  if (typeof endpoint !== 'string' || isFileEndpoint(endpoint)) return null;
  try {
    return new URL(endpoint).host;
  } catch {
    return null;
  }
}

/**
 * Without key variables a site gets FOLIWAKE_S3_* or the local test keys: only an endpoint on this
 * computer may receive them. Any other endpoint names its own variables.
 */
function unnamedKeyProblems(storage: Record<string, unknown>, where: string): string[] {
  if (storage.accessKeyEnv !== undefined || storage.secretKeyEnv !== undefined) return [];
  const host = httpEndpointHost(storage.endpoint);
  if (host === null || isLoopbackHost(host)) return [];
  return [
    `${where}: "storage.endpoint" ${host} is not on this computer: name its key variables with ` +
      '"storage.accessKeyEnv" and "storage.secretKeyEnv". The local test keys and FOLIWAKE_S3_* ' +
      'are sent only to a loopback endpoint (127.0.0.1, localhost, [::1])',
  ];
}
