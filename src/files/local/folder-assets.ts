// The large files of a content folder, before a push (file-layer §8.4, §6.3 `asset push`): every data file over the
// pointer threshold and every pointer file stands for a blob the site's store must hold. Their hashes come from the
// hash cache (hash-cache.ts), one `check` batch asks which are stored, the missing ones are uploaded from their
// local copy (src/files/upload/client.ts), and only then is a push allowed to carry pointers in their place:
//   - pushFolder: what `sources.push` carries from the folder: pages, images and small files inline, and pointers
//     (the folder's own, and one made in memory for each large file);
//   - pushAssets: `foliwake asset push`: the same uploads, then a pointer file written beside each large file.
// A real file beside a pointer is used only when its size and SHA-256 are the pointer's (CONTENT_POINTER_MISMATCH).
import { readFile } from 'node:fs/promises';

import { DATA_KINDS, extensionsOf } from '../kinds.js';
import {
  type Pointer,
  isPointerPath,
  parsePointer,
  pointedFormatOf,
  pointedPathOf,
  pointerBytes,
  pointerPathOf,
  pointerTypeProblem,
} from '../pointer.js';
import { type UploadClientOptions, uploadFile } from '../upload/client.js';
import { type FolderFile, folderFiles } from './folder.js';
import type { HashCache } from './hash-cache.js';
import { ignoreInGit, writePointerFile } from './pointer-files.js';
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

/** Where a blob ended: stored before, uploaded now, missing with no local copy, or refused by the server. */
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
}

export interface PlanOptions {
  cache: HashCache;
  /** Data files above this size go by pointer; default ASSET_THRESHOLD_BYTES. */
  thresholdBytes?: number;
}

const DATA_EXTENSIONS: ReadonlySet<string> = new Set(DATA_KINDS.flatMap(extensionsOf));

const isDataPath = (file: string): boolean => pointedFormatOf(file) !== null;

const extOf = (format: { ext: string }): string => format.ext.slice(1);

// The pointer of a pointer file, checked against the format of the path it stands for.
async function readPointerFile(file: FolderFile): Promise<{ pointer: Pointer } | { problem: string }> {
  const pointed = pointedFormatOf(pointedPathOf(file.path));
  if (pointed === null) return { problem: `${file.path}: stands for no data file kind` };
  const parsed = parsePointer(await readFile(file.absolute), file.path);
  if (!parsed.ok) return { problem: `${file.path}: ${parsed.message}` };
  const typeProblem = pointerTypeProblem(parsed.pointer, pointed.format, file.path);
  return typeProblem ? { problem: typeProblem.message } : { pointer: parsed.pointer };
}

async function pointerBlob(
  file: FolderFile,
  local: FolderFile | undefined,
  cache: HashCache,
): Promise<AssetBlob | { problem: string }> {
  const read = await readPointerFile(file);
  if ('problem' in read) return read;
  const { pointer } = read;
  const path = pointedPathOf(file.path);
  const ext = extOf((pointedFormatOf(path) as NonNullable<ReturnType<typeof pointedFormatOf>>).format);
  const blob = { path, sha256: pointer.sha256, bytes: pointer.bytes, ext, type: pointer.type, pointed: true };
  if (local === undefined) return { ...blob, local: null };
  const hashed = await cache.hash(local.absolute);
  if (hashed.sha256 !== pointer.sha256 || hashed.size !== pointer.bytes) {
    return { problem: `CONTENT_POINTER_MISMATCH: ${path} is not the file its pointer names; run \`asset add\`` };
  }
  return { ...blob, local: local.absolute };
}

async function largeBlob(file: FolderFile, cache: HashCache): Promise<AssetBlob> {
  const { format } = pointedFormatOf(file.path) as NonNullable<ReturnType<typeof pointedFormatOf>>;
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
  const plan: FolderPlan = { inline: [], blobs: [], problems: [] };
  for (const file of files) {
    if (isPointerPath(file.path)) {
      const blob = await pointerBlob(file, byPath.get(pointedPathOf(file.path)), options.cache);
      if ('problem' in blob) plan.problems.push(blob.problem);
      else plan.blobs.push(blob);
      plan.inline.push(file);
    } else if (isDataPath(file.path) && byPath.has(pointerPathOf(file.path))) {
      continue; // the real file beside a pointer: its pointer stands for it
    } else if (isDataPath(file.path) && file.size > threshold) {
      plan.blobs.push(await largeBlob(file, options.cache));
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

/** Asks which blobs are stored and uploads the missing ones that have a local copy. */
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
    } else if (blob.local === null) {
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

/** What `sources.push` carries of a folder, and what it took. */
export interface FolderPush {
  files: PushedFile[];
  outcomes: AssetOutcome[];
  /** Bytes the uploads sent. */
  sent: number;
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

// A pointer made in memory for each large file the folder holds without one.
const madePointers = (blobs: readonly AssetBlob[]): PushedFile[] =>
  blobs.filter((blob) => !blob.pointed).map((blob) => ({ path: pointerPathOf(blob.path), bytes: pointerBytes(blob) }));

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
  const files = [...(await inlineFiles(plan, options.carries)), ...madePointers(plan.blobs)];
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, outcomes: ensured.outcomes, sent: ensured.sent };
}

/** What `asset push` did. */
export interface AssetPush {
  outcomes: AssetOutcome[];
  problems: string[];
  /** Pointer files written beside large files. */
  written: string[];
  sent: number;
}

/**
 * `foliwake asset push`: stores every blob of the folder (large files and pointers with a local copy), then writes a
 * pointer beside each large file whose blob is stored, and ignores the file in git. A pointer is never written for
 * a blob the server did not say is stored.
 */
export async function pushAssets(client: UploadClientOptions, root: string, options: PlanOptions): Promise<AssetPush> {
  const plan = await planFolder(root, options);
  const ensured = await ensureBlobs(client, plan.blobs);
  const written: string[] = [];
  for (const outcome of ensured.outcomes) {
    if (outcome.blob.pointed || !isStored(outcome) || outcome.blob.local === null) continue;
    written.push(await writePointerFile(outcome.blob.local, outcome.blob));
    await ignoreInGit(outcome.blob.local);
  }
  return { outcomes: ensured.outcomes, problems: plan.problems, written, sent: ensured.sent };
}

/** The data extensions of every kind: what `unused` looks for in pages, whatever the site allows. */
export const ALL_DATA_EXTENSIONS: readonly string[] = [...DATA_EXTENSIONS].sort();
