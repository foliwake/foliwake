// The files of the deployed site that are no images, in `foliwake dev --remote`: recordings, tables, map layers,
// indexed files and files that are only downloaded (`/media/<sha256>.<ext>`). Each is passed on as it comes, whatever
// its size: the browser's range and ETag go to the site when they have the one form a player sends, and what the site
// answers about the bytes (status, length, range, ETag) comes back. The type and the policy of a kind are this
// engine's own (release-formats), never what the site said, so no answer is shown or run that should only be
// downloaded. An answer that does not fit the request is not passed on (remote-file-checks.ts).
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { RANGES_ONLY_REFUSAL } from '@foliwake/origin/server';
import { DATA_FILE_TYPES, dataFileHeaders } from '@foliwake/release-formats/data-files';
import { downloadOnlyHeaders, isDownloadOnly } from '@foliwake/release-formats/download-only';
import { normalizedByteRange, piecesOf } from '@foliwake/versioned-repository/store';

import type { IdleWatch } from '../shared/idle-watch.js';
import { watchedPieces } from '../shared/watched-pieces.js';
import { BASE_HEADERS, NotFound } from './local-code.js';
import { REDIRECT_STATUSES, REMOTE_MEDIA_CACHE, remoteUrl } from './remote-dev-helpers.js';
import type { mediaRefusalStep } from './remote-dev-serve.js';
import type { RemoteCore, ResponseSteps, UpstreamSteps, redirectStep } from './remote-dev-steps.js';
import { errorReason, readLimited } from './remote-fetch.js';
import { type AskedFile, type CheckedAnswer, checkedAnswer, ofLength } from './remote-file-checks.js';

const SHA256_ETAG = /^"[0-9a-f]{64}"$/;

const matching = (value: unknown, form: RegExp): string | null =>
  typeof value === 'string' && form.test(value) ? value : null;

/**
 * What of a browser's request is told to the site: one range and an ETag. Any other range is no range to an origin
 * either, and the whole file is asked for; so is a range whose `If-Range` is of another form, and one of a HEAD.
 */
export function askedOf({ method, headers }: Pick<IncomingMessage, 'method' | 'headers'>): AskedFile {
  const ifRange = matching(headers['if-range'], SHA256_ETAG);
  const ifNoneMatch = matching(headers['if-none-match'], SHA256_ETAG);
  const isRangeSure = method !== 'HEAD' && (headers['if-range'] === undefined || ifRange !== null);
  const range = isRangeSure ? normalizedByteRange(headers.range) : null;
  return {
    method: method === 'HEAD' ? 'HEAD' : 'GET',
    headers: {
      'Accept-Encoding': 'identity', // the length and the range are those of the file itself
      ...(range === null ? {} : { Range: range }),
      ...(range === null || ifRange === null ? {} : { 'If-Range': ifRange }),
      ...(ifNoneMatch === null ? {} : { 'If-None-Match': ifNoneMatch }),
    },
  };
}

/** The answers about the file; any other is a refusal. */
const ABOUT_THE_FILE = new Set([200, 206, 304, 416]);

/** What an answer says of the bytes, once it was compared with the request (remote-file-checks.ts). */
type Fitting = Extract<CheckedAnswer, { why: null }>;

function headersOfTheBytes({ headers }: Response, { length, contentRange }: Fitting): OutgoingHttpHeaders {
  const etag = matching(headers.get('etag'), SHA256_ETAG);
  return {
    ...(length === null ? {} : { 'Content-Length': length }),
    ...(contentRange === null ? {} : { 'Content-Range': contentRange }),
    ...(headers.get('accept-ranges') === 'bytes' ? { 'Accept-Ranges': 'bytes' } : {}),
    ...(etag === null ? {} : { ETag: etag }),
  };
}

/** A refusal of a range is kept nowhere, and neither is what the site itself lets nobody keep. */
function cachingOf({ status, headers }: Response): string {
  const isKept = status !== 416 && !/\bno-store\b/i.test(headers.get('cache-control') ?? '');
  return isKept ? REMOTE_MEDIA_CACHE : 'no-store';
}

const extensionOf = (path: string): string => path.slice(path.lastIndexOf('.'));
const sha256Of = (path: string): string => path.slice(path.lastIndexOf('/') + 1, path.lastIndexOf('.'));

const typeOf = (extension: string): string => DATA_FILE_TYPES[extension] ?? 'application/octet-stream';

function answerHeaders(path: string, response: Response, fitting: Fitting, channel: string): OutgoingHttpHeaders {
  const extension = extensionOf(path);
  const caching = { 'Cache-Control': cachingOf(response), 'X-Foliwake-Remote': channel };
  const own = { ...BASE_HEADERS, ...headersOfTheBytes(response, fitting), ...caching };
  if (isDownloadOnly(extension)) return downloadOnlyHeaders(own);
  if (response.status === 416) return own;
  return { ...own, ...dataFileHeaders(extension), 'Content-Type': typeOf(extension) };
}

