// `/api/sites/<site>/files/*`: the batch check and uploads of data files (file-layer §6, slice 4c), outside the
// 1 MB RPC, with the same bearer keys and grants as core: every request needs `files.write` on the site
// (requireSiteAccess), a download `files.read`, and an author extension's key may not call them. The work is in
// src/files/upload; this module reads the request, checks who asks, and writes the answer
// (docs/contracts/files-api.md).
//
//   POST   …/files/batch                       which files are present, missing or refused
//   PUT    …/files/<sha256>.<ext>              a file no larger than one part, whole; an image original always
//   GET    …/files/<sha256>.<ext>              the stored file, whole (`files.read`; slice 4d, asset fetch)
//   GET    …/files/uploads/<id>                a session's state: the part to send next
//   PUT    …/files/uploads/<id>/parts/<n>      one part, in order, with X-Part-Sha256
//   POST   …/files/uploads/<id>/complete       the object made visible, once the whole file passed its check
//   DELETE …/files/uploads/<id>                aborts a session
import type { IncomingMessage, ServerResponse } from 'node:http';

import { type CoreFailure, refusal, toCoreFailure } from '../core/errors.js';
import { type Grant, requireSiteAccess } from '../core/grants.js';
import type { CoreRuntime, CoreSite } from '../core/runtime.js';
import { verifyExistingOf } from '../publish/upload-session.js';
import { CheckUnfinished } from '../files/check-pool/unfinished.js';
import { ClientGone, goneSignal } from '../shared/gone-signal.js';
import { RateLimit } from '../shared/rate-limit.js';
import type { CheckRun } from '../files/check-format.js';
import { DEFAULT_PART_BYTES, type FileSite, type UploadContext, checkPartBytes } from '../files/upload/context.js';
import { BodyBudget } from '../files/upload/body-budget.js';
import type { LargeChecking } from '../files/upload/large-checks.js';
import { UploadProblem } from '../files/upload/problems.js';
import { sendDownload } from './files-download.js';
import { fileSiteOf as defaultFileSiteOf } from './files-site.js';
import { type FilesBudget, type FilesRequest, filesRequestOf, handleFiles } from './files-handlers.js';
import { HttpRefusal, bearerOf, sendJson } from './wire.js';

/** The procedure name a key class is asked about (key-classes.ts): an extension key may not upload. */
export const FILES_PROCEDURE = 'files.write';
/** The same for a download (slice 4d): an extension key may not read stored files either. */
export const FILES_READ_PROCEDURE = 'files.read';

/** What a request needs of the caller's grant: reading for a download, writing for everything else. */
const actionOf = (request: FilesRequest) => (request.kind === 'download' ? FILES_READ_PROCEDURE : FILES_PROCEDURE);

export interface FilesRoutesOptions {
  runtime: CoreRuntime;
  publicOrigin: string;
  grantOf(token: string): Grant | null;
  mayCall?(token: string, procedure: string): boolean;
  /** The site as uploads need it; default: its store and `files` setting, this process's scratch (files-site.ts). */
  fileSiteOf?(site: CoreSite): Promise<FileSite>;
  partBytes?: number;
  /** The checks of large files; the listener owns them and ends them when it closes (server.ts). */
  largeChecks: LargeChecking;
  /** The pool that checks whole files; default: the process's (tests bring one of their own). */
  checkPool?: CheckRun['pool'];
  /** A `stream` file over this size is large (check-format.ts isLargeStream); tests lower it to use small files. */
  largeOver?: number;
  /** The bytes of originals' bodies held at once (body-budget.ts); default: a budget of this listener's own. */
  originalBodies?: BodyBudget;
  now?(): number;
}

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

// The grant of the request's bearer key, or the refusal.
function grantFor(req: IncomingMessage, options: FilesRoutesOptions, procedure: string): Grant {
  const token = bearerOf(req);
  if (token === null) throw refusal('UNAUTHORIZED', 'unauthorized', 'Send a sign-in key as a bearer token.');
  const grant = options.grantOf(token);
  if (grant === null) {
    throw refusal('TOKEN_INVALID', 'unauthorized', 'The sign-in token is not valid, has expired or was revoked.');
  }
  if (!(options.mayCall?.(token, procedure) ?? true)) {
    throw refusal('KEY_FORBIDS', 'forbidden', 'This sign-in key may not read or upload files; use the CLI.');
  }
  return grant;
}

/** How long a client waits before it sends a request again that found every check thread busy, in seconds. */
const CHECK_RETRY_AFTER_S = 5;

// A check without a verdict: nothing was stored and nothing refused, so the same request may be sent again.
function sendUnfinished(res: ServerResponse, { code, message }: CheckUnfinished): void {
  const again = code === 'FILE_CHECK_BUSY' ? { retryAfter: CHECK_RETRY_AFTER_S } : {};
  sendJson(res, 503, { error: { code, message, ...again } });
}

