// Serving a committed code or media file without holding it in memory (options.ts AssetStreams).
//
//   GET    the bytes as they arrive from the store, counted and hashed; the last of them goes only after
//          the whole file proved to be what it is named. A copy for the cache comes from a read of its
//          own, is checked the same way, and is offered whole
//   HEAD   the size from the store, no bytes read, nothing hashed
//   If-None-Match   no read at all: the file is immutable, and its hash is on record
//   Range  one range of bytes, from the store, counted, never cached here. A form that cannot be honoured
//          as one range is ignored, which RFC 9110 §14.2 allows, and the whole file is sent
//   Over readLimits.maxAssetBytes   all but If-None-Match are refused, by the size alone (contract §8.6.6)
import { createHash } from 'node:crypto';
import type { OutgoingHttpHeaders } from 'node:http';

import { type HeadResult, type StreamResult, normalizedByteRange } from '@foliwake/versioned-repository/store';
import { downloadOnlyHeaders, isDownloadOnly } from '@foliwake/release-formats/download-only';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import type { AssetStreams } from './options.js';
import { translated } from './release-reads.js';
import { type Exchange, ifNoneMatchHits, send, sendStream } from './responses.js';

const CONTENT_RANGE_TOTAL = /\/(\d+)$/;

export interface StreamedAsset {
  key: string;
  /** SHA-256 of the file, in hex, from its name or its code release. */
  hash: string;
  headers: OutgoingHttpHeaders;
  /** False for a data file whose delivery takes no ranges (data-files.ts): `Range` is ignored. Default: true. */
  ranges?: boolean;
}

const etagOf = ({ hash }: StreamedAsset): string => `"${hash}"`;

/** Counts and hashes one read of a file. Each read has its own: what one read proved says nothing of another. */
function startBodyCheck({ key, hash }: StreamedAsset, size: number) {
  const hasher = createHash('sha256');
  let received = 0;
  return {
    add(chunk: Uint8Array): number {
      const offset = received;
      received += chunk.length;
      if (received > size) throw new Unavailable(`asset ${key} sent more than its ${size} bytes`);
      hasher.update(chunk);
      return offset;
    },
    finish(): void {
      if (received !== size) throw new Unavailable(`asset ${key} sent ${received} of its ${size} bytes`);
      if (hasher.digest('hex') !== hash) throw new Unavailable(`asset ${key} does not match its hash`);
    },
  };
}

// A response cannot be recalled, so what this can do is keep it from ending properly: the newest chunk
// is held back until the next one arrives, and the last one until the whole file is proved. A reader
// of a bad file never gets all the bytes its Content-Length promised, and sees a failed transfer.
function verifiedStream(body: ReadableStream<Uint8Array>, asset: StreamedAsset, size: number): ReadableStream<Uint8Array> {
  const check = startBodyCheck(asset, size);
  let held: Uint8Array | null = null;
  const verifying = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.length === 0) return; // an empty chunk must not release the held one
      check.add(chunk);
      if (held) controller.enqueue(held);
      held = chunk;
    },
    flush(controller) {
      check.finish();
      if (held) controller.enqueue(held);
    },
  });
  return body.pipeThrough(verifying);
}

// A range is held to its length, not hashed: more bytes than promised, or fewer, fail the response. As in
// verifiedStream, the newest chunk waits for the next, and the last for the end of the store's stream, so a
// reader never gets all the bytes its Content-Length promised from a store that then sends more.
export function countedStream(
  body: ReadableStream<Uint8Array>,
  key: string,
  size: number,
): ReadableStream<Uint8Array> {
  let received = 0;
  let held: Uint8Array | null = null;
  const counting = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.length === 0) return; // an empty chunk must not release the held one
      received += chunk.length;
      if (received > size) throw new Unavailable(`asset ${key} sent more than the ${size} bytes of its range`);
      if (held) controller.enqueue(held);
      held = chunk;
    },
    flush(controller) {
      if (received !== size) throw new Unavailable(`asset ${key} sent ${received} of the ${size} bytes of its range`);
      if (held) controller.enqueue(held);
    },
  });
  return body.pipeThrough(counting);
}

