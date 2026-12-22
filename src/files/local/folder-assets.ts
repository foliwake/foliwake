// The large files of a content folder, before a push (file-layer §8.4, §6.3 `asset push`): every data file over the
// pointer threshold and every pointer file stands for a blob the site's store must hold. Their hashes come from the
// hash cache (hash-cache.ts), one `check` batch asks which are stored, the missing ones are uploaded from their
// local copy (src/files/upload/client.ts), and only then is a push allowed to carry pointers in their place:
//   - pushFolder: what `sources.push` carries from the folder: pages, images and small files inline, and pointers
//     (the folder's own, and one made in memory for each large file);
//   - pushAssets: `foliwake asset push`: the same uploads, then a pointer file written beside each large file.
// A real file beside a pointer is used only when its size and SHA-256 are the pointer's (CONTENT_POINTER_MISMATCH).
import { readFile } from 'node:fs/promises';

import { fileDigest } from '../../shared/file-digest.js';

import { DATA_KINDS, type FileFormat, extensionsOf } from '../kinds.js';
import {
  type Pointer,
  isPointerPath,
  pointedFormatOf,
  pointedPathOf,
  POINTER_MAX_BYTES,
  pointerBytes,
  pointerPathOf,
  readPointerFor,
} from '../pointer.js';
import type { UploadClientOptions } from '../upload/client-http.js';
import { uploadFile } from '../upload/client.js';
import { type FolderFile, folderFiles } from './folder.js';
import type { HashCache } from './hash-cache.js';
import { hasLineBreak, ignoreInGit, writePointerFile } from './pointer-files.js';
import { type BlobId, checkBlobs } from './server-files.js';

/** Data files above this size go by pointer in a push (`--assets-over` changes it). */
export const ASSET_THRESHOLD_BYTES = 256 * 1024;

/** A blob a push relies on. */
export interface AssetBlob extends BlobId {
  /** The data path it stands for, folder-relative. */
  path: string;
  type: string;
  /** A local copy with exactly these bytes (absolute path), or null: the pointer alone. */
  local: string | null;
  /** True: the folder holds its pointer file; false: a large real file without one. */
  pointed: boolean;
}

/** Where a blob ended: stored before, stored now, missing with no local copy, or refused by the server. */
export interface AssetOutcome {
  blob: AssetBlob;
  state: 'present' | 'uploaded' | 'missing' | 'refused';
  code?: string;
  message?: string;
}

/** A folder split into what a push carries as it is and the blobs it relies on. */
export interface FolderPlan {
  inline: FolderFile[];
  blobs: AssetBlob[];
  /** Pointers that cannot be used: unreadable, of an unknown kind, or with a local file that is not theirs. */
  problems: string[];
  /** Bytes of pointer files read (each at most POINTER_MAX_BYTES + 1). */
  pointerBytesRead: number;
}

export interface PlanOptions {
  cache: HashCache;
  /** Data files above this size go by pointer; default ASSET_THRESHOLD_BYTES. */
  thresholdBytes?: number;
  /**
   * Folder-relative paths of the tables the site's collections read from this folder (collectionTablePaths). A table
   * is read whole by the engine and never served, so it always goes inline: never as a blob or a pointer.
   */
  tables?: readonly string[];
}

const DATA_EXTENSIONS: ReadonlySet<string> = new Set(DATA_KINDS.flatMap(extensionsOf));

const extOf = (format: { ext: string }): string => format.ext.slice(1);

// The pointer of a pointer file, checked against the format of the path it stands for (pointer.ts readPointerFor).
async function readPointerFile(file: FolderFile): Promise<{ pointer: Pointer; ext: string } | { problem: string }> {
  const read = await readPointerFor(file.absolute, pointedPathOf(file.path), file.path);
  if (!read.ok) return { problem: `${file.path}: ${read.message}` };
  return { pointer: read.pointer, ext: extOf(read.format) };
}

async function pointerBlob(
  file: FolderFile,
  local: FolderFile | undefined,
  cache: HashCache,
): Promise<AssetBlob | { problem: string }> {
  const read = await readPointerFile(file);
  if ('problem' in read) return read;
  const { pointer, ext } = read;
  const path = pointedPathOf(file.path);
  const blob = { path, sha256: pointer.sha256, bytes: pointer.bytes, ext, type: pointer.type, pointed: true };
  if (local === undefined) return { ...blob, local: null };
  const hashed = await cache.hash(local.absolute);
  if (hashed.sha256 !== pointer.sha256 || hashed.size !== pointer.bytes) {
    return { problem: `CONTENT_POINTER_MISMATCH: ${path} is not the file its pointer names; run \`asset add\`` };
  }
  return { ...blob, local: local.absolute };
}

