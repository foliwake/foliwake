// The client side of the upload routes (docs/contracts/files-api.md), for `foliwake asset add` (slice 4d) and the
// tests: one batch check, then the whole file in one PUT or its parts in order, resumed from the part the server
// expects, then the completion. It holds at most one part in memory. A file another caller is uploading now is waited
// for and asked about again; a file already stored sends nothing. A large indexed file is accepted only after the
// server checked it whole, so the client waits for that too (client-check.ts).
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

import { isLargeStream } from '../check-format.js';
import { formatOf, kindForAny } from '../kinds.js';
import type { ObjectAnswer, UploadAction } from './batch.js';
import { CheckClock, type RequestLimit, requireNoEnd } from './client-check.js';
import { type UploadClientOptions, type UploadStage, UploadClientError } from './client-http.js';
import { call, isLost, sleep, unexpectedAnswer, waitOf } from './client-http.js';

/** A file as the batch check declares it; `path`: where it is on disk, null when only the store may have it. */
export interface LocalFile {
  path: string | null;
  sha256: string;
  bytes: number;
  ext: string;
}

/** What an upload did: the file is stored; how many of its bytes this client sent. */
export interface Uploaded {
  status: 'present';
  sent: number;
}

/**
 * How the server took a file: accepted, its check running, or stored and neither. What it says of the last one (why,
 * and when to ask again) is kept.
 */
interface Taken {
  status: 'present' | 'verifying' | 'unverified';
  code?: string;
  message?: string;
  retryAfter?: number;
}
const TAKEN: readonly unknown[] = ['present', 'verifying', 'unverified'] satisfies Taken['status'][];

function takenOf({ status, code, message, retryAfter }: Record<string, unknown>): Taken {
  return {
    status: status as Taken['status'],
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof message === 'string' ? { message } : {}),
    ...(Number.isFinite(retryAfter) && (retryAfter as number) >= 0 ? { retryAfter: retryAfter as number } : {}),
  };
}

/** A call whose answer must say the file is stored (a whole-file PUT, a completion). */
async function callStored(
  options: UploadClientOptions,
  url: string,
  init: RequestInit,
  limit: RequestLimit = {},
): Promise<Taken> {
  const answer = await call(options, url, { ...init, signal: limit.signal ?? null }, limit.until);
  if (!TAKEN.includes(answer.status)) throw unexpectedAnswer(200, 'without saying the file is stored');
  return takenOf(answer);
}

