// Data files in `foliwake dev` (only on a site with the `files` setting): `/media/<path>` of a file a kind takes
// (src/files/kinds.ts) is served as it is, with its content type, once its path and bytes pass the same checks
// as a data link. Anything else under /media/ stays with the image route; a refused file is a 404.
//
// The file is streamed from one open handle, whole or, for a kind delivered with ranges, by one byte range
// (dev-ranges.ts), so a player can seek. Its format's check reads what it needs (the head, or the whole file) and
// the file is hashed once, in chunks; the result is kept for that file and format as long as its identity, size and
// times stay the same, so the many range requests of one playback do not read it again. Only the last 64 files
// are kept: an older one is read and checked again. The ETag is the SHA-256 of the bytes, the same ETag the
// file has on a published site. A file with a pointer beside it (`<path>.ptr`, file-layer §4) is served, whole or
// by range, only when it is the pointer's blob (its size and SHA-256); otherwise, or with an invalid pointer, 404.
// An indexed file over 64 MiB is served only beside its pointer, checked like the page that links it: its SHA-256 and
// its first bytes (its whole check belongs to the upload, src/files/pointed.ts).
// A large file sent in parts only refuses a whole GET and the like by its size, before it is read (contract §8.6.8).
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { type FileHandle, open, stat } from 'node:fs/promises';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import path from 'node:path';

import { refusalAnswer, refusalByForm } from '@foliwake/origin/server';
import { dataFileHeaders, isRangesOnly } from '@foliwake/release-formats/data-files';

import { findExactFile } from '../content/local-path.js';
import { checkHandle, checkHeadOfHandle, isLargeStream } from '../files/check-format.js';
import { type DataSettings, type FileKind, fileContentType, formatOf, kindFor, storedExtOf } from '../files/kinds.js';
import { type Pointer, pointerPathOf, readPointerFor } from '../files/pointer.js';
import { limitOf } from '../files/size-limits.js';
import { ClientGone, goneSignal } from '../shared/gone-signal.js';
import { answerDevFile } from './dev-ranges.js';
import { BASE_HEADERS, NotFound } from './local-code.js';

/** Whether `/media/<rest>` names a data file this site takes (decided by the extension alone). */
export function isDevDataRequest(data: DataSettings | null, rest: readonly string[]): data is DataSettings {
  const last = rest[rest.length - 1];
  if (data === null || last === undefined) return false;
  return kindFor(path.posix.extname(last).toLowerCase(), data) !== null;
}

export interface DevDataRequest {
  contentRoot: string;
  data: DataSettings;
  /** The decoded segments below /media/. */
  rest: readonly string[];
  method: string | undefined;
  /** The request's headers: Range and If-Range. */
  headers?: IncomingHttpHeaders;
}

/** A file that passed one kind's check, by what identifies its contents on disk. */
interface CheckedFile {
  identity: string;
  sha256: string;
}

const CHECKED_FILES_KEPT = 64;
const checkedFiles = new Map<string, CheckedFile>();

/** Serves one data file; NotFound for a hidden, missing, oversized or invalid one. */
export async function serveDevData(res: ServerResponse, request: DevDataRequest): Promise<void> {
  const found = await findDataFile(request);
  const { realPath, kind, contentType, extension } = found;
  const pointer = await pointerOf(request); // before the file is opened: a refused pointer leaves nothing open
  if (await refusedUnread(res, request, found, pointer !== null)) return;
  const handle = await open(realPath, 'r');
  const checking = {
    handle,
    realPath,
    kind,
    extension,
    data: request.data,
    rest: request.rest,
    isPointed: pointer !== null,
    signal: goneSignal(res),
  };
  const { size, sha256, identity } = await checkedFacts(checking)
    .then((facts) => matchingPointer(facts, pointer))
    .catch(async (error: unknown) => {
      await handle.close();
      throw error instanceof ClientGone ? new NotFound() : error; // nobody reads the answer
    });
  const isUnchanged = async () => identityOf(await handle.stat()) === identity;
  const headers = { ...dataFileHeaders(extension), 'Content-Type': contentType };
  const rangesOnly = isRangesOnly(extension, size);
  const file = { handle, size, sha256, headers, ranges: kind.delivery.range, rangesOnly, isUnchanged };
  await answerDevFile(res, { method: request.method, headers: request.headers ?? {} }, file);
}

// A request that a file of this size refuses in any version (a whole GET, say) is answered from its size alone, before
// the file is checked or hashed. A path that is no file or over the limit is left to the check's 404, and so is a large
// file without the pointer it needs: this site has no such file.
async function refusedUnread(
  res: ServerResponse,
  request: DevDataRequest,
  found: FoundDataFile,
  isPointed: boolean,
): Promise<boolean> {
  const { realPath, kind, extension } = found;
  const stats = await stat(realPath);
  const { size } = stats;
  if (!isWithinLimit(stats, kind, request.data) || !isRangesOnly(extension, size)) return false;
  if (needsPointer(found, size) && !isPointed) return false;
  const refusal = refusalByForm({ method: request.method, headers: request.headers ?? {} }, size);
  if (refusal === null) return false;
  const { status, headers, text } = refusalAnswer(refusal, size);
  res.writeHead(status, { ...BASE_HEADERS, ...headers });
  res.end(text);
  return true;
}

