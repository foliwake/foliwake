// The Drive art folder of a git-markdown source: lesson text in Git, lesson art in Google Drive
//
// Images whose folder-relative path starts with the configured `prefix` (default `art/`) are not
// read from the Git commit. They are read from one Google Drive folder by the rest of the path:
//
//   page   lessons/ge/watering.md   ![Can](../../art/ge/watering/can.png)
//   handle art/ge/watering/can.png  → Drive folder <folderId> / ge / watering / can.png
//
// The engine sees an ordinary local image: the media name is a relative path, the bytes are
// written into the snapshot at that path and go through the normal media pipeline.
//
// This module does no I/O of its own. It gets a Drive client with the shape of
// @foliwake/google-docs/drive (listChildren, download), so tests can use a mock client.
//
// Per scan, every Drive folder is listed at most once. A download is accepted only when its bytes
// have the checksum the listing gave (sha256Checksum when Drive lists one, else md5Checksum). When
// they differ (the file is still being saved), it is downloaded again after a pause, a bounded
// number of times, and still only the listed bytes are accepted: the page fingerprint and the
// recorded image versions of this scan name the listing, so newer bytes are never served under it.
import { createHash } from 'node:crypto';

export const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const CHILD_FIELDS = 'id,name,mimeType,md5Checksum,sha256Checksum,size,headRevisionId,trashed';
const PAGE_SIZE = 1000;
export const MAX_CHILDREN = 20_000;

/** Downloads per image before it counts as still being saved, and the pause between them. */
export const SETTLE = Object.freeze({ attempts: 3, delayMs: 4000 });

const MD5 = /^[0-9a-f]{32}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SIZE = /^\d{1,16}$/;
const MAX_REVISION = 200;

/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */
/**
 * One image file as the Drive listing describes it.
 * @typedef {{ id: string, md5: string | null, sha256: string | null, size: number | null,
 *   headRevision: string | null }} DriveImage
 */
/**
 * @typedef {{ code: string, message: string, fix: string | null, retryable: boolean,
 *   retryAfterMs: number | null }} Problem
 */
/** @typedef {{ ok: true, image: DriveImage } | { ok: false, problem: Problem }} Resolved */
/** @typedef {{ ok: true, image: DriveImage, bytes: Uint8Array } | { ok: false, problem: Problem }} Read */
/** @typedef {{ files: Array<Record<string, any>>, next: string | null }} ListPage */
/** @typedef {{ id: string, driveId: string | null }} FolderRef */
/** @typedef {{ attempts: number, delayMs: number }} SettleTiming */

/**
 * The part of @foliwake/google-docs/drive this module uses.
 * @typedef {object} DriveClient
 * @property {(op: OperationContext, folder: FolderRef, pageToken: string | null,
 *   options: { fields: string, pageSize: number }) => Promise<ListPage>} listChildren
 * @property {(op: OperationContext, id: string, maxBytes: number, what: string,
 *   options?: { expectedSize?: number | null }) => Promise<Uint8Array>} download
 */

/**
 * @param {string} code
 * @param {string} message
 * @param {string | null} [fix]
 * @param {boolean} [retryable]
 * @returns {{ ok: false, problem: Problem }}
 */
export const problem = (code, message, fix = null, retryable = false) => ({
  ok: false,
  problem: { code, message, fix, retryable, retryAfterMs: null },
});

/**
 * Whether `error` is a coded failure of the Google client (SourceFailure of @foliwake/google-docs/http).
 * @param {unknown} error
 * @returns {error is Error & { code: string, retryable: boolean, fix?: unknown, retryAfterMs?: unknown }}
 */
export function isCodedFailure(error) {
  const coded = /** @type {any} */ (error);
  return error instanceof Error && typeof coded.code === 'string' && typeof coded.retryable === 'boolean';
}

/**
 * A Drive client failure as a Problem; anything else is a bug and is thrown on.
 * @param {unknown} error
 * @param {string} file
 * @returns {{ ok: false, problem: Problem }}
 */
function failureProblem(error, file) {
  if (!isCodedFailure(error)) throw error;
  const fix = typeof error.fix === 'string' ? error.fix : null;
  const out = problem(error.code, `${file}: ${error.message}`, fix, error.retryable);
  out.problem.retryAfterMs = typeof error.retryAfterMs === 'number' ? error.retryAfterMs : null;
  return out;
}

