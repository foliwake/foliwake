// Whether the Drive file of an art manifest entry lies inside the configured Drive art folder. A manifest
// names pictures by Drive file ID and the source's credentials may read far more than the art folder, so a
// picture is only read when its parents chain reaches the art folder. A folder the scan already listed is
// known without a request; any other folder costs one metadata request, cached per scan.
import type { OperationContext } from 'foliwake/plugin-api';

import { type DriveFile, type Refused, problem } from './drive-files.js';

/** The metadata request art keys make: one Drive file by ID, null when it is not found. */
export type GetFile = (op: OperationContext, id: string, fields: string, what?: string) => Promise<DriveFile | null>;

export type ArtScopeOptions = {
  drive: { getFile: GetFile };
  /** Whether a folder is the art folder or one the scan listed below it (no request). */
  knownFolder: (id: string) => Promise<boolean>;
};

/** Folders between a picture and the art folder that are followed; anything deeper counts as outside. */
const MAX_DEPTH = 32;
const PARENT_FIELDS = 'id,parents,trashed';
const OUTSIDE_FIX =
  'Move the picture into the Drive art folder (settings.driveImages.folderId), or correct its "drive" ID ' +
  'in the art manifest.';

/** The parent folder IDs of a Drive file's metadata (none when Drive gives none). */
export const parentsOf = (file: DriveFile | null): string[] =>
  Array.isArray(file?.parents) ? file.parents.filter((p: unknown) => typeof p === 'string') : [];

/** The scope check of one scan. */
export function createArtScope({ drive, knownFolder }: ArtScopeOptions) {
  // folder ID → whether it is inside the art folder
  const folders = new Map<string, Promise<boolean>>();

  async function anyInside(op: OperationContext, parents: string[], depth: number): Promise<boolean> {
    for (const parent of parents) {
      if (await folderInside(op, parent, depth)) return true;
    }
    return false;
  }

  function folderInside(op: OperationContext, id: string, depth: number): Promise<boolean> {
    let pending = folders.get(id);
    if (!pending) {
      pending = climb(op, id, depth);
      folders.set(id, pending);
    }
    return pending;
  }

  async function climb(op: OperationContext, id: string, depth: number): Promise<boolean> {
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
     */
    async check(op: OperationContext, id: string, parents: string[] | null, shown: string): Promise<Refused | null> {
      const known = parents ?? parentsOf(await drive.getFile(op, id, PARENT_FIELDS, shown));
      if (await anyInside(op, known, 0)) return null;
      const message = `${shown}: Drive file ${id} is not inside the Drive art folder`;
      return problem('CONTENT_IMAGE_NOT_FOUND', message, OUTSIDE_FIX);
    },
  };
}
