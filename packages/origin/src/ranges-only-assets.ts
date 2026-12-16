// Serving a stored file that is delivered by ranges only (ranges-only.ts): its size first, then the decision, then
// at most one read of exactly the span that is answered. Its bytes never pass through a cache or whole through memory.
import type { OutgoingHttpHeaders } from 'node:http';

import { type StreamResult, contentRangeOf } from '@foliwake/versioned-repository/store';
import { countedStream, openOrFail, refuseOverCeiling } from './asset-streams.js';
import { Unavailable } from './errors.js';
import type { AssetSize, HandlerState } from './handler-state.js';
import { type RangesOnlyAnswer, decideRangesOnly, rangesOnlyAnswer } from './ranges-only.js';
import { type Exchange, send, sendStream } from './responses.js';
import { type ByteSpan, SLICES_HEADER } from './slices.js';

/** One eligible media file: its store key, its SHA-256 in hex and the headers of its type. */
export interface RangesOnlyAsset {
  key: string;
  hash: string;
  headers: OutgoingHttpHeaders;
}

/** What the store answered to a range of a file that exists. */
export type OpenedSpan = Exclude<StreamResult, { status: 'missing' }>;

/** A part of a file as the store opened it. */
export type OpenedPart = Extract<StreamResult, { status: 'ok' }>;

/**
 * Reads the store for a file that is sent in parts. Whatever the read fails with, a StoreError or not, the answer is
 * a 503: a reader of parts asks again. Other routes answer an error that is no StoreError with a 500.
 */
export async function orUnavailable<T>(key: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Unavailable) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Unavailable(`store read failed for ${key}: ${reason}`, { cause: error });
  }
}

/** Opens one span of a file, both ends included; whether the answer is that span is for the caller to check. */
export async function openSpan(state: HandlerState, key: string, { start, end }: ByteSpan): Promise<OpenedSpan> {
  const { assetStreams } = state;
  if (!assetStreams) throw new Unavailable(`asset ${key}: this origin cannot read a part of a file`);
  return orUnavailable(key, () => openOrFail(assetStreams, key, `bytes=${start}-${end}`));
}

/** Whether a store's statement of a size is one: whole bytes, none or more. Anything else is neither used nor kept. */
export function isByteCount(size: unknown): size is number {
  return Number.isSafeInteger(size) && (size as number) >= 0;
}

/**
 * The size of an eligible media file, without its bytes, and whether it is proved: one record, because another
 * request may replace the remembered one at any time. The key names the bytes, so a size once read stays true. An
 * origin that cannot ask for a size cannot tell a small file from a large one, and sends neither.
 */
export async function assetSize(state: HandlerState, key: string): Promise<AssetSize> {
  const known = state.assetSizes.get(key);
  if (known !== undefined) return known;
  const { objectHead } = state;
  if (!objectHead) throw new Unavailable(`the size of ${key} cannot be told without reading it`);
  const facts = await orUnavailable(key, () => objectHead(key));
  if (facts.status === 'missing') throw new Unavailable(`eligible asset ${key} is missing from the store`);
  if (!isByteCount(facts.size)) throw new Unavailable(`asset ${key}: the store states ${facts.size} as its size`);
  const size = { bytes: facts.size, isConfirmed: false };
  state.assetSizes.set(key, size);
  return size;
}

/** Keeps a size that the store stated with an answer to a range, not with metadata alone. */
export function confirmAssetSize(state: HandlerState, key: string, bytes: number): AssetSize {
  const size = { bytes, isConfirmed: true };
  state.assetSizes.set(key, size);
  return size;
}

export function dropPart(opened: OpenedPart): void {
  void opened.stream.cancel().catch(() => {});
}

// Why what the store opened is not the part that was asked for; null when it is.
function partProblem(opened: StreamResult, { start, end }: ByteSpan, size: number): string | null {
  if (opened.status !== 'ok') return 'the store refused a part within its size';
  const asked = contentRangeOf(start, end, size);
  const isPart = opened.contentRange === asked;
  const isWholePart = opened.size === end - start + 1;
  if (isPart && isWholePart) return null;
  return `the store answered ${opened.contentRange ?? 'the whole file'} for ${asked}`;
}

/**
 * Opens exactly `span` of a file of `size` bytes. A store may ignore a range and send the whole file, or another
 * part: cancelled before any header is sent. The size is asked again next time, in case an object was repaired since.
 */
export async function openExactPart(
  state: HandlerState,
  key: string,
  span: ByteSpan,
  size: number,
): Promise<OpenedPart> {
  const opened = await openSpan(state, key, span);
  const problem = partProblem(opened, span, size);
  if (problem === null) {
    confirmAssetSize(state, key, size);
    return opened as OpenedPart;
  }
  if (opened.status === 'ok') dropPart(opened);
  state.assetSizes.delete(key);
  throw new Unavailable(`asset ${key}: ${problem}`);
}

async function sendPart(
  state: HandlerState,
  exchange: Exchange,
  asset: RangesOnlyAsset,
  answer: RangesOnlyAnswer,
  size: number,
): Promise<void> {
  const opened = await openExactPart(state, asset.key, answer.bytes!, size);
  const body = countedStream(opened.stream, asset.key, opened.size);
  sendStream(state, exchange, answer.status, answer.headers, body);
}

/** Answers one request for a file of `size` bytes that is delivered by ranges only. */
export async function serveRangesOnlyAsset(
  state: HandlerState,
  exchange: Exchange,
  asset: RangesOnlyAsset,
  size: number,
): Promise<void> {
  const file = { etag: `"${asset.hash}"`, size };
  const request = { method: exchange.method, headers: exchange.req.headers };
  const decision = decideRangesOnly(request, file);
  const isAnsweredFromFile = decision.kind !== 'refused' && decision.kind !== 'not-modified';
  if (isAnsweredFromFile) refuseOverCeiling(state, asset.key, size);
  const isOffer = state.slices !== null && (decision.kind === 'head' || decision.kind === 'range');
  const fileHeaders = isOffer ? { ...asset.headers, [SLICES_HEADER]: state.slices! } : asset.headers;
  const answer = rangesOnlyAnswer(decision, file, fileHeaders);
  if (answer.bytes !== null) return sendPart(state, exchange, asset, answer, size);
  send(state, exchange, answer.status, answer.headers, answer.text);
}