/** @param {Uint8Array} bytes */
const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');
/** @param {Uint8Array} bytes */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Whether downloaded bytes are the ones the listing describes: sha256Checksum when Drive lists one
 * (the stronger checksum), else md5Checksum. An image with neither never matches (fail closed).
 * @param {Pick<DriveImage, 'md5' | 'sha256'>} image
 * @param {Uint8Array} bytes
 */
export const matchesImage = (image, bytes) =>
  image.sha256 !== null ? sha256(bytes) === image.sha256 : image.md5 !== null && md5(bytes) === image.md5;

/**
 * The image fields of a files.list entry; a malformed value counts as absent.
 * @param {Record<string, any>} file
 * @returns {DriveImage}
 */
export function listedImage(file) {
  const text = (/** @type {unknown} */ value, /** @type {RegExp} */ form) =>
    typeof value === 'string' && form.test(value) ? value : null;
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

/**
 * Every child of a Drive folder that is not trashed, all pages of the listing.
 * Throws the client's coded failure, or SOURCE_LIMIT_EXCEEDED past MAX_CHILDREN.
 * @param {DriveClient} drive
 * @param {OperationContext} op
 * @param {FolderRef} folder
 */
export async function listFolder(drive, op, folder) {
  /** @type {Array<Record<string, any>>} */
  const all = [];
  /** @type {string | null} */
  let pageToken = null;
  do {
    const options = { fields: CHILD_FIELDS, pageSize: PAGE_SIZE };
    /** @type {ListPage} */
    const page = await drive.listChildren(op, folder, pageToken, options);
    all.push(...page.files.filter((f) => f.trashed !== true));
    if (all.length > MAX_CHILDREN) throw tooManyChildren();
    pageToken = page.next;
  } while (pageToken !== null);
  return all;
}

function tooManyChildren() {
  const message = `a Drive art folder has more than ${MAX_CHILDREN} files`;
  return Object.assign(new Error(message), { code: 'SOURCE_LIMIT_EXCEEDED', retryable: false });
}

/**
 * A pause that ends early on cancellation. 'no-time' when the deadline leaves no room for the
 * pause and one more download.
 * @param {OperationContext} op
 * @param {number} ms
 * @returns {Promise<'done' | 'no-time' | 'cancelled'>}
 */
async function pause(op, ms) {
  if (Date.now() + 2 * ms > op.deadline) return 'no-time';
  await new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      op.signal.removeEventListener('abort', done);
      resolve(undefined);
    }
    op.signal.addEventListener('abort', done, { once: true });
  });
  return op.signal.aborted ? 'cancelled' : 'done';
}

/** @param {string} handle */
const stillSaving = (handle) =>
  problem(
    'SOURCE_CHANGED',
    `${handle} is still being saved to Google Drive: its bytes differ from the Drive listing`,
    'Wait until Google Drive has finished saving the image, then sync again.',
    true,
  );

/** @param {string} shown @param {string} name @param {boolean} folder */
function notInDrive(shown, name, folder) {
  const what = folder ? 'folder' : 'image';
  const message = `${shown} is not in the Drive art folder (no ${what} "${name}"; names are case-sensitive)`;
  const fix = 'Upload the image to the Drive art folder or correct the reference.';
  return problem('CONTENT_IMAGE_NOT_FOUND', message, fix);
}

/**
 * Why a listed child cannot be used on the way to an image, or null.
 * @param {Record<string, any>} child
 * @param {string} shown
 * @param {boolean} folder whether a folder is expected
 */
