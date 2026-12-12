// Every request of the drupal plugin goes through `op.fetch`, the engine's approved fetch (address
// policy, redirects, budgets, retries, the shared host rate ledger). This module adds the plugin's own
// part: cancellation and deadline checks, and JSON:API responses as data. Messages name no URL path,
// query, header, credential or response body. Drupal answers → error codes: http-failures.ts.
import type { OperationContext } from 'foliwake/plugin-api';

import { SourceFailure, isRecord } from './source-failure.js';

export { DEFAULT_RETRY_AFTER_MS, failureOf, retryAfterOf } from './http-failures.js';
export { SourceFailure, isRecord } from './source-failure.js';

const JSON_API_FIX = 'Check the site address and that the JSON:API module is enabled.';
const PRIVATE_HOST_FIX =
  "The Drupal host has a private address: the operator must list it in this source's operator.allowPrivateHosts.";
const LIMIT_MESSAGE = /more than \d+ requests|download limit|deadline|bytes \(limit|response exceeds/;

/** Throws when the operation was cancelled or ran out of time. */
export function checkOperation(op: OperationContext): void {
  if (op.signal.aborted) {
    throw new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });
  }
  if (Date.now() >= op.deadline) {
    throw new SourceFailure('SOURCE_LIMIT_EXCEEDED', 'the operation ran out of time (deadline reached)', {
      retryable: true,
    });
  }
}

/** The SourceFailure an op.fetch error means (see get). */
function fetchFailure(op: OperationContext, error: unknown, what: string): SourceFailure {
  if (op.signal.aborted) {
    return new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });
  }
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : null;
  if (code === 'SOURCE_RATE_LIMITED') {
    const after = isRecord(error) && typeof error.retryAfterMs === 'number' ? error.retryAfterMs : null;
    return new SourceFailure('SOURCE_RATE_LIMITED', `${what}: the Drupal host is rate limited; retry later`, {
      retryable: true,
      retryAfterMs: after,
    });
  }
  const message = error instanceof Error ? error.message : '';
  if (LIMIT_MESSAGE.test(message)) {
    return new SourceFailure('SOURCE_LIMIT_EXCEEDED', `${what}: ${message}`, { retryable: false });
  }
  if (/cancel/.test(message)) {
    return new SourceFailure('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: true });
  }
  const fix = /non-public address/.test(message) ? PRIVATE_HOST_FIX : null;
  const retryable = message.startsWith('fetch failed') || message === '';
  return new SourceFailure('SOURCE_UNAVAILABLE', `${what}: ${message || 'the request failed'}`, { retryable, fix });
}

/**
 * op.fetch with the plugin's checks. Errors thrown by op.fetch keep a
 * documented code (a ledger block: SOURCE_RATE_LIMITED + retryAfterMs);
 * others become SOURCE_UNAVAILABLE / SOURCE_LIMIT_EXCEEDED / SOURCE_CANCELLED
 * with the approved fetch's own message (scheme, host and port only).
 * `what`: what is requested, for messages ("the article list").
 */
export async function get(
  op: OperationContext,
  url: string,
  headers: Record<string, string>,
  what: string,
): Promise<Response> {
  checkOperation(op);
  try {
    return await op.fetch(url, { method: 'GET', headers });
  } catch (error) {
    throw fetchFailure(op, error, what);
  }
}

/**
 * Releases a response body that is not read (never awaited: a body that is
 * a tee'd branch would wait for its sibling).
 */
export function discard(response: Response): void {
  response.body?.cancel().catch(() => {});
}

/** A JSON:API document, or a SOURCE_UNAVAILABLE failure for anything else. */
export async function readDocument(response: Response, what: string): Promise<Record<string, any>> {
  const type = response.headers.get('content-type') ?? '';
  if (!/^application\/(vnd\.api\+)?json\b/i.test(type)) {
    const shown = type.split(';')[0] || 'no content type';
    throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the answer is not JSON:API (${shown})`, {
      fix: JSON_API_FIX,
    });
  }
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch {
    throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the answer is not valid JSON`, { retryable: true });
  }
  if (!isRecord(body)) {
    throw new SourceFailure('SOURCE_UNAVAILABLE', `${what}: the answer is not a JSON:API document`, {
      retryable: true,
    });
  }
  return body;
}
