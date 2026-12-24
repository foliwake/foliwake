// How the S3 adapter (s3.ts) reads a failure: the error codes of a transport error and its causes, whether they
// prove the request never left this process, a one-line description, and the S3 error code of an answer's body.

import { invalidateStoreCapabilities } from './capability-cache.js';
import { StoreError } from './errors.js';

// Error codes that prove the request never left this process (no write applied).
export const NOT_SENT_CODES = new Set([
  'FOLIWAKE_NOT_DISPATCHED',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_INVALID_URL',
  'TEST_NOT_SENT', // test marker for an injected failure before send
]);

// Caught values are unknown; only these optional fields are read from them.
interface ErrorLike {
  code?: unknown;
  errors?: unknown;
  cause?: unknown;
  name?: unknown;
  message?: unknown;
}
export const asErrorLike = (value: unknown): ErrorLike | null =>
  value !== null && typeof value === 'object' ? (value as ErrorLike) : null;

export function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  let current = asErrorLike(error);
  for (let depth = 0; current && depth < 6; depth += 1) {
    if (current.code) codes.push(String(current.code));
    if (Array.isArray(current.errors))
      for (const inner of current.errors) if (asErrorLike(inner)?.code) codes.push(String(asErrorLike(inner)?.code));
    current = asErrorLike(current.cause);
  }
  return codes;
}

export function describeError(error: unknown): string {
  const codes = errorCodes(error);
  const like = asErrorLike(error);
  const name = like?.name ?? 'Error';
  return codes.length ? `${String(name)} (${codes.join(', ')})` : `${String(name)}: ${String(like?.message ?? error)}`;
}

export function s3ErrorCode(text: string | undefined): string | null {
  const match = /<Code>([^<]+)<\/Code>/.exec(text ?? '');
  return match?.[1] ?? null;
}

/** An answer read whole. */
export interface S3Answer {
  status: number;
  headers: Headers;
  body: Buffer;
}

// Statuses that no branch of the adapter handles.
export function unexpectedAnswer(op: string, key: string, res: S3Answer, write: boolean, identity: string): StoreError {
  const code = s3ErrorCode(res.body.toString('utf8'));
  const detail = `${op} ${key}: HTTP ${res.status}${code ? ` ${code}` : ''}`;
  // The store or its configuration is not what a capability probe saw: the next operation probes again.
  const isMisconfigured = [400, 401, 403, 405, 501].includes(res.status) || code === 'NoSuchBucket';
  if (isMisconfigured) invalidateStoreCapabilities(identity);
  if (res.status === 501) {
    return new StoreError('unsupported', `${detail} (store does not implement this request)`, { status: res.status });
  }
  if (write && (res.status >= 500 || res.status === 409)) {
    return new StoreError('ambiguous', `${detail} (write outcome unknown)`, { status: res.status });
  }
  // 5xx on a read, or a 4xx rejection (auth, bad request, missing bucket):
  // nothing was applied.
  return new StoreError('unavailable', detail, { status: res.status });
}

// An answer's version token: its ETag. A store that sends none breaks the contract (C2/C8): probe again.
export function tokenOfAnswer(res: S3Answer, op: string, key: string, identity: string): string {
  const etag = res.headers.get('etag');
  if (etag === null || etag === '') {
    invalidateStoreCapabilities(identity);
    throw new StoreError('unsupported', `${op} ${key}: store returned no ETag`, { status: res.status });
  }
  return etag;
}
