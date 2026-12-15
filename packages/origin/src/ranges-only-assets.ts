// Serving a stored file that is delivered by ranges only (ranges-only.ts): its size first, then the decision, then
// at most one read of exactly the span that is answered. Its bytes never pass through a cache or whole through memory.
import type { OutgoingHttpHeaders } from 'node:http';

import type { StreamResult } from '@foliwake/versioned-repository/store';
import { countedStream, openOrFail, refuseOverCeiling } from './asset-streams.js';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { type RangesOnlyAnswer, decideRangesOnly, rangesOnlyAnswer } from './ranges-only.js';
import { translated } from './release-reads.js';
import { type Exchange, send, sendStream } from './responses.js';

/** One eligible media file: its store key, its SHA-256 in hex and the headers of its type. */
export interface RangesOnlyAsset {
  key: string;
  hash: string;
  headers: OutgoingHttpHeaders;
}

type OpenedPart = Extract<StreamResult, { status: 'ok' }>;

/**
 * The size of an eligible media file, without its bytes. The key names the bytes, so a size once read stays true. An
 * origin that cannot ask for a size cannot tell a small file from a large one, and sends neither.
 */
export async function assetSize(state: HandlerState, key: string): Promise<number> {
  const known = state.assetSizes.get(key);
  if (known !== undefined) return known;
  const { objectHead } = state;
  if (!objectHead) throw new Unavailable(`the size of ${key} cannot be told without reading it`);
  const facts = await translated(key, () => objectHead(key));
  if (facts.status === 'missing') throw new Unavailable(`eligible asset ${key} is missing from the store`);
  state.assetSizes.set(key, facts.size);
  return facts.size;
}

function dropPart(opened: OpenedPart): void {
  void opened.stream.cancel().catch(() => {});
}

// Why what the store opened is not the part that was asked for; null when it is.
function partProblem(opened: StreamResult, answer: RangesOnlyAnswer): string | null {
  if (opened.status !== 'ok') return 'the store refused a part within its size';
  const isPart = opened.contentRange === answer.headers['Content-Range'];
  const isWholePart = opened.size === answer.headers['Content-Length'];
  if (isPart && isWholePart) return null;
  return `the store answered ${opened.contentRange ?? 'the whole file'} for ${answer.headers['Content-Range']}`;
}

// A store may ignore a range and send the whole file, or another part: cancelled before any header is sent. The size
// is asked again next time, in case an object was repaired since.
async function openExactPart(state: HandlerState, key: string, answer: RangesOnlyAnswer): Promise<OpenedPart> {
  const { assetStreams } = state;
  if (!assetStreams) throw new Unavailable(`asset ${key}: this origin cannot read a part of a file`);
  const { start, end } = answer.bytes!;
  const opened = await openOrFail(assetStreams, key, `bytes=${start}-${end}`);
  const problem = partProblem(opened, answer);
  if (problem === null) return opened as OpenedPart;
  if (opened.status === 'ok') dropPart(opened);
  state.assetSizes.delete(key);
  throw new Unavailable(`asset ${key}: ${problem}`);
}

async function sendPart(
  state: HandlerState,
  exchange: Exchange,
  asset: RangesOnlyAsset,
  answer: RangesOnlyAnswer,
): Promise<void> {
  const opened = await openExactPart(state, asset.key, answer);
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
  const answer = rangesOnlyAnswer(decision, file, asset.headers);
  if (answer.bytes !== null) return sendPart(state, exchange, asset, answer);
  send(state, exchange, answer.status, answer.headers, answer.text);
}
