// Whether the Drive file of an art manifest entry lies inside the configured Drive art folder.
//
// A manifest names pictures by Drive file ID, and the repository's own manifest is written by whoever can
// commit to Git. The source's credentials may read far more than the art folder (other sites' folders,
// drafts), so a picture is only read when its parents chain reaches the art folder.
//
// Cost: a folder the scan has already listed below the art folder (the root, for the shared library, and every
// folder a path image walked through) is known without a request; any other folder costs one metadata request,
// cached per scan. The check runs before a download only, so a sync that downloads nothing makes no request here.
import { problem } from './drive-images.js';

/** @typedef {import('foliwake/plugin-api').OperationContext} OperationContext */
/** @typedef {import('./drive-images.js').Problem} Problem */

/** Folders between a picture and the art folder that are followed; anything deeper counts as outside. */
const MAX_DEPTH = 32;
const PARENT_FIELDS = 'id,parents,trashed';
const OUTSIDE_FIX =
  'Move the picture into the Drive art folder (settings.driveImages.folderId), or correct its "drive" ID ' +
  'in the art manifest.';

/**
 * The parent folder IDs of a Drive file's metadata (none when Drive gives none).
 * @param {Record<string, any> | null} file
 * @returns {string[]}
 */
export const parentsOf = (file) =>
  Array.isArray(file?.parents) ? file.parents.filter((/** @type {unknown} */ p) => typeof p === 'string') : [];

/**
 * The scope check of one scan.
 * @param {{ drive: { getFile: (op: OperationContext, id: string, fields: string, what?: string) =>
 *   Promise<Record<string, any> | null> }, knownFolder: (id: string) => Promise<boolean> }} options
 *   knownFolder: whether a folder is the art folder or one the scan listed below it (no request)
 */
export function createArtScope({ drive, knownFolder }) {
  /** @type {Map<string, Promise<boolean>>} folder ID → whether it is inside the art folder */
  const folders = new Map();

  /** @param {OperationContext} op @param {string[]} parents @param {number} depth */
  async function anyInside(op, parents, depth) {
    for (const parent of parents) if (await folderInside(op, parent, depth)) return true;
    return false;
  }

  /** @param {OperationContext} op @param {string} id @param {number} depth @returns {Promise<boolean>} */
  function folderInside(op, id, depth) {
    let pending = folders.get(id);
    if (!pending) {
      pending = climb(op, id, depth);
      folders.set(id, pending);
    }
    return pending;
  }

  /** @param {OperationContext} op @param {string} id @param {number} depth */
  async function climb(op, id, depth) {
    if (await knownFolder(id)) return true;
    if (depth >= MAX_DEPTH) return false;
    const folder = await drive.getFile(op, id, PARENT_FIELDS, 'art folder check');
    if (folder === null || folder.trashed === true) return false;
    return anyInside(op, parentsOf(folder), depth + 1);
  }

  return {
    /**
     * Null when the file lies inside the art folder, else the problem of its entry. `parents`: the file's
     * parent folders when its metadata was already read this scan, else null (one metadata request).
     * Throws the Drive client's coded failure.
     * @param {OperationContext} op @param {string} id @param {string[] | null} parents @param {string} shown
     * @returns {Promise<{ ok: false, problem: Problem } | null>}
     */
    async check(op, id, parents, shown) {
      const known = parents ?? parentsOf(await drive.getFile(op, id, PARENT_FIELDS, shown));
      if (await anyInside(op, known, 0)) return null;
      const message = `${shown}: Drive file ${id} is not inside the Drive art folder`;
      return problem('CONTENT_IMAGE_NOT_FOUND', message, OUTSIDE_FIX);
    },
  };
}
