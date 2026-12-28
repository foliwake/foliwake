// What every upload step works on: one site's store and file settings, this process's scratch folder for the site,
// and the upload settings. Resolved per request (files-routes.ts), so no step keeps state of its own between
// requests: a session continues on whichever server process the next request reaches.
import { hasMultipart } from '@foliwake/versioned-repository/store';

import type { Store } from '../../store/types.js';
import { isCheckedWhole } from '../byte-reader.js';
import { type CheckRun, isLargeStream, isLongRead } from '../check-format.js';
import type { BodyBudget } from './body-budget.js';
import type { FileRules, UploadPurpose } from './catalog-files.js';
import type { DeclaredFile } from './declared.js';
import type { LargeChecking } from './large-checks.js';
import type { UploadMode } from './sessions.js';

/** Parts of 16 MiB (file-layer §6.2): above S3's 5 MiB minimum, and 10,000 of them hold 160 GiB. */
export const DEFAULT_PART_BYTES = 16 * 1024 * 1024;

/** One site, as the upload steps need it. */
export interface FileSite extends FileRules {
  id: string;
  store: Store;
  /** Which storage `store` is, the same for every request of the site: checks of one file are joined by it. */
  storage: string;
  /** This server process's own scratch folder for the site's spooled uploads, shared with no other (spool.ts). */
  scratchDir: string;
  /**
   * What changed at the site since the request began, asked before an answer says a file is stored. `storage`: the
   * store is not the site's any more (its settings or its binding), and a storage move that switched meanwhile may
   * have copied everything but this file. `files`: the kinds or the limits the answer was made with. Absent: nothing.
   */
  changed?(): Promise<'storage' | 'files' | null>;
  /** The free bytes of the disk the scratch folder is on; absent: the disk is asked (scratch-space.ts). */
  freeBytes?(): Promise<number>;
}

export interface UploadSettings {
  /** The size of every part but the last; a multiple of 64 (the running hash is saved between whole blocks). */
  partBytes: number;
  /** FOLIWAKE_VERIFY_EXISTING=1: a stored object is read and hashed before the batch check relies on it. */
  verifyExisting: boolean;
  now(): number;
}

/** One request's work: the site, the settings, and who asked. */
export interface UploadContext {
  site: FileSite;
  settings: UploadSettings;
  principal: string;
  /** What the files are for; a session of one purpose is unknown to the other. */
  purpose: UploadPurpose;
  /** The bytes of pictures this process holds whole while it receives and checks them. */
  bodies: BodyBudget;
  /** How the whole check of a file is run: refused when the pool is full, stopped when the client goes away. */
  run?: CheckRun;
  /** The checks of large files in this process (large-checks.ts). */
  largeChecks: LargeChecking;
}

/** Throws unless `partBytes` is a usable part size. */
export function checkPartBytes(partBytes: number): void {
  const usable = Number.isSafeInteger(partBytes) && partBytes >= 64 && partBytes % 64 === 0;
  if (!usable) throw new TypeError(`partBytes must be a positive multiple of 64, got ${partBytes}`);
}

/**
 * Whether a stored object of this file is not read within a request, only apart from it (large-checks.ts): a large
 * indexed file, or a large file that is only downloaded, whose hash alone takes minutes.
 */
export const isReadApart = (file: DeclaredFile, run?: CheckRun): boolean =>
  isLongRead(file.format, file.bytes, run?.largeOver);

/** Whether the whole check of this file is too long for a request, so only its receipt accepts it (check-format.ts). */
export const isLarge = (file: DeclaredFile, run?: CheckRun): boolean =>
  isLargeStream(file.format, file.bytes, run?.largeOver);

/** The largest file that travels the spool path because the store's multipart completion is not create-only. */
export const FALLBACK_MAX_BYTES = 100 * 1024 * 1024;

/**
 * Whether a file would take the spool path only because the store's multipart completion is not create-only, and is
 * over the bound file-layer §6.2 sets for that fallback (100 MiB). The filesystem store, which has no multipart
 * writes at all, streams any size; whole-checked formats always spool and are bounded by their kind.
 */
export async function overFallbackLimit(store: Store, file: DeclaredFile): Promise<boolean> {
  if (file.bytes <= FALLBACK_MAX_BYTES || isCheckedWhole(file.format) || !hasMultipart(store)) return false;
  return !(await store.multipartCreateOnly());
}

/**
 * How a file larger than one part travels: a format checked whole is spooled (its check reads the complete file before
 * anything is written; a large one is not, as it is checked after it is stored), and so is every file on a store
 * without multipart writes (the filesystem store) or whose multipart completion is not create-only (its probe,
 * s3-multipart-probe.ts); otherwise its parts go to the store's multipart upload.
 */
export async function modeOf(store: Store, file: DeclaredFile, run?: CheckRun): Promise<UploadMode> {
  const isChecked = isCheckedWhole(file.format) && !isLarge(file, run);
  if (isChecked || !hasMultipart(store)) return 'spool';
  return (await store.multipartCreateOnly()) ? 'multipart' : 'spool';
}