async function largeBlob(file: FolderFile, format: FileFormat, cache: HashCache): Promise<AssetBlob> {
  const hashed = await cache.hash(file.absolute);
  const { sha256, size } = hashed;
  return {
    path: file.path,
    sha256,
    bytes: size,
    ext: extOf(format),
    type: format.contentType,
    local: file.absolute,
    pointed: false,
  };
}

/** Splits the folder: blobs for pointers and large data files, everything else inline. */
export async function planFolder(root: string, options: PlanOptions): Promise<FolderPlan> {
  const threshold = options.thresholdBytes ?? ASSET_THRESHOLD_BYTES;
  const files = await folderFiles(root);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const plan: FolderPlan = { inline: [], blobs: [], problems: [], pointerBytesRead: 0 };
  const tables = new Set(options.tables ?? []);
  for (const file of files) {
    const data = pointedFormatOf(file.path);
    if (tables.has(file.path)) {
      plan.inline.push(file); // a collection's input: whole, in the push
    } else if (isPointerPath(file.path) && tables.has(pointedPathOf(file.path))) {
      plan.problems.push(`${file.path}: a table a collection reads cannot be a pointer; keep the file itself`);
    } else if (isPointerPath(file.path)) {
      plan.pointerBytesRead += Math.min(file.size, POINTER_MAX_BYTES + 1);
      const blob = await pointerBlob(file, byPath.get(pointedPathOf(file.path)), options.cache);
      if ('problem' in blob) plan.problems.push(blob.problem);
      else plan.blobs.push(blob); // carried as the canonical bytes checked here, never read again
    } else if (data !== null && byPath.has(pointerPathOf(file.path))) {
      continue; // the real file beside a pointer: its pointer stands for it
    } else if (data !== null && file.size > threshold && hasLineBreak(file.path)) {
      plan.problems.push(`${JSON.stringify(file.path)}: rename the file; its name has a line break`);
    } else if (data !== null && file.size > threshold) {
      plan.blobs.push(await largeBlob(file, data.format, options.cache));
    } else {
      plan.inline.push(file);
    }
  }
  return plan;
}

/** How a push of blobs went: each blob's outcome, and how many bytes the uploads sent. */
export interface EnsuredBlobs {
  outcomes: AssetOutcome[];
  sent: number;
}

/**
 * Asks which blobs are stored and uploads the missing ones that have a local copy. A large file that is stored and not
 * accepted yet needs no copy: the upload client has the server check it and waits.
 */
export async function ensureBlobs(client: UploadClientOptions, blobs: readonly AssetBlob[]): Promise<EnsuredBlobs> {
  const answers = await checkBlobs(client, blobs);
  const outcomes: AssetOutcome[] = [];
  let sent = 0;
  for (const [index, blob] of blobs.entries()) {
    const answer = answers[index]!;
    if (answer.status === 'refused') {
      outcomes.push({ blob, state: 'refused', code: answer.code, message: answer.message });
    } else if (answer.status === 'present') {
      outcomes.push({ blob, state: 'present' });
    } else if (blob.local === null && answer.status === 'missing') {
      outcomes.push({ blob, state: 'missing' });
    } else {
      const uploaded = await uploadFile(client, {
        path: blob.local,
        sha256: blob.sha256,
        bytes: blob.bytes,
        ext: blob.ext,
      });
      sent += uploaded.sent;
      outcomes.push({ blob, state: 'uploaded' });
    }
  }
  return { outcomes, sent };
}

const isStored = (outcome: AssetOutcome): boolean => outcome.state === 'present' || outcome.state === 'uploaded';

/** Why a blob is not stored, as a line. */
export function outcomeLine(outcome: AssetOutcome): string {
  const { blob } = outcome;
  if (outcome.state === 'missing') return `${blob.path}: not stored, and no local copy to upload`;
  return `${blob.path}: refused (${outcome.code}): ${outcome.message}`;
}

/** A push that cannot carry the folder: the problems, one per line. */
export class FolderPushError extends Error {
  constructor(readonly problems: string[]) {
    super(`The folder cannot be pushed:\n${problems.map((line) => `  ${line}`).join('\n')}`);
  }
}

/** One file a push carries: folder-relative path and bytes. */
export interface PushedFile {
  path: string;
  bytes: Buffer;
}

/**
 * What `sources.push` carries of a folder, and what it took. File bytes read besides the hash cache's own
 * (`HashCache.bytesRead`, the large files): `pointers` (pointer files) and `inline` (files the push carries as
 * they are, which it must read to send).
 */
