// The client side of the upload routes (docs/contracts/files-api.md), for `foliwake asset add` (slice 4d) and the
// tests: one batch check, then the whole file in one PUT or its parts in order, resumed from the part the server
// expects, then the completion. It holds at most one part in memory. A file another caller is uploading now is
// waited for and asked about again; a file already stored sends nothing.
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

import type { ObjectAnswer, UploadAction } from './batch.js';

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
  /** Called after each part the server took (tests stop a client here). */
  onPart?(n: number, parts: number): void | Promise<void>;
}

/** A file on disk, as the batch check declares it. */
export interface LocalFile {
  path: string;
  sha256: string;
  bytes: number;
  ext: string;
}

/** What an upload did: the file is stored; how many of its bytes this client sent. */
export interface Uploaded {
  status: 'present';
  sent: number;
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long a client waits in all for a busy server or another caller's upload. */
const waitOf = (options: UploadClientOptions): number => options.maxWaitMs ?? 30 * 60 * 1000;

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

/** A call whose answer must say the file is stored (a whole-file PUT, a completion). */
async function callStored(options: UploadClientOptions, url: string, init: RequestInit): Promise<void> {
  const answer = await call(options, url, init);
  if (answer.status !== 'present') throw unexpectedAnswer(200, 'without saying the file is stored');
}

/** The batch check of these files (at most 1000). */
export async function batchCheck(options: UploadClientOptions, files: readonly Omit<LocalFile, 'path'>[]) {
  const url = `${options.origin}/api/sites/${encodeURIComponent(options.site)}/files/batch`;
  const objects = files.map(({ sha256, bytes, ext }) => ({ sha256, bytes, ext }));
  const body = JSON.stringify({ operation: 'upload', objects });
  const answer = await call(options, url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  const answers = answer.objects;
  const fits = Array.isArray(answers) && answers.length === files.length;
  if (!fits || !answers.every((each, index) => fitsFile(each as ObjectAnswer, files[index] as Declared))) {
    throw unexpectedAnswer(200, 'without one answer of a known shape per file, about that file');
  }
  return answers as ObjectAnswer[];
}

async function readRange(path: string, offset: number, length: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await handle.read(bytes, 0, length, offset);
    if (bytesRead !== length) throw new Error(`${path} changed: ${bytesRead} of ${length} bytes at ${offset}`);
    return bytes;
  } finally {
    await handle.close();
  }
}

const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function putWhole(options: UploadClientOptions, file: LocalFile, href: string): Promise<number> {
  const body = await readRange(file.path, 0, file.bytes);
  if (sha256Of(body) !== file.sha256) throw new Error(`${file.path} changed since it was hashed`);
  await callStored(options, href, { method: 'PUT', body });
  return file.bytes;
}

/** Sends one part; true when the server took it (a rejected part is read and sent again by the caller). */
async function putPart(
  options: UploadClientOptions,
  file: LocalFile,
  href: string,
  part: { n: number; size: number; partBytes: number },
) {
  const body = await readRange(file.path, (part.n - 1) * part.partBytes, part.size);
  const headers = { 'x-part-sha256': sha256Of(body) };
  const answer = await call(options, `${href}/parts/${part.n}`, { method: 'PUT', headers, body });
  return nextPartIn(answer);
}

function nextPartIn(answer: Record<string, unknown>): number {
  const { nextPart } = answer;
  if (!Number.isSafeInteger(nextPart) || (nextPart as number) < 1) throw unexpectedAnswer(200, 'without a next part');
  return nextPart as number;
}

// The part the server expects next: an out-of-order or conflicting answer names it (a conflict without it: asked); a
// rejected part is sent again.
async function sendPart(
  options: UploadClientOptions,
  file: LocalFile,
  href: string,
  part: Parameters<typeof putPart>[3],
) {
  try {
    return await putPart(options, file, href, part);
  } catch (error) {
    if (error instanceof UploadClientError && error.code === 'PART_REJECTED') return part.n;
    if (error instanceof UploadClientError && error.nextPart !== undefined) return error.nextPart;
    if (error instanceof UploadClientError && error.code === 'UPLOAD_CONFLICT')
      return nextPartIn(await call(options, href));
    throw error;
  }
}

/**
 * How many part requests an upload may make: every part three times, plus a few completions. A deployment whose server
 * processes keep losing each other's spooled parts sends parts again and again; this bound ends that.
 */
const requestBudgetOf = (parts: number): number => 3 * parts + 5;

/** The bytes an upload sent that the server took, across every session it began. */
interface Tally {
  sent: number;
}

/** One upload session as the client walks it: where, the part to send next, the bytes sent, requests left. */
interface Walk {
  href: string;
  partBytes: number;
  parts: number;
  n: number;
  tally: Tally;
  left: number;
}

const outOfBudget = (walk: Walk) =>
  new UploadClientError(409, 'UPLOAD_NO_PROGRESS', `The upload made no progress after part ${walk.n - 1}; try again.`);

// Sends parts from walk.n to the last, following the part the server expects.
async function sendParts(options: UploadClientOptions, file: LocalFile, walk: Walk): Promise<void> {
  while (walk.n <= walk.parts) {
    if (walk.left-- <= 0) throw outOfBudget(walk);
    const { n, partBytes, parts } = walk;
    const size = n < parts ? partBytes : file.bytes - (parts - 1) * partBytes;
    const next = await sendPart(options, file, walk.href, { n, size, partBytes });
    if (next > n) {
      walk.tally.sent += size;
      await options.onPart?.(n, parts);
    }
    walk.n = next;
  }
}

// The completion; false when the server lost parts meanwhile (another process without them): walk.n says which.
async function complete(options: UploadClientOptions, walk: Walk): Promise<boolean> {
  try {
    await callStored(options, `${walk.href}/complete`, { method: 'POST' });
    return true;
  } catch (error) {
    const isIncomplete = error instanceof UploadClientError && error.code === 'UPLOAD_INCOMPLETE';
    if (!isIncomplete || error.nextPart === undefined) throw error;
    walk.n = error.nextPart;
    return false;
  }
}

async function putParts(
  options: UploadClientOptions,
  file: LocalFile,
  upload: Extract<UploadAction, { partBytes: number }>,
  tally: Tally,
): Promise<void> {
  const { href, partBytes, parts } = upload;
  const n = nextPartIn(await call(options, href)); // resume where the server is
  const walk: Walk = { href, partBytes, parts, n, tally, left: requestBudgetOf(parts) };
  for (;;) {
    await sendParts(options, file, walk);
    if (walk.left-- <= 0) throw outOfBudget(walk);
    if (await complete(options, walk)) return;
  }
}

/** Uploads one file unless the server has it: batch check, then the whole body or its parts, then completion. */
const isWhole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;

/** A file as the batch check declares it. */
type Declared = Omit<LocalFile, 'path'>;

// A session action that fits the file: no method, its part size, the count of parts it gives, a part to send next.
function isSessionAction(upload: Record<string, unknown>, file: Declared): boolean {
  const { partBytes, parts, nextPart } = upload;
  if (upload.method !== undefined) return false;
  if (!isWhole(partBytes) || partBytes % 64 !== 0 || !isWhole(nextPart)) return false;
  return parts === Math.ceil(file.bytes / partBytes) && partBytes < file.bytes && nextPart <= (parts as number) + 1;
}

/** Whether the batch answer is one of the upload API's, about this file (its SHA-256), in a shape that fits it. */
function fitsFile(answer: ObjectAnswer, file: Declared): boolean {
  if (answer === null || typeof answer !== 'object' || answer.sha256 !== file.sha256) return false;
  if (['present', 'verifying', 'unverified'].includes(answer.status)) return true;
  if (answer.status === 'refused') return typeof answer.code === 'string';
  if (answer.status === 'uploading') return Number.isFinite(answer.retryAfter) && answer.retryAfter >= 0;
  if (answer.status !== 'missing' || answer.upload === null || typeof answer.upload !== 'object') return false;
  const upload = answer.upload as unknown as Record<string, unknown>;
  if (typeof upload.href !== 'string') return false;
  return upload.method === 'PUT' ? upload.partBytes === undefined : isSessionAction(upload, file);
}

const isWholeAction = (upload: UploadAction): upload is Extract<UploadAction, { method: 'PUT' }> =>
  (upload as { method?: unknown }).method === 'PUT';

/** How many times an upload whose session ended (410: gone, taken over, expired; or completed) asks again. */
const NEW_SESSIONS = 2;

// Sends a missing file, counting what the server took; false when its session ended under it (or was completed by
// another client) and the batch check is asked again.
async function sendMissing(
  options: UploadClientOptions,
  file: LocalFile,
  upload: UploadAction,
  { tally, again }: { tally: Tally; again: boolean },
) {
  try {
    if (isWholeAction(upload)) tally.sent += await putWhole(options, file, upload.href);
    else await putParts(options, file, upload, tally);
    return true;
  } catch (error) {
    if (again && isSessionOver(error)) return false;
    throw error;
  }
}

const notVerified = () =>
  new UploadClientError(409, 'FILE_NOT_VERIFIED', 'The file is stored, but no check of the whole file has passed.');

// A session that ended under the upload (410), or that another client of the same caller completed meanwhile (the
// batch check asked again answers present when its file is stored).
const isSessionOver = (error: unknown): boolean =>
  error instanceof UploadClientError && (error.status === 410 || error.code === 'UPLOAD_COMPLETE');

export async function uploadFile(options: UploadClientOptions, file: LocalFile): Promise<Uploaded> {
  const waitUntil = Date.now() + waitOf(options);
  let newSessions = NEW_SESSIONS;
  const tally: Tally = { sent: 0 };
  for (;;) {
    const [answer] = await batchCheck(options, [file]); // checked there against the file
    if (answer === undefined) throw unexpectedAnswer(200, 'without an answer');
    if (answer.status === 'present') return { status: 'present', sent: tally.sent };
    if (answer.status === 'refused') throw new UploadClientError(422, answer.code, answer.message);
    if (answer.status === 'verifying' || answer.status === 'unverified') throw notVerified();
    if (answer.status === 'missing') {
      const sent = await sendMissing(options, file, answer.upload, { tally, again: newSessions-- > 0 });
      if (sent) return { status: 'present', sent: tally.sent };
      continue; // its session ended: ask the batch check again
    }
    if (Date.now() >= waitUntil)
      throw new UploadClientError(409, 'UPLOAD_WAIT_TIMEOUT', 'Another upload is still running.');
    await sleep(options.pollMs ?? answer.retryAfter * 1000);
  }
}
