// What each request under `/api/sites/<site>/files/` and `/api/sites/<site>/media/files/` is, and its work
// (files-routes.ts checks who asks first). The first are the data files of sources, the second the files of the media
// catalog: the same uploads, judged by other rules (src/files/upload/catalog-files.ts).
import type { IncomingMessage } from 'node:http';

import { type UploadLinks, answerBatch, batchObjects } from '../files/upload/batch.js';
import { holdingBody } from '../files/upload/body-budget.js';
import { type UploadPurpose, declareWholeFor } from '../files/upload/catalog-files.js';
import { completeUpload } from '../files/upload/complete.js';
import type { UploadContext } from '../files/upload/context.js';
import type { DeclaredFile } from '../files/upload/declared.js';
import { isOriginal } from '../files/upload/originals.js';
import { receivePart } from '../files/upload/parts.js';
import { UploadProblem } from '../files/upload/problems.js';
import { abortUpload, openSessionOf, sessionOf, sessionStatus } from '../files/upload/session-state.js';
import { storeSingle } from '../files/upload/single.js';
import { readJson } from './wire.js';

/** What a path and method below the files of a site name. */
type Routed =
  | { kind: 'batch' }
  | { kind: 'single' | 'download'; sha256: string; ext: string }
  | { kind: 'status' | 'abort' | 'complete'; id: string }
  | { kind: 'part'; id: string; n: number }
  | { kind: 'none'; allowed: string };

/** Which rate limit counts a request: checks and whole files, or the requests of sessions (parts and the rest). */
export type FilesBudget = 'files' | 'sessions';

/** One request of the files of a site. */
export type FilesRequest = { site: string; purpose: UploadPurpose; budget: FilesBudget } & Routed;

type SingleRequest = { sha256: string; ext: string };

const FILES_PATH = /^\/api\/sites\/([^/]+)\/(files|media\/files)\/(.+)$/;
const PURPOSES: Readonly<Record<string, UploadPurpose>> = { files: 'sources', 'media/files': 'catalog' };
const PATHS: Readonly<Record<UploadPurpose, string>> = { sources: 'files', catalog: 'media/files' };
const SINGLE = /^([0-9a-f]{64})(\.[a-z0-9]{1,16})$/;
const SESSION = /^uploads\/([^/]+)$/;
const PART = /^uploads\/([^/]+)\/parts\/([1-9][0-9]{0,4})$/;
const COMPLETE = /^uploads\/([^/]+)\/complete$/;

/** A batch body: a thousand objects of about a hundred bytes each. */
const MAX_BATCH_BODY = 512 * 1024;

/** A file of the catalog is read by its item and version (media-routes.ts), so only uploads are there. */
function routeFor(purpose: UploadPurpose, method: string, rest: string): Routed {
  const routed = routeOf(method, rest);
  const isRead = purpose === 'catalog' && routed.kind === 'download';
  return isRead ? { kind: 'none', allowed: 'PUT' } : routed;
}

// The route a path and method name; `none` with the methods the path takes, or for no route at all.
function routeOf(method: string, rest: string): Routed {
  const single = SINGLE.exec(rest);
  const session = SESSION.exec(rest);
  const part = PART.exec(rest);
  const complete = COMPLETE.exec(rest);
  if (rest === 'batch') return method === 'POST' ? { kind: 'batch' } : { kind: 'none', allowed: 'POST' };
  if (single && (method === 'PUT' || method === 'GET'))
    return { kind: method === 'PUT' ? 'single' : 'download', sha256: single[1]!, ext: single[2]! };
  if (single) return { kind: 'none', allowed: 'GET, PUT' };
  if (session && method === 'GET') return { kind: 'status', id: session[1]! };
  if (session && method === 'DELETE') return { kind: 'abort', id: session[1]! };
  if (session) return { kind: 'none', allowed: 'GET, DELETE' };
  if (part)
    return method === 'PUT' ? { kind: 'part', id: part[1]!, n: Number(part[2]) } : { kind: 'none', allowed: 'PUT' };
  if (complete) return method === 'POST' ? { kind: 'complete', id: complete[1]! } : { kind: 'none', allowed: 'POST' };
  return { kind: 'none', allowed: '' };
}

/** The request a method and path name; null when the path is not one of the files of a site. */
export function filesRequestOf(method: string, pathname: string): FilesRequest | null {
  const match = FILES_PATH.exec(pathname);
  if (!match) return null;
  let site: string;
  try {
    site = decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
  const purpose = PURPOSES[match[2]!]!;
  const routed = routeFor(purpose, method, match[3]!);
  const budget: FilesBudget = ['batch', 'single', 'download'].includes(routed.kind) ? 'files' : 'sessions';
  return { site, purpose, budget, ...routed } as FilesRequest;
}

/** The request's Content-Length, required (no chunked bodies): a body is held to its declared size. */
function contentLength(req: IncomingMessage): number {
  const value = req.headers['content-length'];
  const length = value === undefined ? NaN : Number(value);
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new UploadProblem(411, 'LENGTH_REQUIRED', 'Send the body with a Content-Length.');
  }
  return length;
}