/** The type the site gave a file when it is not that of its extension: then something else than the file came. */
function otherType(path: string, { status, headers }: Response): string | null {
  if (status !== 200 && status !== 206) return null;
  const essence = (type: string) => type.split(';', 1)[0]!.trim().toLowerCase();
  const declared = essence(headers.get('content-type') ?? '');
  return declared === '' || declared === essence(typeOf(extensionOf(path))) ? null : declared;
}

/** The answer compared with the request, by its type and by what it says of the bytes. */
function checkedFile(path: string, asked: AskedFile, response: Response): CheckedAnswer {
  const declared = otherType(path, response);
  if (declared !== null) return { why: `it sent ${declared} for a ${extensionOf(path)} file` };
  return checkedAnswer(asked, { sha256: sha256Of(path), extension: extensionOf(path) }, response);
}

/** Whether a 403 is the answer of a site that sends a large file in parts only, and no refused sign-in. */
async function isPartsOnly(response: Response): Promise<boolean> {
  if (response.status !== 403 || !response.headers.get('content-type')?.startsWith('text/plain')) return false;
  const text = await readLimited(response, RANGES_ONLY_REFUSAL.length).catch(() => null);
  return text?.toString('utf8') === RANGES_ONLY_REFUSAL;
}

type FileSteps = Pick<UpstreamSteps, 'fetchRemote' | 'dropCancelled'> &
  Pick<ResponseSteps, 'send' | 'sendText'> &
  Pick<ReturnType<typeof redirectStep>, 'redirect'> &
  Pick<ReturnType<typeof mediaRefusalStep>, 'refuseMedia'>;

/** How one request waits for the site: `cancelled` when the browser left, or the server stops. */
interface Waiting {
  watch: IdleWatch;
  cancelled: () => boolean;
}

export function fileStep(core: RemoteCore, steps: FileSteps) {
  const { channel, origin, say } = core;
  const { fetchRemote, dropCancelled, send, sendText, redirect, refuseMedia } = steps;
  const silent = () => new DOMException('nothing came', 'TimeoutError');

  /** The pieces of a body. A failure is told here, while it is still known that the browser did not cause it. */
  async function* bodyPieces(path: string, response: Response, length: number | null, wait: Waiting) {
    const { watch, cancelled } = wait;
    try {
      yield* ofLength(
        watchedPieces(async () => piecesOf(response.body!, watch.signal), watch, silent),
        length,
      );
    } catch (error) {
      if (!cancelled()) say(`${channel} at ${origin}: ${path} was cut off: ${errorReason(error)}`);
      throw error;
    }
  }

  /** Passes the body on; one that ends early ends the answer early, so nobody takes it for the whole. */
  async function passOn(res: ServerResponse, path: string, response: Response, fitting: Fitting, wait: Waiting) {
    res.writeHead(response.status, answerHeaders(path, response, fitting, channel));
    const pieces = Readable.from(bodyPieces(path, response, fitting.length, wait));
    await pipeline(pieces, res).catch(() => dropCancelled(res));
  }

  async function answerFile(
    res: ServerResponse,
    path: string,
    response: Response,
    asked: AskedFile,
    wait: Waiting,
  ): Promise<void> {
    const checked = checkedFile(path, asked, response);
    if (checked.why !== null) {
      void response.body?.cancel().catch(() => {});
      const text = `${channel} at ${origin} did not answer for ${path} as it should: ${checked.why}`;
      say(text);
      return sendText(res, 502, `${text}.\n`, asked.method);
    }
    const hasBody = asked.method === 'GET' && (response.status === 200 || response.status === 206);
    if (hasBody && response.body !== null) return passOn(res, path, response, checked, wait);
    void response.body?.cancel().catch(() => {});
    send(res, response.status, answerHeaders(path, response, checked, channel), '', asked.method);
  }

  async function serveFile(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    watch: IdleWatch,
    cancelled: () => boolean,
  ): Promise<void> {
    const url = remoteUrl(origin, path, '');
    if (url === null) throw new NotFound();
    const asked = askedOf(req);
    const { method } = asked;
    let response: Response;
    try {
      response = await watch.during(() => fetchRemote(url, 'file', req, watch.signal, asked), silent);
    } catch (error) {
      if (cancelled()) return dropCancelled(res);
      say(`${channel} unavailable at ${origin} for ${path}: ${errorReason(error)}`);
      return sendText(res, 502, `${channel} unavailable at ${origin}: ${errorReason(error)}.\n`, method);
    }
    if (REDIRECT_STATUSES.has(response.status)) return redirect(res, response, url, method, 'media');
    if (ABOUT_THE_FILE.has(response.status)) return answerFile(res, path, response, asked, { watch, cancelled });
    if (await watch.during(() => isPartsOnly(response), silent)) return sendText(res, 403, RANGES_ONLY_REFUSAL, method);
    return refuseMedia(res, response, path, method);
  }
  return { serveFile };
}
