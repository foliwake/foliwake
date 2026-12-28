// The files of the deployed site that are no images, in `foliwake dev --remote`: recordings, tables, map layers, indexed
// files and files that are only downloaded (`/media/<sha256>.<ext>`). Each is passed on as it comes, whatever its size:
// the browser's range and ETag go to the site when they have the one form a player sends, and what the site answers
// about the bytes (status, length, range, ETag) comes back. The type and the policy of a kind are this engine's own
// (release-formats), never what the site said, so no answer is shown or run that should only be downloaded.
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { RANGES_ONLY_REFUSAL } from '@foliwake/origin/server';
import { DATA_FILE_TYPES, dataFileHeaders } from '@foliwake/release-formats/data-files';
import { downloadOnlyHeaders, isDownloadOnly } from '@foliwake/release-formats/download-only';
import { piecesOf } from '@foliwake/versioned-repository/store';

import type { IdleWatch } from '../shared/idle-watch.js';
import { watchedPieces } from '../shared/watched-pieces.js';
import { NotFound } from './local-code.js';
import { REDIRECT_STATUSES, REMOTE_MEDIA_CACHE, remoteUrl } from './remote-dev-helpers.js';
import type { mediaRefusalStep } from './remote-dev-serve.js';
import type { Method, RemoteCore, ResponseSteps, UpstreamSteps, redirectStep } from './remote-dev-steps.js';
import { errorReason, readLimited } from './remote-fetch.js';

const ONE_RANGE = /^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/;
const SHA256_ETAG = /^"[0-9a-f]{64}"$/;

const matching = (value: unknown, form: RegExp): string | null =>
  typeof value === 'string' && form.test(value) ? value : null;

/**
 * What of a browser's request is told to the site: one range and an ETag. Anything else is left out, and the whole file
 * is asked for; so is a range whose `If-Range` is of another form.
 */
export function fileRequestHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const range = matching(headers.range, ONE_RANGE);
  const ifRange = matching(headers['if-range'], SHA256_ETAG);
  const ifNoneMatch = matching(headers['if-none-match'], SHA256_ETAG);
  const isRangeSure = headers['if-range'] === undefined || ifRange !== null;
  return {
    'Accept-Encoding': 'identity', // the length and the range are those of the file itself
    ...(range !== null && isRangeSure ? { Range: range } : {}),
    ...(range !== null && ifRange !== null ? { 'If-Range': ifRange } : {}),
    ...(ifNoneMatch === null ? {} : { 'If-None-Match': ifNoneMatch }),
  };
}

/** The answers about the file; any other is a refusal. */
const ABOUT_THE_FILE = new Set([200, 206, 304, 416]);

/** The headers that say something of the bytes, each only in its own form. */
const OF_THE_BYTES: readonly (readonly [string, RegExp])[] = [
  ['Content-Length', /^\d{1,16}$/],
  ['Content-Range', /^bytes (?:\d{1,16}-\d{1,16}|\*)\/\d{1,16}$/],
  ['Accept-Ranges', /^bytes$/],
  ['ETag', SHA256_ETAG],
];

const isEncoded = (headers: Headers): boolean => (headers.get('content-encoding') ?? 'identity') !== 'identity';

function headersOfTheBytes({ status, headers }: Response): Record<string, string> {
  const told = OF_THE_BYTES.flatMap(([name, form]) => {
    const value = matching(headers.get(name), form);
    return value === null ? [] : [[name, value] as const];
  });
  const picked = Object.fromEntries(told);
  // The length was that of the encoded bytes, or of the page that went with a refusal.
  if (status === 416 || isEncoded(headers)) delete picked['Content-Length'];
  return picked;
}

/** A refusal of a range is kept nowhere, and neither is what the site itself lets nobody keep. */
function cachingOf({ status, headers }: Response): string {
  const isKept = status !== 416 && !/\bno-store\b/i.test(headers.get('cache-control') ?? '');
  return isKept ? REMOTE_MEDIA_CACHE : 'no-store';
}

const extensionOf = (path: string): string => path.slice(path.lastIndexOf('.'));

const typeOf = (extension: string): string => DATA_FILE_TYPES[extension] ?? 'application/octet-stream';

function answerHeaders(path: string, response: Response, channel: string): OutgoingHttpHeaders {
  const extension = extensionOf(path);
  const caching = { 'Cache-Control': cachingOf(response), 'X-Foliwake-Remote': channel };
  const own = { ...headersOfTheBytes(response), ...caching };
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
  async function* bodyPieces(path: string, body: ReadableStream<Uint8Array>, { watch, cancelled }: Waiting) {
    try {
      yield* watchedPieces(async () => piecesOf(body, watch.signal), watch, silent);
    } catch (error) {
      if (!cancelled()) say(`${channel} at ${origin}: ${path} was cut off: ${errorReason(error)}`);
      throw error;
    }
  }

  /** Passes the body on; one that ends early ends the answer early, so nobody takes it for the whole. */
  async function passOn(res: ServerResponse, path: string, response: Response, wait: Waiting): Promise<void> {
    res.writeHead(response.status, answerHeaders(path, response, channel));
    const pieces = Readable.from(bodyPieces(path, response.body!, wait));
    await pipeline(pieces, res).catch(() => dropCancelled(res));
  }

  async function answerFile(
    res: ServerResponse,
    path: string,
    response: Response,
    method: Method,
    wait: Waiting,
  ): Promise<void> {
    const declared = otherType(path, response);
    if (declared !== null) {
      void response.body?.cancel().catch(() => {});
      const text = `${channel} at ${origin} returned ${declared} for a ${extensionOf(path)} file.\n`;
      return sendText(res, 502, text, method);
    }
    const hasBody = method !== 'HEAD' && (response.status === 200 || response.status === 206);
    if (hasBody && response.body !== null) return passOn(res, path, response, wait);
    void response.body?.cancel().catch(() => {});
    send(res, response.status, answerHeaders(path, response, channel), '', method);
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
    const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
    const asked = { method, headers: fileRequestHeaders(req.headers) } as const;
    let response: Response;
    try {
      response = await watch.during(() => fetchRemote(url, 'file', req, watch.signal, asked), silent);
    } catch (error) {
      if (cancelled()) return dropCancelled(res);
      say(`${channel} unavailable at ${origin} for ${path}: ${errorReason(error)}`);
      return sendText(res, 502, `${channel} unavailable at ${origin}: ${errorReason(error)}.\n`, method);
    }
    if (REDIRECT_STATUSES.has(response.status)) return redirect(res, response, url, method, 'media');
    if (ABOUT_THE_FILE.has(response.status)) return answerFile(res, path, response, method, { watch, cancelled });
    if (await watch.during(() => isPartsOnly(response), silent)) return sendText(res, 403, RANGES_ONLY_REFUSAL, method);
    return refuseMedia(res, response, path, method);
  }
  return { serveFile };
}
