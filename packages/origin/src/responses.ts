// Response headers and the conditional-request helpers. The If-None-Match checks here are not
// interchangeable: each route keeps the one it has always used.
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { Readable, pipeline } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

import { escapeHtml } from '@foliwake/release-formats/html';
import { cacheControlForUrl } from './asset-urls.js';
import { rememberResponse } from './cache-targets.js';
import type { HandlerState } from './handler-state.js';

// The request method as Node reports it.
export type Method = string | undefined;

/** One request and its response. */
export interface Exchange {
  req: IncomingMessage;
  res: ServerResponse;
  method: Method;
}

export const HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'public, max-age=0',
  'CDN-Cache-Control': 'max-age=300, stale-if-error=86400',
  'X-Content-Type-Options': 'nosniff',
};
export const HTML_404_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'public, max-age=0',
  'CDN-Cache-Control': 'max-age=60',
  'X-Content-Type-Options': 'nosniff',
};
export const NO_STORE_TEXT_HEADERS = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};
export const BARE_NO_STORE_TEXT_HEADERS: OutgoingHttpHeaders = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store',
};
export const UNAVAILABLE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Retry-After': '30',
  'X-Content-Type-Options': 'nosniff',
};
export const DIAGNOSTIC_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
};

export const NOT_FOUND_PAGE =
  '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Not found</title></head>' +
  '<body><h1>Not found</h1></body></html>\n';
export const UNAVAILABLE_PAGE =
  '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
  '<title>Temporarily unavailable</title></head>' +
  '<body><h1>Temporarily unavailable</h1><p>Please try again shortly.</p></body></html>\n';

function withPreviewRules(headers: OutgoingHttpHeaders): OutgoingHttpHeaders {
  // Preview is never stored by any cache and never indexed (contract §8.1).
  const previewHeaders: OutgoingHttpHeaders = {
    ...headers,
    'Cache-Control': 'no-store, private',
    'X-Robots-Tag': 'noindex',
  };
  delete previewHeaders['CDN-Cache-Control'];
  delete previewHeaders['Cache-Tag'];
  return previewHeaders;
}

function withAccessRules(headers: OutgoingHttpHeaders, isClosed: boolean): OutgoingHttpHeaders {
  // No cache outside this origin may keep a response whose access can change.
  const accessHeaders: OutgoingHttpHeaders = { ...headers };
  delete accessHeaders['CDN-Cache-Control'];
  const cacheControl = accessHeaders['Cache-Control'];
  if (isClosed) {
    accessHeaders['Cache-Control'] = 'private, no-store';
    accessHeaders['X-Robots-Tag'] = 'noindex';
    delete accessHeaders['Cache-Tag'];
  } else if (typeof cacheControl === 'string' && cacheControl.startsWith('public, max-age=0')) {
    accessHeaders['Cache-Control'] = 'public, max-age=0, must-revalidate';
  }
  return accessHeaders;
}

// After the response was offered to the origin's own cache, whose key has no query string: what one request's
// address changes must not be stored for the others.
function withUrlRules(req: IncomingMessage, headers: OutgoingHttpHeaders): OutgoingHttpHeaders {
  const cacheControl = headers['Cache-Control'];
  const cacheControlSent = cacheControlForUrl(cacheControl, req.url ?? '');
  return cacheControlSent === cacheControl ? headers : { ...headers, 'Cache-Control': cacheControlSent };
}

function withOutgoingRules(
  state: HandlerState,
  { req, res }: Exchange,
  headers: OutgoingHttpHeaders,
): OutgoingHttpHeaders {
  let finalHeaders = withUrlRules(req, headers);
  if (state.access) finalHeaders = withAccessRules(finalHeaders, state.closedResponses.has(res));
  if (state.siteHeader) finalHeaders = { ...finalHeaders, 'X-Foliwake-Site': state.siteHeader };
  return finalHeaders;
}

/** Applies the channel's and access rules, offers the response to the cache, and writes it. */
export function send(
  state: HandlerState,
  exchange: Exchange,
  status: number,
  headers: OutgoingHttpHeaders,
  body: string | Buffer,
): void {
  const { res, method } = exchange;
  const channelHeaders = state.channel === 'preview' ? withPreviewRules(headers) : headers;
  rememberResponse(state, res, status, channelHeaders, body);
  res.writeHead(status, withOutgoingRules(state, exchange, channelHeaders));
  res.end(method === 'HEAD' ? undefined : body);
}

