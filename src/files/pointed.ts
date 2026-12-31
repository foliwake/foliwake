// A data file that a page links through a pointer (file-layer §4): `P.ptr` exists beside the place of `P`. The
// pointer is read and checked (its fields, its type against the format of `P`, its size against the kind's limit on
// the site), then the blob it names is looked for:
//   - with a store (a sync, preview, publish: BlobLookup): the object `media/<sha256>.<ext>` must be there with the
//     size and a validation receipt (an object without one is checked once, then accepted; a large indexed file
//     without one is FILE_NOT_VERIFIED, never checked here), else CONTENT_POINTER_BLOB_MISSING,
//     CONTENT_POINTER_INVALID, or CONTENT_POINTER_UNVERIFIED when the store cannot be asked (a sync without one:
//     NO_STORE_AT_SYNC; pages a sync's page cache gives back: src/sources/pointer-check.ts);
//   - without one (`page check`, `foliwake dev`): a real `P` beside the pointer is used only when its size and
//     SHA-256 match, else CONTENT_POINTER_MISMATCH, and its format's check passes; of a large indexed file only the
//     head is checked, since its whole check belongs to the upload: a convenience, no proof. With no real `P` the
//     pointer alone is accepted.
// A real `P` beside a pointer is never what a release records: sources hand over the pointer, not the file.
import { findExactFile } from '../content/local-path.js';
import { fileDigest } from '../shared/file-digest.js';
import type { FolderNames } from '../shared/folder-names.js';
import { type CheckRun, checkHead, checkPageFile, isLargeStream, limitProblem } from './check-format.js';
import type { DataSettings, FileFormat, FileKind } from './kinds.js';
import { POINTER_SUFFIX, type Pointer, type PointerProblem, readPointerFor, pointerPathOf } from './pointer.js';
import { type DeclaredFile, mediaKeyOf } from './upload/declared.js';
import type { Store } from '../store/types.js';
import { type StoredState, storedState } from './upload/stored.js';

/** What a lookup found: the store's state, or that the store could not be asked (why, for the message). */
export type BlobState = StoredState | { status: 'unavailable'; reason: string };

/** How the blob of a pointer is looked for in the site's store (sync, preview, publish). */
export interface BlobLookup {
  /** `signal`: aborted when the operation that asks is cancelled; the check of an object then stops. */
  find(file: DeclaredFile, signal?: AbortSignal): Promise<BlobState>;
}

/** A sync without the site's store cannot prove a pointer's blob: every pointer fails it, nothing is selected. */
export const NO_STORE_AT_SYNC: BlobLookup = {
  find: async () => ({ status: 'unavailable', reason: "this sync has no access to the site's store" }),
};

/** The site's store as a BlobLookup: a stored object with its receipt, or checked once (upload/stored.ts). */
export function storeBlobs(store: Store, verifyExisting: boolean, run: CheckRun = {}): BlobLookup {
  return { find: (file, signal) => storedState(store, file, verifyExisting, { ...run, signal }) };
}

/** A pointed file's problem, in the shape the data provider reports. */
export type PointedProblem = { ok: false; code: string; message: string; fix: string };

/** A pointer that resolved: the blob it names, and its format check of a local copy when one was used. */
export type PointedFile =
  | {
      ok: true;
      pointer: Pointer;
      features?: number;
      /** A large local copy: only its size, SHA-256 and first bytes were checked. */
      partlyChecked?: true;
    }
  | PointedProblem;

/** The folder a file is looked for in, and the folders that the build that asks has listed already. */
export interface FilePlace {
  contentRoot: string;
  names?: FolderNames | undefined;
}

/** Where a pointed file is and how it is checked. */
export interface PointedRequest extends FilePlace {
  settings: DataSettings;
  relativePath: string;
  label: string;
  kind: FileKind;
  format: FileFormat;
  /** The site's store (sync, preview, publish); null: resolved without it (`page check`, `foliwake dev`). */
  blobs: BlobLookup | null;
  run: CheckRun;
}

const BLOB_MISSING_FIX = 'Upload it with `foliwake asset push` (or `foliwake asset add <file>`), then try again.';
const UNVERIFIED_FIX = "Make sure the site's storage is reachable and configured, then sync or preview again.";
const NOT_VERIFIED_FIX =
  'Run `foliwake asset add <file>` (or `foliwake asset push`) and let it finish: the server checks the whole file.';
const STORED_DIFFERENT_FIX = 'Report it to the operator of the server; then add the file again.';
const MISMATCH_FIX = 'Run `foliwake asset add <file>` to point at the file as it is now, or restore the file.';

const problem = (code: string, message: string, fix: string): PointedProblem => ({ ok: false, code, message, fix });

const fromPointerProblem = (found: PointerProblem): PointedProblem => problem(found.code, found.message, found.fix);

/** The pointer file of a data path, when there is one (exact name and case, a regular file). */
export async function findPointerFile({ contentRoot, names }: FilePlace, relativePath: string) {
  const found = await findExactFile(contentRoot, pointerPathOf(relativePath).split('/'), names);
  return found.ok ? found : null;
}

