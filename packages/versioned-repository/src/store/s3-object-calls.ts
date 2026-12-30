// The S3 adapter's whole-object calls (s3.ts): get, create-only put (If-None-Match: *) and conditional put (If-Match),
// each sent through the adapter's throttled request with the caller's deadline (StoreCallOptions, s3-deadline.ts). A
// 404 that names a missing bucket is a misconfiguration, never "the key is absent".
import { createHash } from 'node:crypto';

import type { StoreError } from './errors.js';
import { s3ErrorCode } from './s3-errors.js';
import type { GetResult, PutCreateOnlyResult, PutIfMatchResult, StoreCallOptions, StoreToken } from './types.js';

/** An answer read whole (s3.ts send). */
interface BufferedAnswer {
  status: number;
  headers: Headers;
  body: Buffer;
}

interface CallOptions {
  method: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  write: boolean;
  deadline?: AbortSignal | undefined;
}

export interface ObjectCallContext {
  /** One request through the throttled sender, its answer read whole (s3.ts sendThrottled). */
  request(op: string, key: string, url: string, options: CallOptions): Promise<BufferedAnswer>;
  objectUrl(key: string): string;
  tokenOf(answer: BufferedAnswer, op: string, key: string): string;
  /** The error of an answer that no branch handles (s3-errors.ts unexpectedAnswer). */
  unexpected(op: string, key: string, answer: BufferedAnswer, write: boolean): StoreError;
}

/** Whether a 404 says that the bucket, not the key, is missing. */
const isMissingBucket = (answer: BufferedAnswer): boolean =>
  s3ErrorCode(answer.body.toString('utf8')) === 'NoSuchBucket';

const md5Header = (bytes: Uint8Array, withMd5 = false): Record<string, string> =>
  withMd5 ? { 'Content-MD5': createHash('md5').update(bytes).digest('base64') } : {};

/** The store's get, putCreateOnly and putIfMatch. */
export function objectCalls(context: ObjectCallContext) {
  const { request, objectUrl, tokenOf, unexpected } = context;

  async function get(key: string, { signal }: StoreCallOptions = {}): Promise<GetResult> {
    const res = await request('get', key, objectUrl(key), { method: 'GET', write: false, deadline: signal });
    if (res.status === 200) {
      return {
        status: 'ok',
        body: res.body,
        token: tokenOf(res, 'get', key),
        contentType: res.headers.get('content-type'),
      };
    }
    if (res.status === 404 && !isMissingBucket(res)) return { status: 'missing' };
    throw unexpected('get', key, res, false);
  }

  async function putCreateOnly(
    key: string,
    bytes: Uint8Array,
    contentType = 'application/octet-stream',
    { signal, withMd5 }: StoreCallOptions = {},
  ): Promise<PutCreateOnlyResult> {
    const headers = { 'If-None-Match': '*', 'Content-Type': contentType, ...md5Header(bytes, withMd5) };
    const options = { method: 'PUT', headers, body: Buffer.from(bytes), write: true, deadline: signal };
    const res = await request('putCreateOnly', key, objectUrl(key), options);
    if (res.status === 200) return { status: 'created', token: tokenOf(res, 'putCreateOnly', key) };
    if (res.status === 412) return { status: 'exists' };
    throw unexpected('putCreateOnly', key, res, true);
  }

  async function putIfMatch(
    key: string,
    bytes: Uint8Array,
    token: StoreToken,
    contentType = 'application/json',
    { signal, withMd5 }: StoreCallOptions = {},
  ): Promise<PutIfMatchResult> {
    if (typeof token !== 'string' || token === '') {
      throw new TypeError(`putIfMatch ${key}: token must be a non-empty string`);
    }
    const headers = { 'If-Match': token, 'Content-Type': contentType, ...md5Header(bytes, withMd5) };
    const options = { method: 'PUT', headers, body: Buffer.from(bytes), write: true, deadline: signal };
    const res = await request('putIfMatch', key, objectUrl(key), options);
    if (res.status === 200) return { status: 'ok', token: tokenOf(res, 'putIfMatch', key) };
    if (res.status === 412) return { status: 'precondition_failed' };
    if (res.status === 404) {
      if (isMissingBucket(res)) throw unexpected('putIfMatch', key, res, false);
      return { status: 'missing' };
    }
    throw unexpected('putIfMatch', key, res, true);
  }

  return { get, putCreateOnly, putIfMatch };
}
