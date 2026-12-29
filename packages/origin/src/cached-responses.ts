// Answering from a live response cache, and marking a response to be stored in it.
import { ifNoneMatchMatches } from './indexes.js';
import { answerTokenRequired, bearerTokenOf, tokenAccepted } from './access.js';
import type { HandlerState } from './handler-state.js';
import { type Exchange, send, sendStream } from './responses.js';
import { routeTags } from './cache-tags.js';
import { type CachedResponse, FRESH_MS } from './response-cache.js';

/** An entry that will not be used: its stream, if it has one, is released. */
function discardBody(entry: CachedResponse): void {
  if (!Buffer.isBuffer(entry.body)) entry.body.cancel().catch(() => {});
}

function answerFromEntry(state: HandlerState, exchange: Exchange, entry: CachedResponse): void {
  const etag = entry.headers.ETag;
  const notModified = entry.status === 200
    && typeof etag === 'string'
    && ifNoneMatchMatches(exchange.req.headers['if-none-match'], etag);
  if (notModified) {
    discardBody(entry);
    const { 'Content-Length': _length, ...rest } = entry.headers;
    return send(state, exchange, 304, { ...rest, 'X-Cache': 'HIT' }, '');
  }
  const headers = { ...entry.headers, 'X-Cache': 'HIT' };
  if (Buffer.isBuffer(entry.body)) return send(state, exchange, entry.status, headers, entry.body);
  sendStream(state, exchange, entry.status, headers, entry.body);
}

function isFresh(entry: CachedResponse): boolean {
  return entry.freshUntil !== null && entry.freshUntil > Date.now();
}

// Answers a mutable route from its fresh entry, the token checked first for a closed one, with no
// store read. Otherwise marks the response to be stored, its expiry counted from now: before this
// request reads anything, so a late write cannot serve old content past the bound.
export async function answerRouteFromCache(
  state: HandlerState,
  exchange: Exchange,
  pathname: string,
  key: string,
): Promise<boolean> {
  if (!state.responseCache) return false;
  const { req, res } = exchange;
  const now = Date.now();
  const entry = await state.responseCache.match(key);
  // An anonymous miss can conceal a redirect whose destination this token may read.
  const retryWithToken = entry?.retryWithToken && bearerTokenOf(req) !== null;
  if (entry && !retryWithToken && isFresh(entry)) {
    // Anything but an entry known to be open needs a token.
    if (entry.closed !== false) {
      if (!(await tokenAccepted(state, req, pathname))) {
        discardBody(entry);
        answerTokenRequired(state, exchange);
        return true;
      }
      state.closedResponses.add(res);
    }
    // Checked again: the lookup and the token check take time.
    if (isFresh(entry)) {
      answerFromEntry(state, exchange, entry);
      return true;
    }
    state.closedResponses.delete(res);
  }
  if (entry) discardBody(entry);
  const target = { key, freshUntil: now + FRESH_MS, tags: routeTags(state.site, pathname) };
  state.cacheTargets.set(res, target);
  return false;
}

// Kept before the ceiling was lowered: not answered, so that a hit and a range say the same.
function isOverAssetCeiling(state: HandlerState, entry: CachedResponse): boolean {
  const ceiling = state.limits?.maxAssetBytes;
  return ceiling !== undefined && Number(entry.headers['Content-Length']) > ceiling;
}

// Answers an immutable asset from its entry; eligibility was proved before it was stored.
export async function answerAssetFromCache(
  state: HandlerState,
  exchange: Exchange,
  key: string,
): Promise<boolean> {
  if (!state.responseCache) return false;
  const entry = await state.responseCache.match(key);
  if (entry && entry.freshUntil === null && !isOverAssetCeiling(state, entry)) {
    answerFromEntry(state, exchange, entry);
    return true;
  }
  if (entry) discardBody(entry);
  state.cacheTargets.set(exchange.res, { key, freshUntil: null, tags: [] });
  return false;
}