export interface FolderPush {
  files: PushedFile[];
  outcomes: AssetOutcome[];
  /** Bytes the uploads sent. */
  sent: number;
  read: { pointers: number; inline: number };
}

/** Whether a push from a folder carries a file of this path at all (the same rule as `sources.push`). */
export type PushedFileRule = (path: string) => boolean;

async function inlineFiles(plan: FolderPlan, carries: PushedFileRule): Promise<PushedFile[]> {
  const files: PushedFile[] = [];
  for (const file of plan.inline) {
    if (carries(file.path)) files.push({ path: file.path, bytes: await readFile(file.absolute) });
  }
  return files;
}

// The pointer of every blob: the folder's own as checked when it was planned (a pointer is exactly its canonical
// bytes), and one made in memory for each large file without one.
const blobPointers = (blobs: readonly AssetBlob[]): PushedFile[] =>
  blobs.map((blob) => ({ path: pointerPathOf(blob.path), bytes: pointerBytes(blob) }));

/**
 * The files a push of the folder carries (file-layer §8.4): every blob is stored first (uploaded when missing),
 * then pages, images and small files go inline, and pointers in place of the large files. Throws FolderPushError
 * when a pointer cannot be used or a blob cannot be stored: nothing is pushed then.
 */
export async function pushFolder(
  client: UploadClientOptions,
  root: string,
  options: PlanOptions & { carries: PushedFileRule },
): Promise<FolderPush> {
  const plan = await planFolder(root, options);
  if (plan.problems.length > 0) throw new FolderPushError(plan.problems);
  const ensured = await ensureBlobs(client, plan.blobs);
  const failed = ensured.outcomes.filter((outcome) => !isStored(outcome));
  if (failed.length > 0) throw new FolderPushError(failed.map(outcomeLine));
  const inline = await inlineFiles(plan, options.carries);
  const files = [...inline, ...blobPointers(plan.blobs)];
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const read = { pointers: plan.pointerBytesRead, inline: inline.reduce((sum, file) => sum + file.bytes.length, 0) };
  return { files, outcomes: ensured.outcomes, sent: ensured.sent, read };
}

/** What `asset push` did. */
export interface AssetPush {
  outcomes: AssetOutcome[];
  problems: string[];
  /** Pointer files written beside large files. */
  written: string[];
  sent: number;
  /** Bytes read again, whole, right before a pointer file was written (never from the hash cache). */
  reread: number;
}

// A durable pointer is written only from bytes read now, never from a cached digest (hash-cache.ts): a file that is
// not the stored blob any more gets no pointer and no ignore rule. The file is ignored in git before its pointer is
// installed. Returns the pointer's path or the problem, and the bytes read again.
type Installed = ({ written: string } | { problem: string }) & { reread: number };

async function installPointer(blob: AssetBlob & { local: string }): Promise<Installed> {
  const now = await fileDigest(blob.local);
  if (now.sha256 !== blob.sha256 || now.size !== blob.bytes) {
    const problem = `${blob.path}: changed since it was hashed; no pointer written, run \`asset push\` again`;
    return { problem, reread: now.size };
  }
  await ignoreInGit(blob.local);
  return { written: await writePointerFile(blob.local, blob), reread: now.size };
}

const withLocal = (blob: AssetBlob): blob is AssetBlob & { local: string } => blob.local !== null;

/**
 * `foliwake asset push`: stores every blob of the folder (large files and pointers with a local copy), then writes a
 * pointer beside each large file whose blob is stored (read again first), and ignores every stored file with a local
 * copy in git, also one whose pointer an earlier, interrupted push wrote. A pointer is never written for a blob the
 * server did not say is stored.
 */
export async function pushAssets(client: UploadClientOptions, root: string, options: PlanOptions): Promise<AssetPush> {
  const plan = await planFolder(root, options);
  const ensured = await ensureBlobs(client, plan.blobs);
  const written: string[] = [];
  const problems = [...plan.problems];
  let reread = 0;
  for (const { blob } of ensured.outcomes.filter(isStored)) {
    if (!withLocal(blob)) continue;
    if (blob.pointed) {
      await ignoreInGit(blob.local); // on every push: an interrupted one is repaired
      continue;
    }
    const installed = await installPointer(blob);
    reread += installed.reread;
    if ('problem' in installed) problems.push(installed.problem);
    else written.push(installed.written);
  }
  return { outcomes: ensured.outcomes, problems, written, sent: ensured.sent, reread };
}

/** The data extensions of every kind: what `unused` looks for in pages, whatever the site allows. */
export const ALL_DATA_EXTENSIONS: readonly string[] = [...DATA_EXTENSIONS].sort();
