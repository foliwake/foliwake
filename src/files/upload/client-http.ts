// One request of the files API (docs/contracts/files-api.md) with the sign-in key, for the clients of this folder:
// where the key may go, what an answer must look like, and how a refusal is told. Used by the upload client
// (client.ts), the wait for a check (client-check.ts) and the CLI's reads (src/files/local/server-files.ts).

import type { UploadPurpose } from './batch-answers.js';

export interface UploadClientOptions {
  /** The server's public origin, `https://foliwake.example`. */
  origin: string;
  site: string;
  /** What the files are for (catalog-files.ts); default: data files of sources. */
  purpose?: UploadPurpose;
  /** A sign-in key (Bearer); none in a browser, whose session is in a cookie. */
  token?: string;
  /** Sent with every request: the CSRF header of a session. */
  headers?: Readonly<Record<string, string>>;
  /** Ends the upload where it is, its requests and its waits; the server keeps the parts it has. */
  signal?: AbortSignal;
  fetch?: typeof globalThis.fetch;
  /** How long to wait for another caller's upload of the same file; default 30 minutes. */
  maxWaitMs?: number;
  /** How long to wait before asking again about such a file; default what the server says (`retryAfter`). */
  pollMs?: number;
  /** How long to wait for the server's check of a stored large file; default by its size (client-check.ts). */
  maxCheckMs?: number;
  /** A `stream` file over this size is large (check-format.ts isLargeStream); tests lower it to use small files. */
  largeOver?: number;
  /** Called after each part the server took (tests stop a client here). */
  onPart?(n: number, parts: number): void | Promise<void>;
  /** Called when a large file reaches its next stage, so that a command can say what takes so long. */
  onStage?(stage: UploadStage): void;
}

/**
 * What happens to a large file: it is read and hashed, checked whole on this computer, sent in parts, waits for a free
 * check on the server, or is checked there.
 */
export type UploadStage = 'hashing' | 'checking-here' | 'uploading' | 'waiting' | 'checking';

/** Where the uploads of this purpose are. */
export const filesUrl = ({ origin, site, purpose = 'sources' }: UploadClientOptions): string =>
  `${origin}/api/sites/${encodeURIComponent(site)}/${purpose === 'catalog' ? 'media/files' : 'files'}`;

/** A refusal of the server: its status, code and message, and the part to send next where it says one. */
export class UploadClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly nextPart?: number,
    /** How many seconds to wait before the same request is sent again. */
    readonly retryAfter?: number,
  ) {
    super(`${code}: ${message}`);
  }
}

/** The connection ended before the whole answer came: the server may have done what it was asked. */
export class AnswerLost extends UploadClientError {
  constructor(cause: unknown) {
    super(0, 'UPLOAD_ANSWER_LOST', "The connection ended before the server's answer arrived; try again.");
    this.cause = cause;
  }
}

/**
 * Whether the server may have done what it was asked although no answer of it says so: the answer was lost, or a server
 * or a proxy failed. A check without a verdict (FILE_CHECK_*) is an answer.
 */
export const isLost = (error: unknown): boolean =>
  error instanceof AnswerLost ||
  (error instanceof UploadClientError && error.status >= 500 && !error.code.startsWith('FILE_CHECK_'));

/** Waits; an abort ends the wait with its reason. */
export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const end = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', end);
      resolve();
    }, ms);
    signal?.addEventListener('abort', end, { once: true });
  });
}

/** How long a client waits in all for a busy server or another caller's upload. */
export const waitOf = (options: UploadClientOptions): number => options.maxWaitMs ?? 30 * 60 * 1000;

export const unexpectedAnswer = (status: number, what: string) =>
  new UploadClientError(status, 'UPLOAD_UNEXPECTED_ANSWER', `The server answered ${what}, not the upload API.`);

/**
 * The key goes only to the server it belongs to: an address the server names (an upload `href`) on another origin
 * is refused, as is anything but https or http. A session is answered with paths.
 */
export function ownUrl(options: UploadClientOptions, url: string): string {
  const parsed = new URL(url, options.origin);
  if (parsed.origin === new URL(options.origin).origin) return parsed.href;
  throw new UploadClientError(0, 'UPLOAD_FOREIGN_ADDRESS', 'The server named an upload address on another origin.');
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// The answer's JSON object: a whole 200 must be one (a proxy's HTML page is no answer of the upload API).
function answerOf(response: Response, text: string): Record<string, unknown> {
  const body = parsed(text);
  const isObject = body !== null && typeof body === 'object' && !Array.isArray(body);
  if (!isObject && response.ok) throw unexpectedAnswer(response.status, 'with something other than JSON');
  return isObject ? (body as Record<string, unknown>) : {};
}

/** The answers of a server that took nothing of the request and will take it later. */
const BUSY_CODES: ReadonlySet<string> = new Set(['FILE_CHECK_BUSY', 'FILE_UPLOADS_BUSY', 'RATE_LIMITED', 'STORE_BUSY']);

/** A limit counts the requests of a minute, and every try sends its body again: so not at once. In seconds. */
export const RATE_LIMIT_PAUSE_S = 15;

const pauseAfter = ({ code, retryAfter }: UploadClientError): number =>
  retryAfter ?? (code === 'RATE_LIMITED' ? RATE_LIMIT_PAUSE_S : 5);

/** How long to wait before the same request is sent again to a busy server, in ms; null: it is not busy. */
function busyFor(options: UploadClientOptions, error: unknown): number | null {
  if (!(error instanceof UploadClientError) || !BUSY_CODES.has(error.code)) return null;
  return options.pollMs ?? pauseAfter(error) * 1000;
}

/**
 * One request of the files API with the key, sent again while the server is busy checking other files, at most until
 * `waitUntil`.
 */
export async function call(
  options: UploadClientOptions,
  url: string,
  init: RequestInit = {},
  waitUntil: number = Date.now() + waitOf(options),
): Promise<Record<string, unknown>> {
  for (;;) {
    try {
      return await callOnce(options, url, init);
    } catch (error) {
      const wait = busyFor(options, error);
      if (wait === null || Date.now() + wait >= waitUntil) throw error;
      await sleep(wait, options.signal);
    }
  }
}

// The request and the whole of its answer. A connection that fails before or within the answer is AnswerLost; an abort
// by the caller stays what it is.
async function send(options: UploadClientOptions, url: string, init: RequestInit) {
  const signals = [init.signal, options.signal].filter((each) => each != null);
  const signal = signals.length === 0 ? null : AbortSignal.any(signals);
  try {
    const response = await (options.fetch ?? globalThis.fetch)(url, { ...init, signal });
    return { response, text: await response.text() };
  } catch (error) {
    signal?.throwIfAborted();
    throw new AnswerLost(error);
  }
}

/** One request of the files API with the key; a refusal throws UploadClientError. */
async function callOnce(
  options: UploadClientOptions,
  url: string,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  const key: Record<string, string> = options.token === undefined ? {} : { authorization: `Bearer ${options.token}` };
  const headers = { ...key, ...options.headers, ...(init.headers as Record<string, string>) };
  const { response, text } = await send(options, ownUrl(options, url), { ...init, headers });
  const body = answerOf(response, text);
  if (response.ok) return body;
  const error = (body.error ?? {}) as { code?: string; message?: string; nextPart?: number; retryAfter?: number };
  const { code = 'HTTP_ERROR', message = '', nextPart, retryAfter } = error;
  throw new UploadClientError(response.status, code, message, nextPart, retryAfter);
}
