// The Drive image behind one art manifest entry: taken from the entry itself when it pins the bytes
// (`sha256` and `type`), else from the Drive file's metadata, checked against what the entry pins.
// Also the Problem form of a coded Google failure while art keys are resolved.
import type { OperationContext } from 'foliwake/plugin-api';

import type { ArtEntry } from './art-manifest.js';
import { parentsOf, type GetFile } from './art-scope.js';
import {
  type DriveClient,
  type DriveImage,
  type Refused,
  isCodedFailure,
  listedImage,
  problem,
} from './drive-files.js';
import { mediaTypeOf } from './media-types.js';

/** The Drive client part art keys use: the folder walk and downloads, and one file's metadata. */
export type ArtDrive = DriveClient & { getFile: GetFile };

/** The image of an entry, its file extension and the file's parent folders (null: not read). */
export type EntryImage = { ok: true; image: DriveImage; extension: string; parents: string[] | null };

const FILE_FIELDS = 'id,name,mimeType,md5Checksum,sha256Checksum,size,headRevisionId,trashed,parents';

function extensionOf(name: string): string | null {
  const dot = name.lastIndexOf('.');
  return dot >= 0 && mediaTypeOf(name) ? name.slice(dot).toLowerCase() : null;
}

/** The image of a pinned entry: no Drive request until its bytes are read. */
function pinnedImage(entry: ArtEntry & { sha256: string; type: string }): EntryImage {
  const image = { id: entry.drive, sha256: entry.sha256, md5: entry.md5, size: entry.size, headRevision: null };
  return { ok: true, image, extension: `.${entry.type}`, parents: null };
}

const isPinned = (entry: ArtEntry): entry is ArtEntry & { sha256: string; type: string } =>
  entry.sha256 !== null && entry.type !== null;

/** Whether the Drive file's checksums differ from the ones the entry pins. */
const isStale = (entry: ArtEntry, image: DriveImage): boolean =>
  (entry.sha256 !== null && entry.sha256 !== image.sha256) || (entry.md5 !== null && entry.md5 !== image.md5);

/**
 * The Drive image of an entry: from the entry itself when it is pinned (sha256 and type), else from Drive.
 * @param shown names the key and variant in messages
 */
export async function imageOfEntry(
  drive: ArtDrive,
  op: OperationContext,
  entry: ArtEntry,
  shown: string,
): Promise<EntryImage | Refused> {
  if (isPinned(entry)) return pinnedImage(entry);
  const file = await drive.getFile(op, entry.drive, FILE_FIELDS, shown);
  if (file === null || file.trashed === true) {
    const message = `${shown}: Drive file ${entry.drive} is not found, trashed or not shared with this source`;
    return problem(
      'CONTENT_IMAGE_NOT_FOUND',
      message,
      'Share the file, or correct its "drive" ID in the art manifest.',
    );
  }
  const image = listedImage(file);
  if (image.sha256 === null && image.md5 === null) {
    return problem('SOURCE_UNSUPPORTED', `${shown}: the Drive file has no checksum (a Google file?)`, null);
  }
  if (isStale(entry, image)) {
    const message = `${shown}: the Drive file's checksum is not the one the art manifest pins`;
    return problem(
      'CONTENT_ART_MISMATCH',
      message,
      'Update the checksum in the art manifest, or remove it to follow Drive.',
    );
  }
  const extension = entry.type !== null ? `.${entry.type}` : extensionOf(String(file.name));
  if (extension === null) {
    return problem('CONTENT_IMAGE_TYPE', `${shown}: the Drive file is not a supported image type`, null);
  }
  return { ok: true, image, extension, parents: parentsOf(file) };
}

/** A coded Google failure as a Problem naming `what`; anything else is thrown on. */
export function failure(error: unknown, what: string): Refused {
  if (!isCodedFailure(error)) throw error;
  const fix = typeof error.fix === 'string' ? error.fix : null;
  const out = problem(error.code, `${what}: ${error.message}`, fix, error.retryable);
  out.problem.retryAfterMs = typeof error.retryAfterMs === 'number' ? error.retryAfterMs : null;
  return out;
}