// Writes the refusal of a failed request; a body nobody read is drained, so the connection stays usable.
function sendFailure(req: IncomingMessage, res: ServerResponse, error: unknown, runtime: CoreRuntime): void {
  if (!req.complete) req.resume();
  if (res.headersSent || error instanceof ClientGone) return void res.destroy();
  if (error instanceof CheckUnfinished) return sendUnfinished(res, error);
  if (error instanceof UploadProblem) {
    if (typeof error.detail.retryAfter === 'number') res.setHeader('Retry-After', String(error.detail.retryAfter));
    return sendJson(res, error.status, { error: { code: error.code, message: error.message, ...error.detail } });
  }
  if (error instanceof HttpRefusal) {
    return sendJson(res, error.status, { error: { code: error.code, message: error.message } });
  }
  const failure = toCoreFailure(error);
  const { code, message, category } = failure.coreError;
  if (category === 'internal')
    runtime.logDetail(`files ${req.method} failed: ${String((failure.cause as Error)?.stack ?? failure)}`);
  sendJson(res, STATUS_BY_CATEGORY[category], { error: { code, message } });
}

/** The work of one request: the site, the settings and who asks. */
async function contextFor(
  req: IncomingMessage,
  request: FilesRequest,
  options: FilesRoutesOptions,
  { limits, signal }: { limits: Limits; signal: AbortSignal },
) {
  const grant = grantFor(req, options, actionOf(request));
  if (!limits[request.budget].hit(grant.principal)) {
    throw refusal('RATE_LIMITED', 'busy', 'Too many file requests from this key; wait a minute.');
  }
  const site = await requireSiteAccess({ runtime: options.runtime, grant }, request.site, actionOf(request));
  const fileSite = await (options.fileSiteOf ?? ((each) => defaultFileSiteOf(options.runtime, each)))(site);
  const partBytes = options.partBytes ?? DEFAULT_PART_BYTES;
  const settings = { partBytes, verifyExisting: verifyExistingOf(undefined), now: options.now ?? Date.now };
  const run: CheckRun = {
    signal,
    whenBusy: 'refuse',
    ...(options.checkPool ? { pool: options.checkPool } : {}),
    ...(options.largeOver === undefined ? {} : { largeOver: options.largeOver }),
  };
  const { largeChecks } = options;
  return { site: fileSite, settings, principal: grant.principal, run, largeChecks } satisfies UploadContext;
}

/** The rate limits per key, by budget: per server process (src/shared/rate-limit.ts). */
type Limits = Record<FilesBudget, RateLimit>;

/**
 * 120 batch checks and whole files a minute; 600 session requests (a part of 16 MiB each is 9.6 GB a minute, far above
 * any normal upload, while a client that sends rejected parts over and over is stopped).
 */
const rateLimits = (): Limits => ({ files: new RateLimit(120, 60_000), sessions: new RateLimit(600, 60_000) });

const STORAGE_MOVED = new UploadProblem(
  503,
  'STORAGE_MOVED',
  "The site's storage changed while the file was stored; ask the batch check again and upload it again.",
);

const FILES_CHANGED = new UploadProblem(
  503,
  'FILES_SETTINGS_CHANGED',
  "The site's file settings changed while the request ran; ask the batch check again.",
);

/** The statuses that say a file is stored, accepted or not. */
const STORED: readonly unknown[] = ['present', 'verifying', 'unverified'];

// Whether an answer says some file is stored: a whole-file PUT or a completion, or a batch with a stored object.
function saysStored(answer: unknown): boolean {
  const { status, objects } = (answer ?? {}) as { status?: unknown; objects?: unknown };
  if (STORED.includes(status)) return true;
  return Array.isArray(objects) && objects.some((object) => STORED.includes((object as { status?: unknown })?.status));
}

/** An answer that a file is stored counts only while the site's store, kinds and limits are the ones it used. */
async function requireSameSite(context: UploadContext, answer: unknown): Promise<void> {
  if (!saysStored(answer)) return;
  const changed = await context.site.changed?.();
  if (changed === 'storage') throw STORAGE_MOVED;
  if (changed === 'files') throw FILES_CHANGED;
}

// A download answers the bytes, not JSON (files-download.ts).
async function downloaded(res: ServerResponse, context: UploadContext, request: { sha256: string; ext: string }) {
  await sendDownload(res, context, request);
  return true;
}

export function filesRoutes(options: FilesRoutesOptions) {
  checkPartBytes(options.partBytes ?? DEFAULT_PART_BYTES);
  const limits = rateLimits();
  const bodies = options.originalBodies ?? new BodyBudget();
  return async function handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    const request = filesRequestOf(req.method ?? 'GET', pathname);
    if (request === null) return false;
    const signal = goneSignal(res);
    try {
      const context = await contextFor(req, request, options, { limits, signal });
      if (request.kind === 'download') return await downloaded(res, context, request);
      const answer = await handleFiles(req, request, context, { origin: options.publicOrigin, bodies });
      await requireSameSite(context, answer);
      sendJson(res, 200, answer);
    } catch (error) {
      sendFailure(req, res, error, options.runtime);
    }
    return true;
  };
}
