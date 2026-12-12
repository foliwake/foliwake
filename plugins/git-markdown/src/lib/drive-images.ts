// The Drive art folder of a git-markdown source: lesson text in Git, lesson art in Google Drive.
//
// Images whose folder-relative path starts with the configured `prefix` (default `art/`) are not read from
// the Git commit but from one Google Drive folder, by the rest of the path (`art/ge/watering/can.png` →
// Drive folder <folderId> / ge / watering / can.png). Per scan, every Drive folder is listed at most once.
import type { OperationContext } from 'foliwake/plugin-api';

import { SETTLE, downloadSettled, listFolder } from './drive-download.js';
import {
  type DriveClient,
  type DriveFile,
  type Read,
  type Refused,
  type Resolved,
  type SettleTiming,
  FOLDER_MIME,
  failureProblem,
  listedImage,
  problem,
} from './drive-files.js';

export { MAX_CHILDREN, SETTLE, downloadSettled, listFolder, matchesImage } from './drive-download.js';
export {
  type DriveClient,
  type DriveFile,
  type DriveImage,
  type FolderRef,
  type ListPage,
  type Problem,
  type Read,
  type Resolved,
  type SettleTiming,
  FOLDER_MIME,
  isCodedFailure,
  listedImage,
  problem,
} from './drive-files.js';

const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

export type DriveImagesOptions = {
  drive: DriveClient;
  folderId: string;
  prefix: string;
  driveId?: string | null;
  settle?: SettleTiming;
};

/** The Drive art folder of one scan (createDriveImages). */
export type DriveImages = ReturnType<typeof createDriveImages>;

type Child = { ok: true; child: DriveFile } | Refused;

function notInDrive(shown: string, name: string, folder: boolean): Refused {
  const what = folder ? 'folder' : 'image';
  const message = `${shown} is not in the Drive art folder (no ${what} "${name}"; names are case-sensitive)`;
  const fix = 'Upload the image to the Drive art folder or correct the reference.';
  return problem('CONTENT_IMAGE_NOT_FOUND', message, fix);
}

/**
 * Why a listed child cannot be used on the way to an image, or null.
 * @param folder whether a folder is expected
 */
function childProblem(child: DriveFile, shown: string, folder: boolean): Refused | null {
  const fix = 'Correct the image reference.';
  if (child.mimeType === SHORTCUT_MIME) {
    const message = `${shown} is a Drive shortcut; shortcuts are not followed`;
    return problem('CONTENT_IMAGE_NOT_FOUND', message, 'Move the file itself into the art folder.');
  }
  if (folder && child.mimeType !== FOLDER_MIME) {
    return problem('CONTENT_IMAGE_NOT_FOUND', `${shown} is a file in Drive, not a folder`, fix);
  }
  if (!folder && child.mimeType === FOLDER_MIME) {
    return problem('CONTENT_IMAGE_NOT_FOUND', `${shown} is a folder in Drive, not an image`, fix);
  }
  return null;
}

/** The image behind a listed file, or why it cannot be verified. */
function imageOf(file: DriveFile, handle: string): Resolved {
  const image = listedImage(file);
  if (image.sha256 === null && image.md5 === null) {
    const message = `${handle} has no checksum in Drive; its bytes cannot be verified`;
    const fix = 'Upload the image as a regular file (not a Google Docs or Drawings file).';
    return problem('SOURCE_UNSUPPORTED', message, fix);
  }
  return { ok: true, image };
}

/**
 * The walk from the art folder down a handle's path, one folder listing per level, each folder listed at most
 * once per scan (`listings`: folder id → its children).
 */
