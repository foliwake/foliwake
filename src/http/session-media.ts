// The files of Media for a browser signed in to the dashboard (docs/contracts/media-catalog.md §12), outside the 1 MB
// RPC:
//
//   PUT …/api/sites/<site>/files/<sha256>.<ext>                                  an original, as with a sign-in key
//   *   …/api/sites/<site>/media/files/…                                         each step of an upload for Media
//   GET …/api/sites/<site>/media/items/<id>/versions/<n>/thumb/<grid|detail>     a small picture of a version
//   GET …/api/sites/<site>/media/items/<id>/versions/<n>                         the file of a version, to keep
//
// The dashboard's listener (src/admin/server.ts) has checked the session, its CSRF header and the origin before. Only
// the file of a version may be asked for without that header, by a player of the dashboard (player-request.ts). Core
// checks the role: `files.write` for an original, `media.write` for the uploads of the catalog, `media.read` for a
// thumbnail and the file of a version. Nothing else of the files API answers a session.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { CODE_ASSET_TYPES, codeFileHeaders } from '@foliwake/release-formats/code-files';

import { refusal } from '../core/errors.js';
import type { Grant } from '../core/grants.js';
import { type OriginalRequest, findOriginal } from '../core/media/original.js';
import { type ThumbnailRequest, thumbnailOf } from '../core/media/thumbnail.js';
import type { CoreRuntime } from '../core/runtime.js';
import { originalKindFor } from '../files/kinds.js';
import type { LargeChecking } from '../files/upload/large-checks.js';
import { UploadProblem } from '../files/upload/problems.js';
import { isThumbnailProfile } from '../media/thumbnail.js';
import { goneSignal } from '../shared/gone-signal.js';
import { RateLimit } from '../shared/rate-limit.js';
import type { FilesLimits } from './files-limits.js';
import { sendFilesFailure } from './files-failure.js';
import { type FilesRequest, filesRequestOf } from './files-handlers.js';
import { filesHandler } from './files-routes.js';
import { ORIGINALS_PER_MINUTE, originalAsked } from './media-routes.js';
import { sendOriginal } from './original-answer.js';
import { isForPlayer, playerElementOf } from './player-request.js';

const MEDIA_PATH = /^\/api\/sites\/[^/]+\/(?:files|media)\//;
const THUMBNAIL = /^\/api\/sites\/([^/]+)\/media\/items\/([a-z0-9_]{1,40})\/versions\/([1-9]\d{0,8})\/thumb\/([a-z]+)$/;

/** Whether a path of the dashboard's listener is one of these routes. */
export const isSessionMediaPath = (pathname: string): boolean => MEDIA_PATH.test(pathname);

/** Whether a request to these routes needs the CSRF header: all but that of a player for the file of a version. */
export function needsCsrf(req: IncomingMessage, pathname: string): boolean {
  const isPlaying = playerElementOf(req) !== null && originalAsked(pathname) !== null;
  return isSessionMediaPath(pathname) && !isPlaying;
}

const noRoute = () => new UploadProblem(404, 'NOT_FOUND', 'There is no such route.');

/** The steps of an upload. A download is none of them, nor is an address without a route. */
const UPLOAD_STEPS: ReadonlySet<FilesRequest['kind']> = new Set([
  'batch',
  'single',
  'status',
  'part',
  'complete',
  'abort',
]);

const isOriginal = (request: FilesRequest): boolean =>
  request.kind === 'single' && originalKindFor(request.ext) !== null;

/** The upload a request is a step of: of an original, or of any file for the catalog; null for any other request. */
function uploadAsked(method: string, pathname: string): FilesRequest | null {
  const request = filesRequestOf(method, pathname);
  if (request === null) return null;
  const isOffered = request.purpose === 'catalog' ? UPLOAD_STEPS.has(request.kind) : isOriginal(request);
  return isOffered ? request : null;
}

/** Whether a request cancels an upload: the one `DELETE` the dashboard's listener takes. */
export const isUploadCancel = (method: string, pathname: string): boolean =>
  method === 'DELETE' && uploadAsked(method, pathname)?.kind === 'abort';

function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function thumbnailAsked(method: string, pathname: string): ThumbnailRequest | null {
  const match = method === 'GET' ? THUMBNAIL.exec(pathname) : null;
  if (match === null) return null;
  const [, name, item, version, profile] = match as unknown as [string, string, string, string, string];
  const site = decoded(name);
  if (site === null || !isThumbnailProfile(profile)) return null;
  return { site, item, version: Number(version), profile };
}

/** The browser keeps the picture and asks again every time, so a right that was taken away ends at the next look. */
const PRIVATE_PICTURE = { 'Cache-Control': 'private, no-cache', 'Cross-Origin-Resource-Policy': 'same-origin' };

export interface SessionMediaOptions {
  runtime: CoreRuntime;
  /** The limits of this server process, when another listener of it serves files too. */
  limits?: FilesLimits | undefined;
  /** The checks of large files; whoever opened them closes them. */
  largeChecks: LargeChecking;
  /** Originals one account may ask for in a minute. */
  originalsPerMinute?: number;
}

export function sessionMediaRoutes(options: SessionMediaOptions) {
  const { runtime, limits, largeChecks, originalsPerMinute = ORIGINALS_PER_MINUTE } = options;
  const originals = new RateLimit(originalsPerMinute, 60_000);
  const files = filesHandler({ runtime, largeChecks, ...(limits ? { limits } : {}) });

  async function thumbnail(req: IncomingMessage, res: ServerResponse, asked: ThumbnailRequest, grant: Grant) {
    const signal = goneSignal(res);
    const { etag, ext, bytes } = await thumbnailOf({ runtime, grant }, asked);
    const policy = { ...codeFileHeaders(ext), 'X-Content-Type-Options': 'nosniff' };
    const common = { ...PRIVATE_PICTURE, ...policy, ETag: etag };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, common);
      return void res.end();
    }
    const body = await bytes(signal);
    const entity = { 'Content-Type': CODE_ASSET_TYPES[ext], 'Content-Length': String(body.byteLength) };
    res.writeHead(200, { ...common, ...entity });
    res.end(body);
  }

  async function original(req: IncomingMessage, res: ServerResponse, asked: OriginalRequest, grant: Grant) {
    if (!originals.hit(grant.principal)) {
      throw refusal('RATE_LIMITED', 'busy', 'Too many requests for files from this account; wait a minute.');
    }
    const player = { isPlayer: isForPlayer(req), element: playerElementOf(req) };
    await sendOriginal(res, () => findOriginal({ runtime, grant }, asked), { asking: req, ...player });
  }

  async function picture(req: IncomingMessage, res: ServerResponse, pathname: string, grant: Grant) {
    const method = req.method ?? 'GET';
    const wanted = method === 'GET' ? originalAsked(pathname) : null;
    if (wanted !== null) return original(req, res, wanted, grant);
    const asked = thumbnailAsked(method, pathname);
    if (asked === null) throw noRoute();
    return thumbnail(req, res, asked, grant);
  }

  return async function handle(req: IncomingMessage, res: ServerResponse, pathname: string, grant: Grant) {
    const method = req.method ?? 'GET';
    const upload = uploadAsked(method, pathname);
    // Without an origin an answer names a path: the page may be open at another name of this server.
    if (upload !== null) return files(req, res, upload, { grantFor: () => grant, origin: '' });
    try {
      await picture(req, res, pathname, grant);
    } catch (error) {
      sendFilesFailure(req, res, error, runtime);
    }
  };
}
