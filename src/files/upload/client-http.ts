// One request of the files API (docs/contracts/files-api.md) with the sign-in key, for the clients of this folder: where
// the key may go, what an answer must look like, and how a refusal is told. Used by the upload client (client.ts), the
// wait for a check (client-check.ts) and the CLI's reads (src/files/local/server-files.ts).

export interface UploadClientOptions {
  /** The server's public origin, `https://foliwake.example`. */
  origin: string;
  site: string;
  /** A sign-in key (Bearer). */
  token: string;
  fetch?: typeof globalThis.fetch;
  /** How long to wait for another caller's upload of the same file; default 30 minutes. */
  maxWaitMs?: number;
  /** How long to wait before asking again about such a file; default what the server says (`retryAfter`). */
  pollMs?: number;
  /** How long to wait for the server's check of a large file once it is stored; default by its size (client-check.ts). */
  maxCheckMs?: number;
  /** Called after each part the server took (tests stop a client here). */
  onPart?(n: number, parts: number): void | Promise<void>;
  /** Called once when the file is stored and the wait for its check begins. */
  onCheck?(): void;
}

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

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long a client waits in all for a busy server or another caller's upload. */
export const waitOf = (options: UploadClientOptions): number => options.maxWaitMs ?? 30 * 60 * 1000;

export const unexpectedAnswer = (status: number, what: string) =>
  new UploadClientError(status, 'UPLOAD_UNEXPECTED_ANSWER', `The server answered ${what}, not the upload API.`);

/**
 * The key goes only to the server it belongs to: an address the server names (an upload `href`) on another origin
 * is refused, as is anything but https or http.
 */
export function ownUrl(options: UploadClientOptions, url: string): string {
  const parsed = new URL(url);
  if (parsed.origin === new URL(options.origin).origin) return parsed.href;
  throw new UploadClientError(0, 'UPLOAD_FOREIGN_ADDRESS', 'The server named an upload address on another origin.');
}

// The answer's JSON object: a 200 must be one (a proxy's HTML page is no answer of the upload API).
async function answerOf(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json().catch(() => null);
  const isObject = body !== null && typeof body === 'object' && !Array.isArray(body);
  if (!isObject && response.ok) throw unexpectedAnswer(response.status, 'with something other than JSON');
  return isObject ? (body as Record<string, unknown>) : {};
}

/** The server checks other files and took nothing of this request (FILE_CHECK_BUSY): how long to wait, in ms. */
function busyFor(options: UploadClientOptions, error: unknown): number | null {
  if (!(error instanceof UploadClientError) || error.code !== 'FILE_CHECK_BUSY') return null;
  return options.pollMs ?? (error.retryAfter ?? 5) * 1000;
}

/** One request of the files API with the key, sent again while the server is busy checking other files. */
export async function call(
  options: UploadClientOptions,
  url: string,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  const waitUntil = Date.now() + waitOf(options);
  for (;;) {
    try {
      return await callOnce(options, url, init);
    } catch (error) {
      const wait = busyFor(options, error);
      if (wait === null || Date.now() + wait >= waitUntil) throw error;
      await sleep(wait);
    }
  }
}

/** One request of the files API with the key; a refusal throws UploadClientError. */
async function callOnce(
  options: UploadClientOptions,
  url: string,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  const headers = { authorization: `Bearer ${options.token}`, ...(init.headers as Record<string, string>) };
  const response = await (options.fetch ?? globalThis.fetch)(ownUrl(options, url), { ...init, headers });
  const body = await answerOf(response);
  if (response.ok) return body;
  const error = (body.error ?? {}) as { code?: string; message?: string; nextPart?: number; retryAfter?: number };
  const { code = 'HTTP_ERROR', message = '', nextPart, retryAfter } = error;
  throw new UploadClientError(response.status, code, message, nextPart, retryAfter);
}
