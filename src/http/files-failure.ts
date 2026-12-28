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
import { NotStreamed } from '../store/whole-reads.js';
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

/** A file that is never held whole, on a store that cannot send it in pieces. The key is told to nobody. */
const NOT_STREAMED: Refused = {
  code: 'FILE_NOT_STREAMED',
  message: "The site's store cannot stream, and this file is not read whole.",
};

/** How long a client waits before it sends a request again that found every check thread busy, in seconds. */
const CHECK_RETRY_AFTER_S = 5;

interface Refused {
  code: string;
  message: string;
  /** How long to wait before the same request is sent again, in seconds: told in the header too, whatever the code. */
  retryAfter?: unknown;
  [detail: string]: unknown;
}

function refuse(res: ServerResponse, status: number, error: Refused): void {
  if (typeof error.retryAfter === 'number') res.setHeader('Retry-After', String(error.retryAfter));
  sendJson(res, status, { error });
}

// A check without a verdict: nothing was stored and nothing refused, so the same request may be sent again.
function sendUnfinished(res: ServerResponse, { code, message }: CheckUnfinished): void {
  const again = code === 'FILE_CHECK_BUSY' ? { retryAfter: CHECK_RETRY_AFTER_S } : {};
  refuse(res, 503, { code, message, ...again });
}

/**
 * The storage asked for fewer requests (429). The store adapter had sent every small request again by itself; the body
 * of a part is read once, so only its client can send it again. A request makes several of the storage, and a write
 * whose answer was lost may have been done before the 429 came: the same request again finds that and goes on.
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
    return refuse(res, error.status, { ...error.detail, code: error.code, message: error.message });
  }
  if (error instanceof NotStreamed) return refuse(res, 503, NOT_STREAMED);
  if (error instanceof HttpRefusal) return refuse(res, error.status, { code: error.code, message: error.message });
  const failure = toCoreFailure(error instanceof OriginalUnavailable ? originalRefusal(error) : error);
  const { code, message, category } = failure.coreError;
  if (category === 'internal')
    runtime.logDetail(`files ${req.method} failed: ${String((failure.cause as Error)?.stack ?? failure)}`);
  refuse(res, STATUS_BY_CATEGORY[category], { code, message });
}
