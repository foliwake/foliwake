// Signing one S3 request so that the signature covers exactly the headers that arrive.
//
// Accept-Encoding: identity is asked for on every request: a compressed response can carry a weak ETag
// (W/"…"), and an If-Match with a weak tag never matches, so every CAS would fail with 412 (seen on
// Cloudflare R2 for bodies large enough to be compressed).
//
// On a ranged request it is set after signing, so it is not signed: fetch adds `identity` to every ranged
// request itself (Node's fetch appends it to a value already there, sending `identity, identity`), and a
// signed header that arrives changed fails the signature (403 SignatureDoesNotMatch). Range itself is
// never signed by aws4fetch, so a ranged request signs only what fetch leaves alone.
import { createHash } from 'node:crypto';

import { StoreError } from './errors.js';
import { describeError } from './s3-errors.js';
import { encodeSegments } from './s3-address.js';

/** What signing needs of aws4fetch's client: only s3.ts imports aws4fetch, so it is described here. */
export interface RequestSigner {
  sign(url: string, init: RequestInit): Promise<Request>;
}

export interface RequestParts {
  method: string;
  headers: Record<string, string>;
  body: Uint8Array | undefined;
  signal: AbortSignal;
}

const IDENTITY = 'identity';

const isRanged = (headers: Record<string, string>): boolean =>
  Object.keys(headers).some((name) => name.toLowerCase() === 'range');

function signableHeaders(headers: Record<string, string>, body: Uint8Array | undefined): Record<string, string> {
  const encoding: Record<string, string> = isRanged(headers) ? {} : { 'Accept-Encoding': IDENTITY };
  const signable: Record<string, string> = { ...encoding, ...headers };
  if (body !== undefined) signable['X-Amz-Content-Sha256'] = createHash('sha256').update(body).digest('hex');
  return signable;
}

/** The request, signed, with Accept-Encoding: identity on it (signed only where fetch leaves it alone). */
export async function signS3Request(client: RequestSigner, url: string, parts: RequestParts): Promise<Request> {
  const { method, headers, body, signal } = parts;
  const init: RequestInit = { method, headers: signableHeaders(headers, body), signal };
  if (body !== undefined) init.body = body;
  const request = await client.sign(url, init);
  // Signing is asynchronous: a caller that gave up meanwhile sends nothing (the caller reports it as not sent).
  if (signal?.aborted)
    throw new Error(`aborted before it was sent (${String(signal.reason?.message ?? signal.reason)})`);
  if (isRanged(headers)) request.headers.set('Accept-Encoding', IDENTITY);
  return request;
}

/** A store key as the path of its object's URL: each segment encoded. */
export function encodeKey(key: string): string {
  if (typeof key !== 'string' || key === '' || key.startsWith('/')) {
    throw new TypeError(`Invalid store key: ${JSON.stringify(key)}`);
  }
  return encodeSegments(key);
}

/**
 * The adapter's signer: signs one request, and reports a request that cannot be built (or whose caller gave up while
 * it was signed) as certainly not sent.
 */
export function requestSigner(client: RequestSigner) {
  return async function signedRequest(op: string, key: string, url: string, parts: RequestParts): Promise<Request> {
    try {
      return await signS3Request(client, url, parts);
    } catch (error) {
      const message = `${op} ${key}: could not build request: ${describeError(error)}`;
      throw new StoreError('unavailable', message, { cause: error });
    }
  };
}