// The store is asked in one normalized form, so every store reads the same range (byte-ranges.ts).
function rangeHeaderOf({ req, method }: Exchange): string | null {
  return method === 'GET' ? normalizedByteRange(req.headers.range) : null;
}

export function hasRangeRequest(exchange: Exchange): boolean {
  return rangeHeaderOf(exchange) !== null;
}

// If-Range names the version the reader holds; for any other version it wants the whole file.
function rangeToServe(exchange: Exchange, asset: StreamedAsset): string | null {
  if (asset.ranges === false) return null;
  const range = rangeHeaderOf(exchange);
  const etag = etagOf(asset);
  const ifRange = exchange.req.headers['if-range'];
  const isOtherVersion = ifRange !== undefined && ifRange !== etag;
  return isOtherVersion ? null : range;
}

function fullHeaders(asset: StreamedAsset, size: number): OutgoingHttpHeaders {
  return {
    ...asset.headers,
    ETag: etagOf(asset),
    'X-Content-Type-Options': 'nosniff',
    ...(asset.ranges === false ? {} : { 'Accept-Ranges': 'bytes' }),
    'Content-Length': size,
  };
}

/** Refusals are 503, like the object too large to read whole, and answerFailure logs the key and size. */
export function refuseOverCeiling(state: HandlerState, key: string, size: number): void {
  const ceiling = state.limits?.maxAssetBytes;
  if (ceiling === undefined || size <= ceiling) return;
  throw new Unavailable(`asset ${key} is ${size} bytes, over the ${ceiling} this runtime delivers`);
}

async function headOrFail(streams: AssetStreams, key: string): Promise<Extract<HeadResult, { status: 'ok' }>> {
  const facts = await translated(key, () => streams.head(key));
  if (facts.status === 'missing') throw new Unavailable(`eligible asset ${key} is missing from the store`);
  return facts;
}

export async function openOrFail(
  streams: AssetStreams,
  key: string,
  range?: string,
): Promise<Exclude<StreamResult, { status: 'missing' }>> {
  const opened = await translated(key, () => streams.open(key, range));
  if (opened.status === 'missing') throw new Unavailable(`eligible asset ${key} is missing from the store`);
  return opened;
}

/** An answer about the file, not a refusal page: of a file that is only downloaded it has the policy of all others. */
function unsatisfiableHeaders({ key }: StreamedAsset, totalSize: number | null): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { 'Cache-Control': 'no-store' };
  if (totalSize !== null) headers['Content-Range'] = `bytes */${totalSize}`;
  return isDownloadOnly(key) ? downloadOnlyHeaders(headers) : headers;
}

async function answerHead(state: HandlerState, exchange: Exchange, streams: AssetStreams, asset: StreamedAsset): Promise<void> {
  const facts = await headOrFail(streams, asset.key);
  refuseOverCeiling(state, asset.key, facts.size);
  // No bytes to store: a HEAD must not leave an empty entry behind.
  state.cacheTargets.delete(exchange.res);
  send(state, exchange, 200, fullHeaders(asset, facts.size), '');
}

// The size of the whole file, from a range's answer: no extra store read, unless the store did not say.
async function wholeSizeOfRange(streams: AssetStreams, key: string, opened: Extract<StreamResult, { status: 'ok' }>): Promise<number> {
  if (opened.contentRange === null) return opened.size;
  const stated = CONTENT_RANGE_TOTAL.exec(opened.contentRange);
  if (stated) return Number(stated[1]);
  const facts = await headOrFail(streams, key);
  return facts.size;
}

async function refuseRangeOverCeiling(state: HandlerState, streams: AssetStreams, asset: StreamedAsset, opened: Extract<StreamResult, { status: 'ok' }>): Promise<void> {
  if (state.limits?.maxAssetBytes === undefined) return;
  try {
    refuseOverCeiling(state, asset.key, await wholeSizeOfRange(streams, asset.key, opened));
  } catch (refusal) {
    await opened.stream.cancel();
    throw refusal;
  }
}

