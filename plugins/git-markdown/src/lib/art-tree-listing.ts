// One level of the Drive art folder as `foliwake art pull` copies it: which children are image files a sync
// could read, which are folders to list next, and which are skipped with a reason (an unsafe or hidden name,
// two items with one name, a Google file or shortcut, another type, no checksum).
import { type DriveFile, type DriveImage, FOLDER_MIME, listedImage } from './drive-files.js';
import { mediaTypeOf } from './media-types.js';

export type ArtFile = { path: string; image: DriveImage };
export type Skipped = { path: string; reason: string };
export type ArtListing = { files: ArtFile[]; skipped: Skipped[]; incomplete?: boolean };

const GOOGLE_FILE = 'application/vnd.google-apps.';
const MAX_NAME = 255;
const UNSAFE_NAME = /[\\/\u0000-\u001f\u007f]/;

/** Why a listed name cannot be a path segment of the local copy, or null. */
function nameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || name === '' || name.length > MAX_NAME) return 'not a usable file name';
  if (name === '.' || name === '..' || UNSAFE_NAME.test(name)) return 'not a safe file name';
  if (name.startsWith('.')) return 'a hidden name (starts with ".")';
  return null;
}

/** Why a listed file is not an image a sync could read, or null. */
function fileProblem(file: DriveFile, relative: string): string | null {
  if (String(file.mimeType).startsWith(GOOGLE_FILE)) return 'a Google file or shortcut, not an uploaded image';
  if (!mediaTypeOf(relative)) return 'not a supported image type';
  const image = listedImage(file);
  if (image.sha256 === null && image.md5 === null) return 'no checksum in Drive';
  return null;
}

/** How many children carry each name. */
function nameCounts(children: DriveFile[]): Map<unknown, number> {
  const counts = new Map<unknown, number>();
  for (const child of children) {
    counts.set(child.name, (counts.get(child.name) ?? 0) + 1);
  }
  return counts;
}

/**
 * Sorts one folder's children into `out`; returns the subfolders to list next.
 * @param base the folder's path below the art folder ('' for the art folder)
 */
export function sortChildren(
  children: DriveFile[],
  base: string,
  out: ArtListing,
): Array<{ id: string; path: string }> {
  const counts = nameCounts(children);
  const folders = [];
  for (const child of children) {
    const relative = base === '' ? String(child.name) : `${base}/${child.name}`;
    const duplicate = (counts.get(child.name) ?? 0) > 1 ? 'two or more items with this name' : null;
    const why = nameProblem(child.name) ?? duplicate;
    if (why) {
      out.skipped.push({ path: relative, reason: why });
      continue;
    }
    if (child.mimeType === FOLDER_MIME) {
      folders.push({ id: String(child.id), path: relative });
      continue;
    }
    const problem = fileProblem(child, relative);
    if (problem) out.skipped.push({ path: relative, reason: problem });
    else out.files.push({ path: relative, image: listedImage(child) });
  }
  return folders;
}