// The pointer read and checked against the path it stands for; or why it is refused.
const readPointer = (request: PointedRequest, file: { realPath: string }) =>
  readPointerFor(file.realPath, request.relativePath, `${request.label}${POINTER_SUFFIX}`);

/** The pointer's blob as the upload layer declares a stored file. */
export function declaredBlobOf(pointer: Pointer, kind: FileKind, format: FileFormat): DeclaredFile {
  const { sha256, bytes } = pointer;
  return { sha256, bytes, kind, format, key: mediaKeyOf(sha256, format) };
}

/** The lookup's answer; a store that fails is `unavailable`, never a pass. An aborted lookup stays an abort. */
export async function findBlob(blobs: BlobLookup, file: DeclaredFile, signal?: AbortSignal): Promise<BlobState> {
  try {
    return await blobs.find(file, signal);
  } catch (error) {
    signal?.throwIfAborted();
    return { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The problem a store's answer about a pointer's blob is (file-layer §4 table); null when it is present. */
export function blobStateProblem(found: BlobState, label: string, pointer: Pointer): PointedProblem | null {
  if (found.status === 'present') return null;
  const shown = `${label} (sha256 ${pointer.sha256.slice(0, 12)}…)`;
  if (found.status === 'unavailable') {
    const message = `The file of ${shown} could not be checked in the site's store: ${found.reason}.`;
    return problem('CONTENT_POINTER_UNVERIFIED', message, UNVERIFIED_FIX);
  }
  if (found.status === 'missing') {
    return problem('CONTENT_POINTER_BLOB_MISSING', `The file ${shown} is not in the site's store.`, BLOB_MISSING_FIX);
  }
  if (found.status === 'unverified') {
    const message = `The file ${shown} is in the site's store, but no check of the whole file has passed.`;
    return problem('FILE_NOT_VERIFIED', message, NOT_VERIFIED_FIX);
  }
  const { code, message } = found.refusal;
  // The object is the pointer's, but no whole check can cover it: the advice is about the data, as for a local file.
  if (code === 'CONTENT_DATA_TOO_LARGE') return problem(code, `${shown}: ${message}`, found.fix ?? MISMATCH_FIX);
  if (code === 'CONTENT_DATA_INVALID') return problem(code, `${shown}: ${message}`, MISMATCH_FIX);
  const differs = `The stored file of ${shown} does not match its pointer: ${message}`;
  return problem('CONTENT_POINTER_INVALID', differs, STORED_DIFFERENT_FIX);
}

// The store's answer about the blob (no tombstones exist before slice 10a-2).
async function blobInStore(request: PointedRequest, blobs: BlobLookup, pointer: Pointer): Promise<PointedFile> {
  const found = await findBlob(blobs, declaredBlobOf(pointer, request.kind, request.format), request.run.signal);
  return blobStateProblem(found, request.label, pointer) ?? { ok: true, pointer };
}

// A real file beside the pointer, used locally only when it is the pointed blob; then its format is checked.
async function localCopy(request: PointedRequest, pointer: Pointer, real: { realPath: string; size: number }) {
  const mismatch = problem(
    'CONTENT_POINTER_MISMATCH',
    `${request.label} on disk is not the file its pointer names (other size or SHA-256).`,
    MISMATCH_FIX,
  );
  if (real.size !== pointer.bytes) return mismatch;
  if ((await fileDigest(real.realPath)).sha256 !== pointer.sha256) return mismatch;
  const { format, label, run } = request;
  const file = { size: real.size, format, label };
  // A large one is the pointed file by its SHA-256; its whole check belongs to the upload, so only its head is read.
  const isLarge = isLargeStream(format, real.size, run.largeOver);
  const checked = isLarge ? await checkHead(real.realPath, file) : await checkPageFile(real.realPath, file, run);
  if (!checked.ok) return problem(checked.code, checked.message, checked.fix);
  const features = checked.features === undefined ? {} : { features: checked.features };
  return { ok: true as const, pointer, ...features, ...(isLarge ? { partlyChecked: true as const } : {}) };
}

// Without a store: a local copy beside the pointer when there is one, else the pointer alone.
async function withoutStore(request: PointedRequest, pointer: Pointer): Promise<PointedFile> {
  const real = await findExactFile(request.contentRoot, request.relativePath.split('/'), request.names);
  return real.ok ? localCopy(request, pointer, real) : { ok: true, pointer };
}

/** Resolves a data path that has a pointer file (`pointerFile`, found by findPointerFile). */
export async function resolvePointed(
  request: PointedRequest,
  pointerFile: { realPath: string; size: number },
): Promise<PointedFile> {
  const read = await readPointer(request, pointerFile);
  if (!read.ok) return fromPointerProblem(read);
  const { pointer } = read;
  const tooLarge = limitProblem(request, request.settings, pointer.bytes);
  if (tooLarge !== null) return { ok: false, ...tooLarge };
  if (request.blobs) return blobInStore(request, request.blobs, pointer);
  return withoutStore(request, pointer);
}
