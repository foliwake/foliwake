// Data files in `foliwake dev` (only on a site with the `files` setting): `/media/<path>` of a file a kind takes
// (src/files/kinds.ts) is served as it is, with its content type, once its path and bytes pass the same checks
// as a data link. Anything else under /media/ stays with the image route; a refused file is a 404.
//
// The file is streamed from one open handle, whole or by one byte range (dev-ranges.ts), so a player can seek.
// Its check reads it whole once; the result is kept for that file and kind as long as its identity, size and
// times stay the same, so the many range requests of one playback do not read it again. Only the last 64 files
// are kept: an older one is read and checked again. The ETag is the SHA-256 of the bytes, the same ETag the
// file has on a published site.
import { createHash } from 'node:crypto';
import { type FileHandle, open } from 'node:fs/promises';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import path from 'node:path';

import { findExactFile } from '../content/local-path.js';
import { type DataSettings, type FileKind, fileContentType, kindFor } from '../files/kinds.js';
import { answerDevFile } from './dev-ranges.js';
import { NotFound } from './local-code.js';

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
  const { realPath, kind, contentType } = await findDataFile(request);
  const handle = await open(realPath, 'r');
  const { size, sha256, identity } = await checkedFacts(handle, realPath, kind, request.rest).catch(
    async (error: unknown) => {
      await handle.close();
      throw error;
    },
  );
  const isUnchanged = async () => identityOf(await handle.stat()) === identity;
  const file = { handle, size, sha256, headers: { 'Content-Type': contentType }, isUnchanged };
  await answerDevFile(res, { method: request.method, headers: request.headers ?? {} }, file);
}

async function findDataFile({ contentRoot, data, rest }: DevDataRequest) {
  if (rest.length === 0 || rest.some((segment) => segment === '' || segment.startsWith('.'))) throw new NotFound();
  const extension = path.posix.extname(rest[rest.length - 1]).toLowerCase();
  const kind = kindFor(extension, data);
  const found = await findExactFile(contentRoot, rest);
  if (kind === null || !found.ok) throw new NotFound();
  return { realPath: found.realPath, kind, contentType: fileContentType(extension) };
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

/** The size and SHA-256 of the open file, after its kind's check: from the last check while it is unchanged. */
async function checkedFacts(handle: FileHandle, realPath: string, kind: FileKind, rest: readonly string[]) {
  const stats = await handle.stat();
  if (!stats.isFile() || stats.size > kind.maxBytes) throw new NotFound();
  // Keyed by kind too: one file reached under two extensions (a link) passes each kind's check on its own.
  const checkedAs = `${kind.id}:${realPath}`;
  const identity = identityOf(stats);
  const known = checkedFiles.get(checkedAs);
  if (known?.identity === identity) return { size: stats.size, sha256: known.sha256, identity };
  const bytes = await handle.readFile();
  const isSameSize = bytes.length === stats.size;
  if (!isSameSize || !kind.validate(bytes, JSON.stringify(rest.join('/'))).ok) throw new NotFound();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  remember(checkedAs, { identity, sha256 });
  return { size: stats.size, sha256, identity };
}
