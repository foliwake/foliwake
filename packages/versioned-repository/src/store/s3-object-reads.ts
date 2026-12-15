// The S3 adapter's reads of one object besides its plain get (s3.ts): its facts (HEAD), its bytes as a stream
// (GET, s3-streams.ts), and a conditional read (If-None-Match). A caller's signal covers the whole streamed read:
// the request, its retries, an error body, and a HEAD the streamed GET needs for a size its answer does not state
// (a chunked 200, a 416 without a total).
import { count } from '../instrumentation.js';
import type { StoreError } from './errors.js';
import { s3ErrorCode } from './s3-errors.js';
import { type ErrorAnswer, boundedErrorBody, isMissingKey } from './s3-error-body.js';
import { type HeaderReadContext, headerReads } from './s3-header-reads.js';
import { type VersionedHead, answerOfStreamedGet, headSizeOf } from './s3-streams.js';
import type { ConditionalGetResult, GetResult, HeadResult, StreamResult } from './types.js';

/** An answer read whole (s3.ts send). */
interface BufferedAnswer {
  status: number;
  headers: Headers;
  body: Buffer;
}

export interface ObjectReadContext extends HeaderReadContext {
  /** The error of an answer that no branch handles (s3-errors.ts unexpectedAnswer). */
  unexpected(op: string, key: string, answer: ErrorAnswer | BufferedAnswer, write: boolean): StoreError;
  /** One request, its answer read whole (s3.ts sendThrottled). */
  request(op: string, key: string, url: string, options: RequestOptions): Promise<BufferedAnswer>;
  tokenOf(answer: BufferedAnswer, op: string, key: string): string;
  get(key: string): Promise<GetResult>;
}

type RequestOptions = { method: string; headers?: Record<string, string>; write: boolean };

type StreamOptions = { range?: string; signal?: AbortSignal };

/** The store's `head` and `getStream`; `head` also takes the signal of the read it serves. */
export function objectReads(context: ObjectReadContext) {
  const readHeaders = headerReads(context);

  /** A HEAD's facts with the version they describe (its ETag), for a GET that needs its size. */
  async function versionedHead(key: string, signal?: AbortSignal): Promise<VersionedHead> {
    const response = await readHeaders({ op: 'head', key, method: 'HEAD', headers: {}, signal });
    if (response.status === 404) return { status: 'missing' };
    if (response.status !== 200) {
      throw context.unexpected('head', key, await boundedErrorBody(response, signal), false);
    }
    const contentType = response.headers.get('content-type');
    return { status: 'ok', size: headSizeOf(response, key), contentType, token: response.headers.get('etag') };
  }

  async function head(key: string, signal?: AbortSignal): Promise<HeadResult> {
    const facts = await versionedHead(key, signal);
    return facts.status === 'ok' ? { status: 'ok', size: facts.size, contentType: facts.contentType } : facts;
  }

  async function getStream(key: string, { range, signal }: StreamOptions = {}): Promise<StreamResult> {
    const headers: Record<string, string> = range ? { Range: range } : {};
    const response = await readHeaders({ op: 'get', key, method: 'GET', headers, signal });
    const isAnswered = response.status === 200 || response.status === 206 || response.status === 416;
    if (isAnswered) return answerOfStreamedGet({ key, range, head: () => versionedHead(key, signal) }, response);
    const error = await boundedErrorBody(response, signal);
    if (isMissingKey(error)) return { status: 'missing' };
    throw context.unexpected('get', key, error, false);
  }

  return { head, getStream, getIfNoneMatch: conditionalGet(context) };
}

const STRONG_TAG = /^"[^"]+"$/;

/**
 * getIfNoneMatch: a 304 counts only when the answer states exactly the strong tag asked about. RFC 9110 compares
 * If-None-Match weakly, and a weak validator (W/"…") does not promise identical bytes (§8.8.1, §13.1.2); a 304
 * without an ETag cannot show which comparison matched. Any other 304 is "unknown": the object is read with
 * get() and its SHA-256 compared by the caller.
 */
function conditionalGet(context: ObjectReadContext) {
  return async (key: string, etag: string): Promise<ConditionalGetResult> => {
    if (typeof etag !== 'string' || !STRONG_TAG.test(etag)) {
      throw new TypeError(`getIfNoneMatch ${key}: etag must be a strong entity tag ("…")`);
    }
    const headers = { 'If-None-Match': etag };
    const res = await context.request('get', key, context.objectUrl(key), { method: 'GET', headers, write: false });
    if (res.status === 304) return notModifiedOr(context, key, etag, res);
    if (res.status === 200) return okAnswer(context, key, res);
    // A missing bucket is a misconfiguration, never "the key is absent".
    const isMissingKey = res.status === 404 && s3ErrorCode(res.body.toString('utf8')) !== 'NoSuchBucket';
    if (isMissingKey) return { status: 'missing' };
    throw context.unexpected('get', key, res, false);
  };
}

function notModifiedOr(context: ObjectReadContext, key: string, etag: string, res: BufferedAnswer) {
  if (res.headers.get('etag') !== etag) return context.get(key);
  count('store.not-modified');
  return { status: 'not_modified' } satisfies ConditionalGetResult;
}

function okAnswer(context: ObjectReadContext, key: string, res: BufferedAnswer): GetResult {
  const contentType = res.headers.get('content-type');
  return { status: 'ok', body: res.body, token: context.tokenOf(res, 'get', key), contentType };
}
