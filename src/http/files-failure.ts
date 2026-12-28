// How the routes of files and pictures refuse a request: one JSON shape, with the status of the refusal.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { OriginalUnavailable } from '../catalog/index.js';
import { type CoreFailure, toCoreFailure } from '../core/errors.js';
import { originalRefusal } from '../core/media/original.js';
import type { CoreRuntime } from '../core/runtime.js';
import { CheckUnfinished } from '../files/check-pool/unfinished.js';
import { UploadProblem, storeBusy } from '../files/upload/problems.js';
import { ClientGone } from '../shared/gone-signal.js';
import { StoreError } from '../store/errors.js';
import { HttpRefusal, sendJson } from './wire.js';

const STATUS_BY_CATEGORY: Record<CoreFailure['coreError']['category'], number> = {
  invalid: 400,
  refused: 422,
  not_found: 404,
  unauthorized: 401,
  forbidden: 403,
  conflict: 409,
  busy: 429,
  unavailable: 503,
  internal: 500,
};

/** How long a client waits before it sends a request again that found every check thread busy, in seconds. */
const CHECK_RETRY_AFTER_S = 5;

// A check without a verdict: nothing was stored and nothing refused, so the same request may be sent again.
function sendUnfinished(res: ServerResponse, { code, message }: CheckUnfinished): void {
  const again = code === 'FILE_CHECK_BUSY' ? { retryAfter: CHECK_RETRY_AFTER_S } : {};
  sendJson(res, 503, { error: { code, message, ...again } });
}

/**
 * The storage asked for fewer requests (429). It did nothing of the last one, and the store adapter had sent every
 * small request again by itself; the body of a part is read once, so only its client can send it again.
 */
const isThrottled = (error: unknown): boolean => error instanceof StoreError && error.status === 429;

/**
 * Reads the rest of a body to nowhere. Whoever read it before lets go first: a pipe whose end was closed would stop the
 * body again, and the next request on the connection would never be read.
 */
function drain(req: IncomingMessage): void {
  req.unpipe();
  req.resume();
}

// An answer that has begun can only end early, so what went wrong is said in the log.
function cutOff(req: IncomingMessage, res: ServerResponse, error: unknown, runtime: CoreRuntime): void {
  const why = error instanceof OriginalUnavailable ? error.message : String((error as Error)?.stack ?? error);
  runtime.logDetail(`files ${req.method}: an answer was cut off: ${why}`);
  res.destroy();
}

// Writes the refusal of a failed request; a body nobody read is drained, so the connection stays usable.
export function sendFilesFailure(
  req: IncomingMessage,
  res: ServerResponse,
  cause: unknown,
  runtime: CoreRuntime,
): void {
  const error = isThrottled(cause) ? storeBusy() : cause;
  if (!req.complete) drain(req);
  if (error instanceof ClientGone) return void res.destroy();
  if (res.headersSent) return cutOff(req, res, error, runtime);
  if (error instanceof CheckUnfinished) return sendUnfinished(res, error);
  if (error instanceof UploadProblem) {
    if (typeof error.detail.retryAfter === 'number') res.setHeader('Retry-After', String(error.detail.retryAfter));
    return sendJson(res, error.status, { error: { code: error.code, message: error.message, ...error.detail } });
  }
  if (error instanceof HttpRefusal) {
    return sendJson(res, error.status, { error: { code: error.code, message: error.message } });
  }
  const failure = toCoreFailure(error instanceof OriginalUnavailable ? originalRefusal(error) : error);
  const { code, message, category } = failure.coreError;
  if (category === 'internal')
    runtime.logDetail(`files ${req.method} failed: ${String((failure.cause as Error)?.stack ?? failure)}`);
  sendJson(res, STATUS_BY_CATEGORY[category], { error: { code, message } });
}
