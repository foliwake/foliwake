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
  ) {
    super(`${code}: ${message}`);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(
  options: UploadClientOptions,
  url: string,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  const headers = { authorization: `Bearer ${options.token}`, ...(init.headers as Record<string, string>) };
  const response = await (options.fetch ?? globalThis.fetch)(url, { ...init, headers });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (response.ok) return body;
  const error = (body.error ?? {}) as { code?: string; message?: string; nextPart?: number };
  throw new UploadClientError(response.status, error.code ?? 'HTTP_ERROR', error.message ?? '', error.nextPart);
}

/** The batch check of these files (at most 1000). */
export async function batchCheck(options: UploadClientOptions, files: readonly Omit<LocalFile, 'path'>[]) {
  const url = `${options.origin}/api/sites/${encodeURIComponent(options.site)}/files/batch`;
  const objects = files.map(({ sha256, bytes, ext }) => ({ sha256, bytes, ext }));
  const body = JSON.stringify({ operation: 'upload', objects });
  const answer = await call(options, url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  return answer.objects as ObjectAnswer[];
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
  await call(options, href, { method: 'PUT', body });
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
  return answer.nextPart as number;
}

// The part the server expects next: an out-of-order or conflicting answer names it; a rejected part is sent again.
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
    throw error;
  }
}

/**
 * How many part requests an upload may make: every part three times, plus a few completions. A deployment whose server
 * processes keep losing each other's spooled parts sends parts again and again; this bound ends that.
 */
const requestBudgetOf = (parts: number): number => 3 * parts + 5;

/** One upload session as the client walks it: where, the part to send next, the bytes sent, requests left. */
interface Walk {
  href: string;
  partBytes: number;
  parts: number;
  n: number;
  sent: number;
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
      walk.sent += size;
      await options.onPart?.(n, parts);
    }
    walk.n = next;
  }
}

// The completion; false when the server lost parts meanwhile (another process without them): walk.n says which.
async function complete(options: UploadClientOptions, walk: Walk): Promise<boolean> {
  try {
    await call(options, `${walk.href}/complete`, { method: 'POST' });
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
) {
  const { href, partBytes, parts } = upload;
  const n = ((await call(options, href)).nextPart as number) ?? upload.nextPart; // resume where the server is
  const walk: Walk = { href, partBytes, parts, n, sent: 0, left: requestBudgetOf(parts) };
  for (;;) {
    await sendParts(options, file, walk);
    if (walk.left-- <= 0) throw outOfBudget(walk);
    if (await complete(options, walk)) return walk.sent;
  }
}

/** Uploads one file unless the server has it: batch check, then the whole body or its parts, then completion. */
export async function uploadFile(options: UploadClientOptions, file: LocalFile): Promise<Uploaded> {
  const waitUntil = Date.now() + (options.maxWaitMs ?? 30 * 60 * 1000);
  for (;;) {
    const [answer] = await batchCheck(options, [file]);
    if (answer === undefined) throw new Error('The batch check answered no object.');
    if (answer.status === 'present') return { status: 'present', sent: 0 };
    if (answer.status === 'refused') throw new UploadClientError(422, answer.code, answer.message);
    if (answer.status === 'missing') {
      const sent =
        'method' in answer.upload
          ? await putWhole(options, file, answer.upload.href)
          : await putParts(options, file, answer.upload);
      return { status: 'present', sent };
    }
    if (Date.now() >= waitUntil)
      throw new UploadClientError(409, 'UPLOAD_WAIT_TIMEOUT', 'Another upload is still running.');
    await sleep(options.pollMs ?? answer.retryAfter * 1000);
  }
}
