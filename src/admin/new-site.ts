// Creating a site in the dashboard: the entry is written (writes.ts createSite), and a state folder that nobody has
// used yet gets the mark of a new site.
import path from 'node:path';

import { isUnusedFolder, markNewSite } from '../operations/detail-removal/new-site-mark.js';
import type { JsonObject } from '../sites/store/types.js';
import { type SaveResponse, type WriteContext, createSite } from './writes.js';

interface Folder {
  id: string;
  stateDir: string;
}

/** The unused state folder that the entry names; null: there is none, so the site may have a time before. */
function unusedFolderOf(file: string, site: unknown): Folder | null {
  const { id, stateDir } = (site ?? {}) as { id?: unknown; stateDir?: unknown };
  if (typeof id !== 'string' || typeof stateDir !== 'string') return null;
  const folder = path.resolve(path.dirname(file), stateDir);
  return isUnusedFolder(folder) ? { id, stateDir: folder } : null;
}

/** Under the lock of the configuration. A site without the mark works all the same: its owner is asked more. */
export async function createNewSite(ctx: WriteContext, body: JsonObject): Promise<SaveResponse> {
  const folder = unusedFolderOf(ctx.file, body.site);
  const saved = await createSite(ctx, body);
  if (folder === null) return saved;
  try {
    markNewSite(folder.stateDir, folder.id);
  } catch (error) {
    console.error(`foliwake admin: site ${folder.id} could not be marked as new: ${(error as Error).message}`);
  }
  return saved;
}