function isWithinLimit(stats: Stats, kind: FileKind, data: DataSettings): boolean {
  return stats.isFile() && stats.size <= limitOf(kind, data).maxBytes;
}

// The pointer beside the file, when there is one; NotFound when it cannot be used.
async function pointerOf({ contentRoot, rest }: DevDataRequest): Promise<Pointer | null> {
  const segments = [...rest.slice(0, -1), pointerPathOf(rest[rest.length - 1] ?? '')];
  const found = await findExactFile(contentRoot, segments);
  if (!found.ok) return null;
  const read = await readPointerFor(found.realPath, rest.join('/'), segments.join('/'));
  if (!read.ok) throw new NotFound();
  return read.pointer;
}

// The facts of the file when it is the pointer's blob (or has no pointer); NotFound otherwise.
function matchingPointer<T extends { size: number; sha256: string }>(facts: T, pointer: Pointer | null): T {
  if (pointer === null) return facts;
  if (facts.size !== pointer.bytes || facts.sha256 !== pointer.sha256) throw new NotFound();
  return facts;
}

interface FoundDataFile {
  realPath: string;
  kind: FileKind;
  contentType: string;
  extension: string;
}

async function findDataFile({ contentRoot, data, rest }: DevDataRequest): Promise<FoundDataFile> {
  if (rest.length === 0 || rest.some((segment) => segment === '' || segment.startsWith('.'))) throw new NotFound();
  const extension = path.posix.extname(rest[rest.length - 1]).toLowerCase();
  const kind = kindFor(extension, data);
  const found = await findExactFile(contentRoot, rest);
  if (kind === null || !found.ok) throw new NotFound();
  return { realPath: found.realPath, kind, contentType: fileContentType(extension), extension };
}

// The SHA-256 of the open file's first `size` bytes (its ETag), read in chunks and never past `size`; NotFound when
// the file holds fewer.
async function sha256Of(handle: FileHandle, size: number): Promise<string> {
  const hasher = createHash('sha256');
  let read = 0;
  if (size > 0) {
    for await (const chunk of handle.createReadStream({ start: 0, end: size - 1, autoClose: false })) {
      read += (chunk as Buffer).length;
      hasher.update(chunk as Buffer);
    }
  }
  if (read !== size) throw new NotFound();
  return hasher.digest('hex');
}

// What changes when the file's contents do: another file at the path, or the same one written to.
function identityOf(stats: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): string {
  return [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(':');
}

function remember(checkedAs: string, checked: CheckedFile): void {
  checkedFiles.delete(checkedAs);
  checkedFiles.set(checkedAs, checked);
  const oldest = checkedFiles.keys().next().value;
  if (checkedFiles.size > CHECKED_FILES_KEPT && oldest !== undefined) checkedFiles.delete(oldest);
}

/** One open data file to check, and the site's settings its limit comes from. */
interface Checking {
  handle: FileHandle;
  realPath: string;
  kind: FileKind;
  extension: string;
  data: DataSettings;
  rest: readonly string[];
  /** A valid pointer is beside the file; whether the file is the pointer's is compared after its check. */
  isPointed: boolean;
  signal: AbortSignal;
}

// The format's check over what it reads of the file (its head, or all of it); false when it is refused.
async function passesCheck({ handle, kind, extension, rest, signal }: Checking, size: number): Promise<boolean> {
  const format = formatOf(kind, extension);
  if (format === null) return false;
  const file = { size, format, label: JSON.stringify(rest.join('/')) };
  const isLarge = isLargeStream(format, size);
  const checked = isLarge ? await checkHeadOfHandle(handle, file) : await checkHandle(handle, file, { signal });
  return checked?.ok === true;
}

// A large indexed file that only its pointer vouches for: without one, its page is refused too.
function needsPointer({ kind, extension }: Pick<FoundDataFile, 'kind' | 'extension'>, size: number): boolean {
  const format = formatOf(kind, extension);
  return format !== null && isLargeStream(format, size);
}

/** The size and SHA-256 of the open file, after its kind's check: from the last check while it is unchanged. */
async function checkedFacts(checking: Checking) {
  const { handle, realPath, kind, data } = checking;
  const stats = await handle.stat();
  if (!isWithinLimit(stats, kind, data)) throw new NotFound();
  if (needsPointer(checking, stats.size) && !checking.isPointed) throw new NotFound();
  // Keyed by format too: one file reached under two extensions (a link) passes each format's check on its own.
  const checkedAs = `${storedExtOf(checking.extension)}:${realPath}`;
  const identity = identityOf(stats);
  const known = checkedFiles.get(checkedAs);
  if (known?.identity === identity) return { size: stats.size, sha256: known.sha256, identity };
  if (!(await passesCheck(checking, stats.size))) throw new NotFound();
  const sha256 = await sha256Of(handle, stats.size);
  // Written to while it was checked or hashed: what was hashed may not be the file that was checked.
  if (identityOf(await handle.stat()) !== identity) throw new NotFound();
  remember(checkedAs, { identity, sha256 });
  return { size: stats.size, sha256, identity };
}