function createFolderWalk(drive: DriveClient, folderId: string, prefix: string, driveId: string | null) {
  const listings = new Map<string, Promise<DriveFile[]>>();

  function childrenOf(op: OperationContext, id: string): Promise<DriveFile[]> {
    let listing = listings.get(id);
    if (!listing) {
      listing = listFolder(drive, op, { id, driveId });
      listings.set(id, listing);
      // A failed listing is not kept: a retry of the scan lists again.
      listing.catch(() => listings.delete(id));
    }
    return listing;
  }

  /**
   * The one child named `name`, or a Problem.
   * @param shown the path so far, for messages
   * @param folder whether a folder is expected
   */
  async function childNamed(
    op: OperationContext,
    parent: string,
    name: string,
    shown: string,
    folder: boolean,
  ): Promise<Child> {
    const matches = (await childrenOf(op, parent)).filter((f) => f.name === name);
    const [child] = matches;
    if (child === undefined) return notInDrive(shown, name, folder);
    if (matches.length > 1) {
      const message = `${shown}: the Drive art folder has ${matches.length} items named "${name}"`;
      return problem('SOURCE_UNSUPPORTED', message, 'Rename or remove the duplicates in Drive.');
    }
    return childProblem(child, shown, folder) ?? { ok: true, child };
  }

  /** Walks the path below the prefix, one folder listing per level. */
  async function walk(op: OperationContext, handle: string): Promise<Resolved> {
    const segments = handle.slice(prefix.length + 1).split('/');
    let parent = folderId;
    for (const [i, segment] of segments.entries()) {
      const last = i === segments.length - 1;
      const shown = `${prefix}/${segments.slice(0, i + 1).join('/')}`;
      const found = await childNamed(op, parent, segment, shown, !last);
      if (!found.ok) return found;
      if (last) return imageOf(found.child, handle);
      parent = String(found.child.id);
    }
    return problem('CONTENT_IMAGE_NOT_FOUND', `${handle} names the Drive art folder itself`, 'Point to an image file.');
  }

  return { listings, walk };
}

/** The Drive art folder of one scan. */
export function createDriveImages({ drive, folderId, prefix, driveId = null, settle = SETTLE }: DriveImagesOptions) {
  const { listings, walk } = createFolderWalk(drive, folderId, prefix, driveId);
  // handle → resolution
  const resolved = new Map<string, Promise<Resolved>>();

  return {
    prefix,

    owns: (handle: string): boolean => ownsHandle(prefix, handle),

    /**
     * Whether `id` is the art folder or a folder that a listing of this scan found below it. Makes no request:
     * only listings the scan already made are consulted.
     */
    async knownFolder(id: string): Promise<boolean> {
      if (id === folderId) return true;
      const listed = await Promise.all([...listings.values()].map((l) => l.catch(() => [] as DriveFile[])));
      return listed.some((children) => children.some((c) => c.id === id && c.mimeType === FOLDER_MIME));
    },

    /**
     * The Drive file behind `handle`, or a Problem. Cached per scan; a failed request is a
     * Problem with the client's code and retryability.
     */
    resolve(op: OperationContext, handle: string): Promise<Resolved> {
      let pending = resolved.get(handle);
      if (!pending) {
        pending = walk(op, handle).catch((error: unknown) => failureProblem(error, handle));
        resolved.set(handle, pending);
      }
      return pending;
    },

    /** The bytes of `handle`, exactly the ones the listing of this scan describes. */
    async read(op: OperationContext, handle: string, maxBytes: number): Promise<Read> {
      const found = await this.resolve(op, handle);
      if (!found.ok) return found;
      const { image } = found;
      if (image.size !== null && image.size > maxBytes) {
        const message = `${handle} has ${image.size} bytes in Drive (limit ${maxBytes})`;
        return problem('SOURCE_LIMIT_EXCEEDED', message, 'Use a smaller image.');
      }
      return downloadSettled({ drive, settle }, op, image, handle, maxBytes);
    },
  };
}

/**
 * Whether `handle` (a folder-relative posix path) is read from Drive.
 * @param prefix without a trailing '/'
 */
export const ownsHandle = (prefix: string, handle: string): boolean => handle.startsWith(`${prefix}/`);