function childProblem(child, shown, folder) {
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

/**
 * The image behind a listed file, or why it cannot be verified.
 * @param {Record<string, any>} file
 * @param {string} handle
 * @returns {Resolved}
 */
function imageOf(file, handle) {
  const image = listedImage(file);
  if (image.sha256 === null && image.md5 === null) {
    const message = `${handle} has no checksum in Drive; its bytes cannot be verified`;
    const fix = 'Upload the image as a regular file (not a Google Docs or Drawings file).';
    return problem('SOURCE_UNSUPPORTED', message, fix);
  }
  return { ok: true, image };
}

/**
 * One download: the bytes, null when the file changed meanwhile (a retry), or a Problem.
 * @param {DriveClient} drive
 * @param {OperationContext} op
 * @param {DriveImage} image
 * @param {string} what names the file in messages
 * @param {number} maxBytes
 * @returns {Promise<{ bytes: Uint8Array | null } | { ok: false, problem: Problem }>}
 */
async function downloadOnce(drive, op, image, what, maxBytes) {
  try {
    const bytes = await drive.download(op, image.id, maxBytes, what, { expectedSize: image.size });
    return { bytes: matchesImage(image, bytes) ? bytes : null };
  } catch (error) {
    if (isCodedFailure(error) && error.code === 'SOURCE_CHANGED') return { bytes: null };
    return failureProblem(error, what);
  }
}

/**
 * The listed bytes of an image, after at most `settle.attempts` downloads.
 * @param {{ drive: DriveClient, settle: SettleTiming }} client
 * @param {OperationContext} op
 * @param {DriveImage} image
 * @param {string} what names the file in messages
 * @param {number} maxBytes
 * @returns {Promise<Read>}
 */
export async function downloadSettled({ drive, settle }, op, image, what, maxBytes) {
  for (let attempt = 1; ; attempt += 1) {
    const got = await downloadOnce(drive, op, image, what, maxBytes);
    if ('problem' in got) return got;
    if (got.bytes !== null) return { ok: true, image, bytes: got.bytes };
    if (attempt >= settle.attempts) break;
    const waited = await pause(op, settle.delayMs);
    if (waited === 'cancelled') return problem('SOURCE_CANCELLED', 'the operation was cancelled');
    if (waited === 'no-time') break;
  }
  op.logger.warn(`git-markdown: ${what}: the Drive listing and the downloaded bytes still differ`);
  return stillSaving(what);
}

/**
 * The Drive art folder of one scan.
 * @param {{ drive: DriveClient, folderId: string, prefix: string, driveId?: string | null,
 *   settle?: SettleTiming }} options
 */
export function createDriveImages({ drive, folderId, prefix, driveId = null, settle = SETTLE }) {
  /** @type {Map<string, Promise<Array<Record<string, any>>>>} folder id → its children */
  const listings = new Map();
  /** @type {Map<string, Promise<Resolved>>} handle → resolution */
  const resolved = new Map();

  /** @param {OperationContext} op @param {string} id */
  function childrenOf(op, id) {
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
   * @param {OperationContext} op
   * @param {string} parent
   * @param {string} name
   * @param {string} shown the path so far, for messages
   * @param {boolean} folder whether a folder is expected
   * @returns {Promise<{ ok: true, child: Record<string, any> } | { ok: false, problem: Problem }>}
   */
  async function childNamed(op, parent, name, shown, folder) {
    const matches = (await childrenOf(op, parent)).filter((f) => f.name === name);
    const [child] = matches;
    if (child === undefined) return notInDrive(shown, name, folder);
    if (matches.length > 1) {
      const message = `${shown}: the Drive art folder has ${matches.length} items named "${name}"`;
      return problem('SOURCE_UNSUPPORTED', message, 'Rename or remove the duplicates in Drive.');
    }
    return childProblem(child, shown, folder) ?? { ok: true, child };
  }

  /**
   * Walks the path below the prefix, one folder listing per level.
   * @param {OperationContext} op
   * @param {string} handle
   * @returns {Promise<Resolved>}
   */
  async function walk(op, handle) {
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

  return {
    prefix,

    /** @param {string} handle */
    owns: (handle) => ownsHandle(prefix, handle),

    /**
     * Whether `id` is the art folder or a folder that a listing of this scan found below it. Makes no request:
     * only listings the scan already made are consulted.
     * @param {string} id
     */
    async knownFolder(id) {
      if (id === folderId) return true;
      const listed = await Promise.all([...listings.values()].map((l) => l.catch(() => [])));
      return listed.some((children) => children.some((c) => c.id === id && c.mimeType === FOLDER_MIME));
    },

    /**
     * The Drive file behind `handle`, or a Problem. Cached per scan; a failed request is a
     * Problem with the client's code and retryability.
     * @param {OperationContext} op
     * @param {string} handle
     * @returns {Promise<Resolved>}
     */
    resolve(op, handle) {
      let pending = resolved.get(handle);
      if (!pending) {
        pending = walk(op, handle).catch((error) => failureProblem(error, handle));
        resolved.set(handle, pending);
      }
      return pending;
    },

    /**
     * The bytes of `handle`, exactly the ones the listing of this scan describes.
     * @param {OperationContext} op
     * @param {string} handle
     * @param {number} maxBytes
     * @returns {Promise<Read>}
     */
    async read(op, handle, maxBytes) {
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
 * @param {string} prefix without a trailing '/'
 * @param {string} handle
 */
export const ownsHandle = (prefix, handle) => handle.startsWith(`${prefix}/`);