/** The batch check of these files (at most 1000); `limit` ends it when a wait is over. */
export async function batchCheck(
  options: UploadClientOptions,
  files: readonly Omit<LocalFile, 'path'>[],
  limit: RequestLimit = {},
) {
  const url = `${options.origin}/api/sites/${encodeURIComponent(options.site)}/files/batch`;
  const objects = files.map(({ sha256, bytes, ext }) => ({ sha256, bytes, ext }));
  const body = JSON.stringify({ operation: 'upload', objects });
  const headers = { 'content-type': 'application/json' };
  const request = { method: 'POST', headers, body, signal: limit.signal ?? null };
  const answer = await call(options, url, request, limit.until);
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

/** A file this client can read. */
type FileOnDisk = LocalFile & { path: string };

const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function putWhole(options: UploadClientOptions, file: FileOnDisk, href: string): Promise<number> {
  const body = await readRange(file.path, 0, file.bytes);
  if (sha256Of(body) !== file.sha256) throw new Error(`${file.path} changed since it was hashed`);
  const taken = await callStored(options, href, { method: 'PUT', body });
  if (taken.status !== 'present') throw unexpectedAnswer(200, 'without saying the file is accepted');
  return file.bytes;
}

/** Sends one part; true when the server took it (a rejected part is read and sent again by the caller). */
async function putPart(
  options: UploadClientOptions,
  file: FileOnDisk,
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
  file: FileOnDisk,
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

/** What an upload keeps over all its sessions: the bytes sent, and the time of the server's check. */
interface Progress {
  tally: Tally;
  clock: CheckClock;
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
async function sendParts(options: UploadClientOptions, file: FileOnDisk, walk: Walk): Promise<void> {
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

// The completion; null when the server lost parts meanwhile (another process without them): walk.n says which.
async function complete(options: UploadClientOptions, walk: Walk, clock: CheckClock): Promise<Taken | null> {
  try {
    const url = `${walk.href}/complete`;
    return await clock.run((limit) => callStored(options, url, { method: 'POST' }, limit));
  } catch (error) {
    const isIncomplete = error instanceof UploadClientError && error.code === 'UPLOAD_INCOMPLETE';
    if (!isIncomplete || error.nextPart === undefined) throw error;
    walk.n = error.nextPart;
    return null;
  }
}

/** Whether the server checks this file only after it is stored, so that its completion belongs to the check's time. */
function isCheckedLater(options: UploadClientOptions, { ext, bytes }: Declared): boolean {
  const extension = `.${ext}`;
  const kind = kindForAny(extension);
  const format = kind && formatOf(kind, extension);
  return format !== null && isLargeStream(format, bytes, options.largeOver);
}

async function putParts(
  options: UploadClientOptions,
  file: FileOnDisk,
  upload: Extract<UploadAction, { partBytes: number }>,
  { tally, clock }: Progress,
): Promise<Taken> {
  const { href, partBytes, parts } = upload;
  const status = await clock.run(({ signal, until }) => call(options, href, { signal: signal ?? null }, until));
  const n = nextPartIn(status); // resume where the server is
  const walk: Walk = { href, partBytes, parts, n, tally, left: requestBudgetOf(parts) };
  for (;;) {
    if (walk.n <= parts) clock.reset();
    await sendParts(options, file, walk);
    if (walk.left-- <= 0) throw outOfBudget(walk);
    if (isCheckedLater(options, file)) clock.begin();
    const taken = await complete(options, walk, clock);
    if (taken !== null) return taken;
  }
}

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
  if (TAKEN.includes(answer.status)) return true;
  if (answer.status === 'refused') return typeof answer.code === 'string';
  if (answer.status === 'uploading') return Number.isFinite(answer.retryAfter) && answer.retryAfter >= 0;
  if (answer.status !== 'missing' || answer.upload === null || typeof answer.upload !== 'object') return false;
  const upload = answer.upload as unknown as Record<string, unknown>;
  if (typeof upload.href !== 'string') return false;
  return upload.method === 'PUT' ? upload.partBytes === undefined : isSessionAction(upload, file);
}

const isWholeAction = (upload: UploadAction): upload is Extract<UploadAction, { method: 'PUT' }> =>
  (upload as { method?: unknown }).method === 'PUT';

/** How many times an upload whose session ended or whose request was lost asks the batch check again. */
const ASK_AGAIN = 2;
/** How many seconds it waits after a lost request, so that a server or a proxy can come back. */
const LOST_PAUSE_S = 3;

// A session that ended under the upload (410), or that another client of the same caller completed meanwhile (the
// batch check asked again answers present when its file is stored).
const isSessionOver = (error: unknown): boolean =>
  error instanceof UploadClientError && (error.status === 410 || error.code === 'UPLOAD_COMPLETE');

// Sends a missing file, counting what the server took; null when the batch check is to be asked again: its session
// ended under it (or was completed by another client), or an answer was lost, a completion's too.
async function sendMissing(
  options: UploadClientOptions,
  file: FileOnDisk,
  upload: UploadAction,
  progress: Progress,
  again: boolean,
): Promise<Taken | null> {
  if (isWholeAction(upload)) {
    progress.tally.sent += await putWhole(options, file, upload.href);
    return { status: 'present' };
  }
  try {
    return await putParts(options, file, upload, progress);
  } catch (error) {
    if (!again || !(isSessionOver(error) || isLost(error))) throw error;
    if (isLost(error)) await progress.clock.pause(LOST_PAUSE_S);
    return null;
  }
}

/** One upload from the first question to the accepted file. */
class Upload {
  private readonly waitUntil: number;
  private readonly progress: Progress;
  private again = ASK_AGAIN;
  private stage: UploadStage | null = null;

  constructor(
    private readonly options: UploadClientOptions,
    private readonly file: LocalFile,
  ) {
    this.waitUntil = Date.now() + waitOf(options);
    this.progress = { tally: { sent: 0 }, clock: new CheckClock(options, file) };
  }

  async run(): Promise<Uploaded> {
    while (!(await this.step()));
    return { status: 'present', sent: this.progress.tally.sent };
  }

  /** One question to the batch check and what follows from it; true once the file is accepted. */
  private async step(): Promise<boolean> {
    const answer = await this.ask();
    if (answer === undefined) throw unexpectedAnswer(200, 'without an answer');
    switch (answer.status) {
      case 'present':
        return true;
      case 'refused':
        throw new UploadClientError(422, answer.code, answer.message);
      case 'missing':
        return this.follow(await this.send(answer.upload));
      case 'uploading':
        await this.waitForOther(answer.retryAfter);
        return false;
      default:
        return this.follow(takenOf({ ...answer }));
    }
  }

  private enter(stage: UploadStage): void {
    if (this.stage !== stage) this.options.onStage?.(stage);
    this.stage = stage;
  }

  // The batch check, held to the time of the server's check once that began. It checks the answer against the file.
  private async ask(): Promise<ObjectAnswer | undefined> {
    const { options, file, progress } = this;
    const answers = await progress.clock.run((limit) => batchCheck(options, [file], limit));
    return answers[0];
  }

  private async send(upload: UploadAction): Promise<Taken | null> {
    const { path } = this.file;
    if (path === null) throw new UploadClientError(404, 'FILE_NOT_STORED', 'The store does not hold this file.');
    const again = this.again-- > 0;
    if (!isWholeAction(upload)) this.enter('uploading');
    return sendMissing(this.options, { ...this.file, path }, upload, this.progress, again);
  }

  // What a stored file still needs: nothing, the end of its check, or a new question that starts the check. Only a
  // server that says so is busy: without a code it knows nothing of a check, as another process does.
  private async follow(taken: Taken | null): Promise<boolean> {
    if (taken === null) return false;
    if (taken.status === 'present') return true;
    const { clock } = this.progress;
    clock.begin();
    if (taken.status === 'unverified') {
      requireNoEnd(taken);
      if (taken.code === 'FILE_CHECK_BUSY') this.enter('waiting');
      await clock.pause(taken.retryAfter);
      return false;
    }
    this.enter('checking');
    await clock.accepted();
    return true;
  }

  private async waitForOther(retryAfter: number): Promise<void> {
    if (Date.now() >= this.waitUntil)
      throw new UploadClientError(409, 'UPLOAD_WAIT_TIMEOUT', 'Another upload is still running.');
    await sleep(this.options.pollMs ?? retryAfter * 1000);
  }
}

/**
 * Uploads one file unless the server has it: batch check, then the whole body or its parts, then completion. A large
 * indexed file is then checked by the server; the upload ends when that accepted it.
 */
export function uploadFile(options: UploadClientOptions, file: LocalFile): Promise<Uploaded> {
  return new Upload(options, file).run();
}
