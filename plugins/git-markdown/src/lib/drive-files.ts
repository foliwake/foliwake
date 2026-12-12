// What git-markdown reads from Google Drive listings, and how it reports Drive problems: the image fields
// of a listed file, the coded failures of the Google client, and the Problem shape the art modules return.
// No I/O: the Drive client (the shape of @foliwake/google-docs/drive) is passed in by the callers.
import type { OperationContext } from 'foliwake/plugin-api';

/** One image file as the Drive listing describes it. */
export type DriveImage = {
  id: string;
  md5: string | null;
  sha256: string | null;
  size: number | null;
  headRevision: string | null;
};

export type Problem = {
  code: string;
  message: string;
  fix: string | null;
  retryable: boolean;
  retryAfterMs: number | null;
};

export type Refused = { ok: false; problem: Problem };
export type Resolved = { ok: true; image: DriveImage } | Refused;
export type Read = { ok: true; image: DriveImage; bytes: Uint8Array } | Refused;

/** A file of a Drive listing, as the API returns it (untrusted). */
export type DriveFile = Record<string, any>;
export type ListPage = { files: DriveFile[]; next: string | null };
export type FolderRef = { id: string; driveId: string | null };
export type SettleTiming = { attempts: number; delayMs: number };

/** The part of @foliwake/google-docs/drive the folder walk and downloads use. */
export interface DriveClient {
  listChildren(
    op: OperationContext,
    folder: FolderRef,
    pageToken: string | null,
    options: { fields: string; pageSize: number },
  ): Promise<ListPage>;
  download(
    op: OperationContext,
    id: string,
    maxBytes: number,
    what: string,
    options?: { expectedSize?: number | null },
  ): Promise<Uint8Array>;
}

/** A coded failure of the Google client (SourceFailure of @foliwake/google-docs/http). */
export type CodedFailure = Error & { code: string; retryable: boolean; fix?: unknown; retryAfterMs?: unknown };

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
const MD5 = /^[0-9a-f]{32}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SIZE = /^\d{1,16}$/;
const MAX_REVISION = 200;

export const problem = (code: string, message: string, fix: string | null = null, retryable = false): Refused => ({
  ok: false,
  problem: { code, message, fix, retryable, retryAfterMs: null },
});

/** Whether `error` is a coded failure of the Google client. */
export function isCodedFailure(error: unknown): error is CodedFailure {
  const coded = error as any;
  return error instanceof Error && typeof coded.code === 'string' && typeof coded.retryable === 'boolean';
}

/** A Drive client failure as a Problem naming `file`; anything else is a bug and is thrown on. */
export function failureProblem(error: unknown, file: string): Refused {
  if (!isCodedFailure(error)) throw error;
  const fix = typeof error.fix === 'string' ? error.fix : null;
  const out = problem(error.code, `${file}: ${error.message}`, fix, error.retryable);
  out.problem.retryAfterMs = typeof error.retryAfterMs === 'number' ? error.retryAfterMs : null;
  return out;
}

const text = (value: unknown, form: RegExp): string | null =>
  typeof value === 'string' && form.test(value) ? value : null;

/** The image fields of a files.list entry; a malformed value counts as absent. */
export function listedImage(file: DriveFile): DriveImage {
  const size = text(file.size, SIZE);
  const revision = file.headRevisionId;
  const revisionOk = typeof revision === 'string' && revision !== '' && revision.length <= MAX_REVISION;
  return {
    id: String(file.id),
    md5: text(file.md5Checksum, MD5),
    sha256: text(file.sha256Checksum, SHA256),
    size: size === null ? null : Number(size),
    headRevision: revisionOk ? revision : null,
  };
}