/** A 200 whose body lies in memory in many parts: they are sent one after another and never joined. */
export function sendParts(
  state: HandlerState,
  exchange: Exchange,
  headers: OutgoingHttpHeaders,
  parts: readonly Buffer[],
): void {
  const { res, method } = exchange;
  const channelHeaders = state.channel === 'preview' ? withPreviewRules(headers) : headers;
  res.writeHead(200, withOutgoingRules(state, exchange, channelHeaders));
  if (method !== 'HEAD') for (const part of parts) res.write(part);
  res.end();
}

// A runtime that cannot tell a stream's length drops Content-Length; this says it again, for
// that runtime to restore and remove (worker-origin/src/index.js).
export const STREAM_LENGTH_HEADER = 'X-Stream-Length';

// Only a runtime that drops Content-Length asks for it again (HandlerState.streamLengthHeader).
function withStreamLength(state: HandlerState, headers: OutgoingHttpHeaders): OutgoingHttpHeaders {
  const length = headers['Content-Length'];
  if (!state.streamLengthHeader || length === undefined) return headers;
  return { ...headers, [STREAM_LENGTH_HEADER]: length };
}

/** Like send(), for a body that arrives as a stream. Nothing here is offered to the cache. */
export function sendStream(
  state: HandlerState,
  exchange: Exchange,
  status: number,
  headers: OutgoingHttpHeaders,
  body: ReadableStream<Uint8Array>,
): void {
  const { res, method } = exchange;
  const channelHeaders = state.channel === 'preview' ? withPreviewRules(headers) : headers;
  const finalHeaders = withOutgoingRules(state, exchange, channelHeaders);
  if (method === 'HEAD') {
    body.cancel().catch(() => {});
    res.writeHead(status, finalHeaders);
    res.end();
    return;
  }
  res.writeHead(status, withStreamLength(state, finalHeaders));
  const source = Readable.fromWeb(body as NodeReadableStream<Uint8Array>);
  pipeline(source, res, (error) => {
    const isReaderGone = error?.code === 'ERR_STREAM_PREMATURE_CLOSE';
    if (error && !isReaderGone) state.log(`[origin] stream failed: ${error.message}`);
  });
}

export function answerNotPublished(state: HandlerState, exchange: Exchange, extraHeaders = {}): void {
  const text = `No ${state.layout.env} site has been published yet.\n`;
  send(state, exchange, 404, { ...NO_STORE_TEXT_HEADERS, ...extraHeaders }, text);
}

export function answerIncompatibleRelease(state: HandlerState, exchange: Exchange): void {
  send(state, exchange, 500, BARE_NO_STORE_TEXT_HEADERS, 'Incompatible release\n');
}

export function diagnosticsPage(title: string, lines: string[]): string {
  const safeTitle = escapeHtml(title);
  const items = lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n');
  return (
    '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex">' +
    `<title>${safeTitle}</title></head><body><h1>${safeTitle}</h1>\n${items}\n</body></html>\n`
  );
}

/** The exact-text check of composed pages and Markdown: the etag is one of the comma-separated values. */
export function ifNoneMatchListsEtag(field: string | undefined, etag: string): boolean {
  if (!field) return false;
  return field
    .split(',')
    .map((value) => value.trim())
    .includes(etag);
}

/**
 * If-None-Match evaluation for GET/HEAD (RFC 9110 §13.1.2): true when the
 * condition is false, i.e. a 304 is due. `*` matches any current representation;
 * otherwise the field is a list of entity tags compared weakly (W/ ignored on
 * both sides). A malformed field never matches (the full response is sent).
 */
export function ifNoneMatchHits(field: string | undefined, etag: string): boolean {
  if (field === undefined) return false;
  const value = field.trim();
  if (value === '*') return true;
  const opaque = (tag: string) => (tag.startsWith('W/') ? tag.slice(2) : tag);
  const wanted = opaque(etag);
  // entity-tag = [ "W/" ] DQUOTE *etagc DQUOTE; etagc may contain commas, so the
  // list is tokenised by quotes rather than split on commas.
  const tags: string[] = [];
  const pattern = /\s*((?:W\/)?"[\x21\x23-\x7e\x80-\xff]*")\s*(?:,|$)/y;
  let rest = value;
  while ((rest = rest.trimStart()).length > 0) {
    if (rest.startsWith(',')) {
      rest = rest.slice(1); // empty list elements are allowed (RFC 9110 §5.6.1)
      continue;
    }
    pattern.lastIndex = 0;
    const match = pattern.exec(rest);
    if (!match) return false;
    tags.push(match[1]);
    rest = rest.slice(match[0].length);
  }
  return tags.some((tag) => opaque(tag) === wanted);
}