async function answerRange(state: HandlerState, exchange: Exchange, streams: AssetStreams, asset: StreamedAsset, range: string): Promise<void> {
  const opened = await openOrFail(streams, asset.key, range);
  if (opened.status === 'unsatisfiable') {
    if (opened.totalSize !== null) refuseOverCeiling(state, asset.key, opened.totalSize);
    return send(state, exchange, 416, unsatisfiableHeaders(asset, opened.totalSize), '');
  }
  await refuseRangeOverCeiling(state, streams, asset, opened);
  const headers = fullHeaders(asset, opened.size);
  // A store may ignore a range, and then this is the whole file. A real range is counted against the length
  // the store gave it, but cannot be hashed: the hash on record is of the whole file.
  if (opened.contentRange === null) return sendStream(state, exchange, 200, headers, verifiedStream(opened.stream, asset, opened.size));
  const part = countedStream(opened.stream, asset.key, opened.size);
  sendStream(state, exchange, 206, { ...headers, 'Content-Range': opened.contentRange }, part);
}

// Whole and checked before the cache sees any of it: the Cache API does not say what a put does with a
// stream that fails part way, and one that closes early was stored when tried (contract §8.6.2). Its
// memory is what edge-cache.js allows.
async function readCheckedCopy(streams: AssetStreams, asset: StreamedAsset, size: number): Promise<Buffer> {
  const opened = await openOrFail(streams, asset.key);
  if (opened.status !== 'ok') throw new Unavailable(`eligible asset ${asset.key} could not be read`);
  if (opened.size !== size) {
    await opened.stream.cancel();
    throw new Unavailable(`asset ${asset.key} has ${opened.size} bytes in this read and ${size} in the last`);
  }
  const copy = Buffer.alloc(size);
  const check = startBodyCheck(asset, size);
  for await (const chunk of opened.stream) {
    const offset = check.add(chunk);
    copy.set(chunk, offset);
  }
  check.finish();
  return copy;
}

function storeCopyInBackground(state: HandlerState, exchange: Exchange, streams: AssetStreams, asset: StreamedAsset, headers: OutgoingHttpHeaders, size: number): void {
  const target = state.cacheTargets.get(exchange.res);
  if (!target || !state.responseCache?.putFromStream) return;
  const entry = { status: 200, headers, freshUntil: target.freshUntil, closed: false, tags: target.tags };
  state.responseCache.putFromStream(target.key, entry, () => readCheckedCopy(streams, asset, size));
}

// With a ceiling, the head comes first: a file over it is refused with no read of its bytes begun.
async function refuseWholeOverCeiling(state: HandlerState, streams: AssetStreams, asset: StreamedAsset): Promise<void> {
  if (state.limits?.maxAssetBytes === undefined) return;
  const facts = await headOrFail(streams, asset.key);
  refuseOverCeiling(state, asset.key, facts.size);
}

async function answerWhole(state: HandlerState, exchange: Exchange, streams: AssetStreams, asset: StreamedAsset): Promise<void> {
  await refuseWholeOverCeiling(state, streams, asset);
  const opened = await openOrFail(streams, asset.key);
  if (opened.status !== 'ok') throw new Unavailable(`eligible asset ${asset.key} could not be read`);
  const headers = fullHeaders(asset, opened.size);
  sendStream(state, exchange, 200, headers, verifiedStream(opened.stream, asset, opened.size));
  storeCopyInBackground(state, exchange, streams, asset, headers, opened.size);
}

export async function serveStreamedAsset(state: HandlerState, exchange: Exchange, streams: AssetStreams, asset: StreamedAsset): Promise<void> {
  if (ifNoneMatchHits(exchange.req.headers['if-none-match'], etagOf(asset))) {
    state.cacheTargets.delete(exchange.res);
    const { 'Content-Length': _length, ...headers } = fullHeaders(asset, 0);
    return send(state, exchange, 304, headers, '');
  }
  if (exchange.method === 'HEAD') return answerHead(state, exchange, streams, asset);
  const range = rangeToServe(exchange, asset);
  if (range !== null) return answerRange(state, exchange, streams, asset, range);
  return answerWhole(state, exchange, streams, asset);
}
