// The `driveImages` setting of a git-markdown source (images below a prefix read from one Google Drive
// folder, drive-images.ts): its problems as field diagnostics, and the typed value with its defaults.
import { isSafeSubfolder, normalizeSubfolder } from './safe-names.js';

export type GoogleAuth = 'service-account' | 'oauth-refresh-token';

export type DriveImagesSettings = {
  auth: GoogleAuth;
  folderId: string;
  prefix: string;
  library: string;
  manifest: string;
};

export const DEFAULT_ART_LIBRARY = 'art-library.json';
export const DEFAULT_ART_MANIFEST = 'art-manifest.json';
export const DEFAULT_DRIVE_IMAGES_PREFIX = 'art';

const DRIVE_IMAGES_KNOWN = new Set(['auth', 'folderId', 'prefix', 'library', 'manifest']);
const DRIVE_FOLDER_ID = /^[A-Za-z0-9_-]{10,200}$/;
const LIBRARY_MESSAGE = '"driveImages.library" must be a file name ending in .json (no "/", not hidden)';
const MANIFEST_MESSAGE =
  '"driveImages.manifest" must be a path below the pages folder ending in .json (no hidden segments)';
const DRIVE_FOLDER_MESSAGE = '"driveImages.folderId" must be a Drive folder ID (drive.google.com/drive/folders/<ID>)';
const DRIVE_PREFIX_MESSAGE =
  '"driveImages.prefix" must be a folder path below the pages folder, e.g. "art" (no hidden segments)';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A prefix of the Drive art folder: a folder path below the pages folder, without hidden segments. */
function isSafePrefix(prefix: unknown): boolean {
  if (typeof prefix !== 'string' || prefix === '' || !isSafeSubfolder(prefix)) return false;
  return !normalizeSubfolder(prefix)
    .split('/')
    .some((segment) => segment.startsWith('.'));
}

/** A manifest name: a `.json` file name (or, with `nested`, a path below the pages folder), nothing hidden. */
function isJsonName(value: unknown, nested: boolean): boolean {
  if (typeof value !== 'string' || !value.endsWith('.json') || value.length > 200) return false;
  if (!nested && value.includes('/')) return false;
  return isSafePrefix(value);
}

/** Problems of the `driveImages` setting, through `fail`. */
export function driveImagesProblems(value: unknown, fail: (field: string, message: string) => void): void {
  if (!isRecord(value)) {
    fail('driveImages', '"driveImages" must be an object with "auth" and "folderId"');
    return;
  }
  for (const key of Object.keys(value)) {
    if (!DRIVE_IMAGES_KNOWN.has(key)) fail(`driveImages.${key}`, `unknown setting "driveImages.${key}"`);
  }
  if (value.auth !== 'service-account' && value.auth !== 'oauth-refresh-token') {
    fail('driveImages.auth', '"driveImages.auth" must be service-account or oauth-refresh-token');
  }
  if (typeof value.folderId !== 'string' || !DRIVE_FOLDER_ID.test(value.folderId)) {
    fail('driveImages.folderId', DRIVE_FOLDER_MESSAGE);
  }
  if (value.prefix !== undefined && !isSafePrefix(value.prefix)) fail('driveImages.prefix', DRIVE_PREFIX_MESSAGE);
  if (value.library !== undefined && !isJsonName(value.library, false)) fail('driveImages.library', LIBRARY_MESSAGE);
  if (value.manifest !== undefined && !isJsonName(value.manifest, true)) {
    fail('driveImages.manifest', MANIFEST_MESSAGE);
  }
}

/** The typed `driveImages` value with its defaults, or null when the setting is absent. */
export function readDriveImages(value: unknown): DriveImagesSettings | null {
  if (!isRecord(value)) return null;
  return {
    auth: value.auth === 'oauth-refresh-token' ? 'oauth-refresh-token' : 'service-account',
    folderId: String(value.folderId),
    prefix: typeof value.prefix === 'string' ? normalizeSubfolder(value.prefix) : DEFAULT_DRIVE_IMAGES_PREFIX,
    library: typeof value.library === 'string' ? value.library : DEFAULT_ART_LIBRARY,
    manifest: typeof value.manifest === 'string' ? value.manifest : DEFAULT_ART_MANIFEST,
  };
}