async function readBody(req: IncomingMessage, length: number): Promise<Buffer> {
  const body = Buffer.alloc(length);
  let at = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    if (at + chunk.byteLength > length)
      throw new UploadProblem(400, 'BODY_TOO_LONG', 'The body is longer than declared.');
    chunk.copy(body, at);
    at += chunk.byteLength;
  }
  if (at !== length) throw new UploadProblem(400, 'BODY_INCOMPLETE', `The body ended after ${at} of ${length} bytes.`);
  return body;
}

function linksOf(publicOrigin: string, { site, purpose }: UploadContext): UploadLinks {
  const base = `${publicOrigin}/api/sites/${encodeURIComponent(site.id)}/${PATHS[purpose]}`;
  return {
    single: (file: DeclaredFile) => `${base}/${file.sha256}${file.format.ext}`,
    session: (id: string) => `${base}/uploads/${id}`,
  };
}

async function batch(req: IncomingMessage, context: UploadContext, publicOrigin: string) {
  const request = batchObjects(await readJson(req, MAX_BATCH_BODY));
  if (typeof request === 'string') throw new UploadProblem(400, 'BATCH_INVALID', request);
  return answerBatch(context, linksOf(publicOrigin, context), request.objects, request.operation);
}

async function single(req: IncomingMessage, context: UploadContext, request: SingleRequest) {
  const bytes = contentLength(req);
  const declared = declareWholeFor(context.purpose, context.site, { ...request, bytes });
  if (!declared.ok) throw new UploadProblem(422, declared.refusal.code, declared.refusal.message);
  const { file } = declared;
  // Outside of the catalog's uploads an original is always sent whole: its kind's limit, checked above, and the budget
  // of bodies bound what is held.
  const isAnySize = context.purpose === 'sources' && isOriginal(file);
  if (!isAnySize && bytes > context.settings.partBytes) {
    throw new UploadProblem(
      413,
      'UPLOAD_USE_PARTS',
      'A file larger than one part is uploaded in parts; ask the batch check.',
    );
  }
  const store = async () => storeSingle(context, file, await readBody(req, file.bytes));
  const outcome = await holdingBody(context.bodies, file.bytes, store);
  if (outcome.status === 'refused') throw new UploadProblem(422, outcome.refusal.code, outcome.refusal.message);
  return outcome;
}

const PART_SHA256 = /^[0-9a-f]{64}$/;

async function part(req: IncomingMessage, context: UploadContext, request: { id: string; n: number }) {
  const sha256 = String(req.headers['x-part-sha256'] ?? '').toLowerCase();
  if (!PART_SHA256.test(sha256)) throw new UploadProblem(400, 'PART_SHA256_REQUIRED', 'Send X-Part-Sha256.');
  const part = { n: request.n, bytes: contentLength(req), sha256 };
  return receivePart(context, request.id, part, req);
}

// A session's state; an open one as far as this server holds its parts (the part to send next).
async function status(context: UploadContext, id: string) {
  const found = await sessionOf(context, id);
  if (found.value.state !== 'open') return sessionStatus(found.value);
  try {
    return sessionStatus((await openSessionOf(context, id)).value);
  } catch (error) {
    // Completed while it was looked at (its object was found stored): its state now.
    if (!(error instanceof UploadProblem) || error.code !== 'UPLOAD_COMPLETE') throw error;
    return sessionStatus((await sessionOf(context, id)).value);
  }
}

/** The answer of one request (JSON); a refusal throws UploadProblem or a core refusal. */
export async function handleFiles(req: IncomingMessage, request: FilesRequest, context: UploadContext, origin: string) {
  switch (request.kind) {
    case 'batch':
      return batch(req, context, origin);
    case 'single':
      return single(req, context, request);
    case 'download':
      throw new Error('a download is sent by sendDownload (files-download.ts), not answered as JSON');
    case 'status':
      return status(context, request.id);
    case 'part':
      return part(req, context, request);
    case 'complete':
      return completeUpload(context, request.id);
    case 'abort':
      return abortUpload(context, request.id);
    case 'none':
      throw request.allowed === ''
        ? new UploadProblem(404, 'NOT_FOUND', 'There is no such route.')
        : new UploadProblem(405, 'METHOD_NOT_ALLOWED', `Use ${request.allowed}.`);
  }
}
